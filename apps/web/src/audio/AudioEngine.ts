import {
  buildBeatGrid,
  getBpmAtTime,
  type ChartNote,
  type DrumPadId,
  type VeloKitChart,
} from "@velokit/chart-schema";
import { buildCountInPlan } from "./countIn";
import { DrumSynth } from "./DrumSynth";
import { loadDrumSampleBank } from "./DrumKitSamples";
import {
  CLOCK_WORKLET_MODULE_URL,
  CLOCK_WORKLET_NAME,
  TELEMETRY_FRAMES_BYTE_OFFSET,
  TELEMETRY_SAB_BYTES,
  TELEMETRY_SAMPLE_RATE_BYTE_OFFSET,
  type WorkletInitMessage,
  type WorkletTelemetryPacket,
} from "./workletProtocol";

export type TransportState = "stopped" | "playing" | "paused";

export interface LoopRegion {
  startSec: number;
  endSec: number;
}

export interface EngineTelemetry {
  workletActive: boolean;
  clockSource: "sab" | "message" | "none";
  contextState: AudioContextState | "uninitialized";
  sampleRate: number;
  sampleQuantumUs: number;
  framesProcessed: number;
  peak: number;
  rms: number;
  estimatedClockDriftPpm: number;
  audioOffsetMs: number;
  inputOffsetMs: number;
  midiJitterMs: number | null;
}

export type EngineEvent =
  | { type: "state"; state: TransportState; songTimeSec: number }
  | { type: "seek"; songTimeSec: number }
  | { type: "loop"; timeSec: number; loop: LoopRegion }
  | { type: "countin"; active: boolean; beatsRemaining: number; beatsTotal: number }
  | { type: "ended"; songTimeSec: number };

export type EngineListener = (event: EngineEvent) => void;

interface ScheduledEvent {
  timeSec: number;
  kind: "click" | "click-accent" | "guide";
  pad?: DrumPadId;
  velocity?: number;
}

interface AudioChunk {
  source: AudioBufferSourceNode;
  gain: GainNode;
}

interface WallClockSample {
  wallMs: number;
  ctxSec: number;
}

const SCHEDULER_INTERVAL_MS = 25;
const EVENT_LOOKAHEAD_SEC = 0.15;
const AUDIO_LOOKAHEAD_SEC = 0.8;
const START_LEAD_SEC = 0.06;
const REANCHOR_LEAD_SEC = 0.035;
const MIN_LOOP_SEC = 0.05;
const MIN_RATE = 0.25;
const MAX_RATE = 2;
const GUIDE_GAIN = 0.32;

function clamp(value: number, minimum: number, maximum: number): number {
  return Math.min(maximum, Math.max(minimum, value));
}

function positiveMod(value: number, modulus: number): number {
  return ((value % modulus) + modulus) % modulus;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

/**
 * Master transport and lookahead scheduler.
 *
 * Timing model:
 *   raw(t) = anchorSongTime + max(0, t - anchorCtxTime) * playbackRate
 *   song(t) = loop ? loopStart + mod(raw(t) - loopStart, loopLength) : raw(t)
 *
 * With no loop and an anchor at 0, this reduces to the spec formula
 * `songTime = (currentTime - anchorCtxTime) * playbackRate + chartOffsetSec`
 * where `chartOffsetSec` is the anchor song position (see AudioEngine.play). Audio file
 * position is always `songTime - chartOffsetSec`.
 *
 * Buffer audio is rendered as pre-scheduled AudioBufferSourceNode chunks. In loop mode the
 * scheduler queues the initial partial pass and then full passes up to 800 ms ahead. Each
 * chunk gets 3-4 ms linear edge fades, so wrap boundaries do not click. All scheduling math
 * uses sample-rate-derived AudioContext time; `performance.now()` is used only for
 * telemetry drift estimation.
 */
export class AudioEngine {
  private ctx: AudioContext | null = null;
  private masterGain: GainNode | null = null;
  private limiter: DynamicsCompressorNode | null = null;
  private liveBus: GainNode | null = null;
  private scheduleBus: GainNode | null = null;
  private synth: DrumSynth | null = null;
  private kitPromise: Promise<boolean> | null = null;
  private kitReady = false;

  private workletNode: AudioWorkletNode | null = null;
  private workletActive = false;
  private workletInitPromise: Promise<void> | null = null;
  private workletAttempted = false;
  private sab: SharedArrayBuffer | null = null;
  private controlView: Int32Array | null = null;
  private floatsView: Float32Array | null = null;
  private framesView: BigInt64Array | null = null;
  private fallbackTelemetry: WorkletTelemetryPacket | null = null;

  private chart: VeloKitChart | null = null;
  private audioBuffer: AudioBuffer | null = null;
  private baseEvents: ScheduledEvent[] = [];
  private songDuration = 0;
  private chartOffsetSec = 0;
  private loop: LoopRegion | null = null;
  private metronomeEnabled = true;
  private guideEnabled = true;

  private state: TransportState = "stopped";
  private playbackRate = 1;
  private anchorCtxTime = 0;
  private anchorSongTime = 0;
  private anchorRawSong = 0;
  private lastMappedSong = 0;
  private scheduledRawUntil = 0;
  private audioLoopCursorRaw = 0;

  private countInBeats = 4;
  private pendingCountIn = true;
  private countInActive = false;
  private countInTotal = 4;
  private countInBeatSec = 0.5;
  private countInEndCtx = 0;
  private countInReportedRemaining = -1;

  private schedulerId: ReturnType<typeof setInterval> | null = null;
  private audioChunks = new Set<AudioChunk>();
  private listeners = new Set<EngineListener>();

  private audioOffsetMs = 0;
  private inputOffsetMs = 0;
  private midiJitterMs: number | null = null;
  private wallSamples: WallClockSample[] = [];
  private clockDriftPpm = 0;
  private disposed = false;

  subscribe(listener: EngineListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  getAudioContext(): AudioContext | null {
    return this.ctx;
  }

  getState(): TransportState {
    return this.state;
  }

  isPlaying(): boolean {
    return this.state === "playing";
  }

  /** True while the pre-roll count-in clicks are playing and the chart has not started. */
  isCountingIn(): boolean {
    return this.countInActive;
  }

  getCountInBeats(): number {
    return this.countInBeats;
  }

  /** Number of metronome beats before a fresh start. Zero disables the count-in. */
  setCountInBeats(beats: number): void {
    this.countInBeats = isFiniteNumber(beats) ? Math.round(clamp(beats, 0, 8)) : 4;
    if (this.countInBeats === 0 && this.countInActive) {
      this.pendingCountIn = false;
      this.finishCountIn(true);
      this.reanchor(this.getSongTime(), REANCHOR_LEAD_SEC);
    }
  }

  getPlaybackRate(): number {
    return this.playbackRate;
  }

  getSongDuration(): number {
    return this.songDuration;
  }

  getLoop(): LoopRegion | null {
    return this.loop ? { ...this.loop } : null;
  }

  getChartOffsetSec(): number {
    return this.chartOffsetSec;
  }

  getChart(): VeloKitChart | null {
    return this.chart;
  }

  /** Replaces the transport chart and resets playback to time zero. */
  setChart(chart: VeloKitChart | null): void {
    this.cancelTransportAudio();
    this.stopScheduler();
    this.finishCountIn(true);
    this.pendingCountIn = true;
    this.chart = chart;
    this.loop = null;
    this.anchorSongTime = 0;
    this.anchorRawSong = 0;
    this.lastMappedSong = 0;
    this.scheduledRawUntil = -1e-6;
    this.audioLoopCursorRaw = 0;
    this.state = "stopped";
    if (chart) {
      this.songDuration = chart.audio.durationSec;
      this.chartOffsetSec = chart.audio.offsetMs / 1000;
      this.baseEvents = buildScheduledEvents(chart);
    } else {
      this.songDuration = 0;
      this.chartOffsetSec = 0;
      this.baseEvents = [];
    }
    this.emit({ type: "state", state: "stopped", songTimeSec: 0 });
    this.emit({ type: "seek", songTimeSec: 0 });
  }

  /** Attaches or clears the decoded audio buffer used by local/url charts. */
  setAudioBuffer(buffer: AudioBuffer | null): void {
    this.audioBuffer = buffer;
    if (this.state === "playing" && this.ctx) {
      this.reanchor(this.getSongTime(), REANCHOR_LEAD_SEC);
    }
  }

  getAudioBuffer(): AudioBuffer | null {
    return this.audioBuffer;
  }

  setOffsets(offsets: { audioOffsetMs?: number; inputOffsetMs?: number }): void {
    if (isFiniteNumber(offsets.audioOffsetMs)) this.audioOffsetMs = offsets.audioOffsetMs;
    if (isFiniteNumber(offsets.inputOffsetMs)) this.inputOffsetMs = offsets.inputOffsetMs;
  }

  setMidiJitter(jitterMs: number | null): void {
    this.midiJitterMs =
      jitterMs !== null && Number.isFinite(jitterMs) ? Math.max(0, jitterMs) : null;
  }

  setMetronome(enabled: boolean): void {
    this.metronomeEnabled = enabled;
  }

  setGuide(enabled: boolean): void {
    this.guideEnabled = enabled;
  }

  getMetronome(): boolean {
    return this.metronomeEnabled;
  }

  getGuide(): boolean {
    return this.guideEnabled;
  }

  /** Builds the AudioContext, buses, master limiter and drum engine synchronously. */
  private createGraph(): boolean {
    if (this.ctx) return true;
    const Ctor: typeof AudioContext | undefined =
      typeof AudioContext !== "undefined"
        ? AudioContext
        : (globalThis as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!Ctor) return false;
    const ctx = new Ctor({ latencyHint: "interactive" });
    this.ctx = ctx;
    this.masterGain = ctx.createGain();
    this.masterGain.gain.value = 0.8;
    // Drum-bus limiting keeps stacked hits and guide layers under full scale
    // without softening single-pad dynamics.
    const limiter = ctx.createDynamicsCompressor();
    limiter.threshold.value = -8;
    limiter.knee.value = 4;
    limiter.ratio.value = 12;
    limiter.attack.value = 0.001;
    limiter.release.value = 0.12;
    this.masterGain.connect(limiter);
    limiter.connect(ctx.destination);
    this.limiter = limiter;
    this.liveBus = ctx.createGain();
    this.liveBus.gain.value = 1;
    this.liveBus.connect(this.masterGain);
    this.synth = new DrumSynth(ctx);
    this.scheduleBus = this.createScheduleBus();
    return true;
  }

  /** Decodes the recorded acoustic kit into the synth. Resolves false on any load error. */
  private startKitLoad(): Promise<boolean> {
    if (this.kitPromise) return this.kitPromise;
    const ctx = this.ctx;
    const synth = this.synth;
    if (!ctx || !synth) return Promise.resolve(false);
    this.kitPromise = loadDrumSampleBank(ctx)
      .then((bank) => {
        if (this.disposed || this.ctx !== ctx || this.synth !== synth) return false;
        synth.setSampleBank(bank);
        this.kitReady = true;
        return true;
      })
      .catch(() => false);
    return this.kitPromise;
  }

  /** Starts fetching + decoding the acoustic kit without needing a running AudioContext. */
  async warmKit(): Promise<boolean> {
    if (this.kitReady) return true;
    if (!this.createGraph()) return false;
    return this.startKitLoad();
  }

  async whenKitReady(): Promise<boolean> {
    if (this.kitReady) return true;
    if (!this.ctx || !this.synth) return false;
    return this.startKitLoad();
  }

  isKitReady(): boolean {
    return this.kitReady;
  }

  /** Creates the AudioContext, buses, synth and worklet (with native-worklet fallback). */
  async ensureAudioReady(): Promise<boolean> {
    if (this.disposed) return false;
    if (!this.createGraph()) return false;
    const ctx = this.ctx;
    if (!ctx) return false;
    void this.startKitLoad();
    await this.setupWorklet();
    if (ctx.state === "suspended") {
      try {
        await ctx.resume();
      } catch {
        return false;
      }
    }
    return ctx.state === "running";
  }

  private async setupWorklet(): Promise<void> {
    if (this.workletAttempted || !this.ctx || !this.masterGain) return;
    if (this.workletInitPromise) return this.workletInitPromise;
    this.workletAttempted = true;
    const ctx = this.ctx;
    this.workletInitPromise = (async () => {
      try {
        if (!ctx.audioWorklet) throw new Error("AudioWorklet is unavailable");
        await ctx.audioWorklet.addModule(CLOCK_WORKLET_MODULE_URL);
        const node = new AudioWorkletNode(ctx, CLOCK_WORKLET_NAME, {
          numberOfInputs: 1,
          numberOfOutputs: 1,
          outputChannelCount: [2],
          channelCount: 2,
          channelCountMode: "explicit",
          channelInterpretation: "speakers",
        });
        this.workletNode = node;
        this.tryCreateSharedTelemetry(ctx.sampleRate);
        const initMessage: WorkletInitMessage = {
          type: "init",
          sab: this.sab,
          reportIntervalBlocks: 12,
        };
        node.port.postMessage(initMessage);
        node.port.onmessage = (event: MessageEvent<WorkletTelemetryPacket>) => {
          const packet = event.data;
          if (packet && packet.type === "telemetry") this.fallbackTelemetry = packet;
        };
        node.onprocessorerror = () => {
          this.handleWorkletProcessorError();
        };
        node.connect(ctx.destination);
        this.routeMasterOutput(node);
        this.workletActive = true;
      } catch {
        this.workletActive = false;
        this.workletNode = null;
        this.routeMasterOutput(ctx.destination);
      }
    })();
    try {
      await this.workletInitPromise;
    } finally {
      this.workletInitPromise = null;
    }
  }

  private tryCreateSharedTelemetry(sampleRate: number): void {
    this.sab = null;
    this.controlView = null;
    this.floatsView = null;
    this.framesView = null;
    const isolated = typeof crossOriginIsolated !== "undefined" && crossOriginIsolated;
    if (!isolated || typeof SharedArrayBuffer === "undefined") return;
    try {
      const sab = new SharedArrayBuffer(TELEMETRY_SAB_BYTES);
      this.controlView = new Int32Array(sab, 0, 1);
      this.floatsView = new Float32Array(sab, 0, 4);
      this.framesView = new BigInt64Array(sab, TELEMETRY_FRAMES_BYTE_OFFSET, 1);
      const sampleRateView = new Int32Array(sab, TELEMETRY_SAMPLE_RATE_BYTE_OFFSET, 1);
      sampleRateView[0] = Math.round(sampleRate);
      this.sab = sab;
    } catch {
      this.sab = null;
      this.controlView = null;
      this.floatsView = null;
      this.framesView = null;
    }
  }

  private handleWorkletProcessorError(): void {
    this.workletActive = false;
    this.workletNode = null;
    if (!this.ctx) return;
    this.routeMasterOutput(this.ctx.destination);
  }

  /** Connects the compressed master bus to the final output stage (worklet or speakers). */
  private routeMasterOutput(target: AudioNode): void {
    const master = this.masterGain;
    const limiter = this.limiter;
    if (!master || !limiter) return;
    try {
      master.disconnect();
      limiter.disconnect();
      master.connect(limiter);
      limiter.connect(target);
    } catch {
      // Output routing will be retried when the context is next unlocked.
    }
  }

  private createScheduleBus(): GainNode | null {
    if (!this.ctx || !this.masterGain) return null;
    const bus = this.ctx.createGain();
    bus.gain.value = 1;
    bus.connect(this.masterGain);
    return bus;
  }

  private replaceScheduleBus(): void {
    const ctx = this.ctx;
    const old = this.scheduleBus;
    if (old && ctx) {
      const now = ctx.currentTime;
      try {
        old.gain.cancelScheduledValues(now);
        old.gain.setValueAtTime(old.gain.value, now);
        old.gain.linearRampToValueAtTime(0, now + 0.008);
      } catch {
        // Best-effort fade only.
      }
      setTimeout(() => {
        try {
          old.disconnect();
        } catch {
          // Already disconnected.
        }
      }, 40);
    }
    this.scheduleBus = this.createScheduleBus();
  }

  /** Starts or resumes playback, preparing the AudioContext from a user gesture. */
  async play(): Promise<void> {
    if (this.disposed || !this.chart) return;
    const ready = await this.ensureAudioReady();
    const ctx = this.ctx;
    if (!ready || !ctx || this.state === "playing") return;
    // Give the recorded kit a moment to finish decoding so the very first count-in and
    // guide hit already use the acoustic samples; on failure the synth fallback plays.
    await this.whenKitReady();
    if (this.disposed || this.ctx !== ctx || this.isPlaying()) return;

    let start = this.anchorSongTime;
    if (this.loop) {
      start = this.normalizeLoopPosition(start);
    } else if (start >= this.songDuration - 0.01) {
      start = 0;
    }
    start = clamp(start, 0, Math.max(0, this.songDuration - 0.001));

    // A four-beat metronome count-in runs before a fresh start from time zero, so a
    // learner hears the pulse and sees the countdown before the first drum/note arrives.
    // Resuming from a pause mid-song skips the count-in; pausing during a count-in keeps
    // it pending so the next Play starts the count again.
    const useCountIn =
      this.pendingCountIn && this.countInBeats > 0 && start <= 0.001 && this.chart !== null;
    this.pendingCountIn = false;

    this.replaceScheduleBus();
    this.cancelAudioChunks();
    const leadStart = ctx.currentTime + START_LEAD_SEC;
    const countInDuration = useCountIn && this.chart ? this.armCountIn(leadStart) : 0;
    if (countInDuration === 0) this.countInActive = false;
    this.anchorCtxTime = leadStart + countInDuration;
    this.anchorSongTime = start;
    this.anchorRawSong = start;
    this.lastMappedSong = start;
    this.scheduledRawUntil = start - 1e-6;
    this.audioLoopCursorRaw = start;
    this.wallSamples = [];
    this.state = "playing";

    this.scheduleInitialAudioChunk();
    this.startScheduler();
    this.emit({ type: "state", state: "playing", songTimeSec: start });
    this.scheduleWindow();
  }

  /**
   * Schedules the pre-roll clicks starting at `leadStart` and returns the total
   * duration. Clicks follow the practice speed so the pulse matches the slowed chart.
   */
  private armCountIn(leadStart: number): number {
    const chart = this.chart;
    if (!chart || this.countInBeats <= 0 || !this.synth || !this.scheduleBus) return 0;
    const total = this.countInBeats;
    const plan = buildCountInPlan(chart.tempo, total, this.playbackRate);
    this.countInTotal = total;
    this.countInBeatSec = plan.beatSec;
    this.countInEndCtx = leadStart + plan.durationSec;
    this.countInActive = true;
    this.countInReportedRemaining = total;
    for (let index = 0; index < plan.clickOffsetsSec.length; index += 1) {
      this.synth.triggerClick(
        leadStart + (plan.clickOffsetsSec[index] ?? 0),
        index === 0,
        this.scheduleBus,
      );
    }
    this.emit({ type: "countin", active: true, beatsRemaining: total, beatsTotal: total });
    return plan.durationSec;
  }

  private finishCountIn(notify: boolean): void {
    if (!this.countInActive) return;
    this.countInActive = false;
    this.countInReportedRemaining = -1;
    if (notify) {
      this.emit({
        type: "countin",
        active: false,
        beatsRemaining: 0,
        beatsTotal: this.countInTotal,
      });
    }
  }

  private updateCountIn(nowCtx: number): void {
    if (!this.countInActive) return;
    if (nowCtx >= this.countInEndCtx - 0.005) {
      this.finishCountIn(true);
      return;
    }
    const remaining = clamp(
      Math.ceil((this.countInEndCtx - nowCtx) / this.countInBeatSec),
      1,
      this.countInTotal,
    );
    if (remaining !== this.countInReportedRemaining) {
      this.countInReportedRemaining = remaining;
      this.emit({
        type: "countin",
        active: true,
        beatsRemaining: remaining,
        beatsTotal: this.countInTotal,
      });
    }
  }

  pause(): void {
    if (this.state !== "playing" || !this.ctx) return;
    const position = clamp(this.getSongTime(), 0, this.songDuration);
    if (this.countInActive) {
      this.pendingCountIn = true;
    }
    this.finishCountIn(true);
    this.cancelTransportAudio();
    this.stopScheduler();
    this.state = "paused";
    this.anchorSongTime = position;
    this.anchorRawSong = position;
    this.lastMappedSong = position;
    this.emit({ type: "state", state: "paused", songTimeSec: position });
  }

  stop(): void {
    this.finishCountIn(true);
    this.pendingCountIn = true;
    this.cancelTransportAudio();
    this.stopScheduler();
    this.state = "stopped";
    this.anchorSongTime = 0;
    this.anchorRawSong = 0;
    this.lastMappedSong = 0;
    this.scheduledRawUntil = -1e-6;
    this.audioLoopCursorRaw = 0;
    this.emit({ type: "state", state: "stopped", songTimeSec: 0 });
    this.emit({ type: "seek", songTimeSec: 0 });
  }

  /** Seeks while stopped, paused or playing. In loop mode positions snap to loop start. */
  seek(songTimeSec: number): void {
    const target = clamp(isFiniteNumber(songTimeSec) ? songTimeSec : 0, 0, this.songDuration);
    if (this.state === "playing" && this.ctx) {
      this.reanchor(target, REANCHOR_LEAD_SEC);
      this.emit({ type: "seek", songTimeSec: this.getSongTime() });
      return;
    }
    const normalized = this.loop ? this.normalizeLoopPosition(target) : target;
    this.anchorSongTime = normalized;
    this.anchorRawSong = normalized;
    this.lastMappedSong = normalized;
    if (this.state === "stopped" && normalized > 0) this.state = "paused";
    this.emit({ type: "seek", songTimeSec: normalized });
  }

  setPlaybackRate(rate: number): void {
    if (!isFiniteNumber(rate)) return;
    const next = clamp(rate, MIN_RATE, MAX_RATE);
    if (Math.abs(next - this.playbackRate) < 1e-9) return;
    if (this.state === "playing" && this.ctx) {
      const position = this.getSongTime();
      this.playbackRate = next;
      this.reanchor(position, REANCHOR_LEAD_SEC);
      return;
    }
    this.playbackRate = next;
  }

  /**
   * Enables/replaces the A-B loop. A single pass plays when transport is already inside
   * the region; seeking or pausing outside it snaps to A. Passing null disables looping.
   */
  setLoop(region: LoopRegion | null): void {
    if (!region) {
      const current = this.getSongTime();
      this.loop = null;
      if (this.state === "playing" && this.ctx) {
        this.reanchor(current, REANCHOR_LEAD_SEC);
      } else {
        this.anchorSongTime = clamp(current, 0, this.songDuration);
        this.anchorRawSong = this.anchorSongTime;
        this.lastMappedSong = this.anchorSongTime;
      }
      return;
    }
    if (!isFiniteNumber(region.startSec) || !isFiniteNumber(region.endSec)) return;
    const startSec = clamp(Math.min(region.startSec, region.endSec), 0, this.songDuration);
    const endSec = clamp(Math.max(region.startSec, region.endSec), 0, this.songDuration);
    if (endSec - startSec < MIN_LOOP_SEC) return;
    const nextLoop: LoopRegion = { startSec, endSec };
    const current = clamp(this.getSongTime(), 0, this.songDuration);
    const wasInside =
      current >= startSec - 1e-6 && current < endSec - 1e-6;
    this.loop = nextLoop;
    if (this.state === "playing" && this.ctx) {
      this.reanchor(wasInside ? current : startSec, REANCHOR_LEAD_SEC);
    } else {
      const normalized = this.normalizeLoopPosition(current);
      this.anchorSongTime = normalized;
      this.anchorRawSong = normalized;
      this.lastMappedSong = normalized;
      if (!wasInside) this.emit({ type: "seek", songTimeSec: normalized });
    }
  }

  /**
   * Shifts the chart timeline relative to audio. Audio position is preserved while live by
   * moving the song position by the same delta and re-anchoring.
   */
  setChartOffsetSec(offsetSec: number): void {
    if (!isFiniteNumber(offsetSec)) return;
    const previous = this.chartOffsetSec;
    if (Math.abs(previous - offsetSec) < 1e-9) return;
    const before = this.getSongTime();
    const delta = offsetSec - previous;
    this.chartOffsetSec = offsetSec;
    let target = clamp(before + delta, 0, this.songDuration);
    if (this.state === "playing" && this.ctx) {
      if (this.loop) target = this.normalizeLoopPosition(target);
      this.reanchor(target, REANCHOR_LEAD_SEC);
      this.emit({ type: "seek", songTimeSec: this.getSongTime() });
    } else {
      if (this.loop) target = this.normalizeLoopPosition(target);
      this.anchorSongTime = target;
      this.anchorRawSong = target;
      this.lastMappedSong = target;
      this.emit({ type: "seek", songTimeSec: target });
    }
  }

  /** Current chart-timeline position in seconds. */
  getSongTime(): number {
    if (this.state !== "playing" || !this.ctx) return this.anchorSongTime;
    const mapped = this.mappedFromRaw(this.rawSongAtCtx(this.ctx.currentTime));
    return clamp(mapped, 0, this.songDuration);
  }

  /** Audio-file position aligned to the chart offset: songTime - chartOffsetSec. */
  getAudioPosition(): number {
    return this.getSongTime() - this.chartOffsetSec;
  }

  /** Maps a DOMHighResTimeStamp from a MIDI/keyboard event onto AudioContext time. */
  performanceTimeToContextTime(performanceTimeMs: number): number {
    if (!this.ctx) return 0;
    return this.ctx.currentTime + (performanceTimeMs - performance.now()) / 1000;
  }

  /**
   * Maps a DOMHighResTimeStamp onto the chart timeline, folding in the transport anchor,
   * playback rate and A-B loop wrap. Feed the result to `HitDetector.press` as
   * `pressCtxTimeSec` so the spec formula `effectivePressSec = press - offsets` judges
   * against chart time even after seeks, rate changes and loop wraps.
   */
  performanceTimeToSongTime(performanceTimeMs: number): number {
    if (!Number.isFinite(performanceTimeMs)) return this.getSongTime();
    if (!this.ctx || this.state !== "playing") return this.anchorSongTime;
    const ctxTime = this.performanceTimeToContextTime(performanceTimeMs);
    const raw = this.rawSongAtCtx(ctxTime);
    return clamp(this.mappedFromRaw(raw), 0, this.songDuration);
  }

  /** Triggers an immediate live drum sound routed to the user's hit bus. */
  triggerPad(pad: DrumPadId, velocity = 0.85, whenCtxTime?: number): void {
    const fire = (): void => {
      if (!this.ctx || !this.synth || !this.liveBus) return;
      const when = isFiniteNumber(whenCtxTime) ? whenCtxTime : this.ctx.currentTime;
      this.synth.trigger(pad, when, clamp(velocity, 0.02, 1), this.liveBus, 1);
    };
    if (this.ctx && this.synth) {
      fire();
    } else if (!this.disposed) {
      void this.ensureAudioReady().then((ready) => {
        if (ready) fire();
      });
    }
  }

  /**
   * Decodes WAV/MP3/FLAC/OGG bytes through the browser. The AudioContext is created on
   * demand, but decoding does not require it to be running, so local files can be prepared
   * before the user's next Play gesture unlocks output.
   */
  async decodeAudioFile(file: Blob): Promise<AudioBuffer> {
    if (!this.ctx) {
      await this.ensureAudioReady();
    }
    const ctx = this.ctx;
    if (!ctx) {
      throw new Error("Web Audio is unavailable in this browser.");
    }
    const data = await file.arrayBuffer();
    return ctx.decodeAudioData(data);
  }

  /** Snapshot of deterministic clock and audio-render telemetry. */
  getTelemetry(): EngineTelemetry {
    let peak = 0;
    let rms = 0;
    let framesProcessed = 0;
    let clockSource: EngineTelemetry["clockSource"] = "none";

    if (this.workletActive && this.controlView && this.floatsView && this.framesView) {
      const seqBefore = Atomics.load(this.controlView, 0);
      if (seqBefore % 2 === 0) {
        const readPeak = this.floatsView[1] ?? 0;
        const readRms = this.floatsView[2] ?? 0;
        const seqAfter = Atomics.load(this.controlView, 0);
        if (seqBefore === seqAfter) {
          peak = readPeak;
          rms = readRms;
          framesProcessed = Number(Atomics.load(this.framesView, 0));
          clockSource = "sab";
        }
      }
    }
    if (clockSource === "none" && this.workletActive && this.fallbackTelemetry) {
      peak = this.fallbackTelemetry.peak;
      rms = this.fallbackTelemetry.rms;
      framesProcessed = this.fallbackTelemetry.frames;
      clockSource = "message";
    }

    const sampleRate = this.ctx?.sampleRate ?? 0;
    return {
      workletActive: this.workletActive,
      clockSource,
      contextState: this.ctx?.state ?? "uninitialized",
      sampleRate,
      sampleQuantumUs: sampleRate > 0 ? 1_000_000 / sampleRate : 0,
      framesProcessed,
      peak,
      rms,
      estimatedClockDriftPpm: this.clockDriftPpm,
      audioOffsetMs: this.audioOffsetMs,
      inputOffsetMs: this.inputOffsetMs,
      midiJitterMs: this.midiJitterMs,
    };
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.cancelAudioChunks();
    this.stopScheduler();
    this.listeners.clear();
    if (this.synth) this.synth.chokeOpenHat();
    try {
      this.scheduleBus?.disconnect();
    } catch {
      // Already disconnected.
    }
    if (this.ctx) {
      const ctx = this.ctx;
      this.ctx = null;
      void ctx.close().catch(() => undefined);
    }
    this.masterGain = null;
    this.limiter = null;
    this.liveBus = null;
    this.scheduleBus = null;
    this.synth = null;
    this.workletNode = null;
  }

  // ---------------------------------------------------------------------------
  // Timeline mapping
  // ---------------------------------------------------------------------------

  private rawSongAtCtx(ctxTime: number): number {
    const elapsed = Math.max(0, ctxTime - this.anchorCtxTime);
    return this.anchorSongTime + elapsed * this.playbackRate;
  }

  private ctxTimeForRaw(rawSong: number): number {
    return this.anchorCtxTime + (rawSong - this.anchorRawSong) / this.playbackRate;
  }

  private mappedFromRaw(rawSong: number): number {
    if (!this.loop) return rawSong;
    const length = this.loop.endSec - this.loop.startSec;
    if (!(length > 0)) return rawSong;
    return this.loop.startSec + positiveMod(rawSong - this.loop.startSec, length);
  }

  private normalizeLoopPosition(position: number): number {
    const loop = this.loop;
    if (!loop) return clamp(position, 0, this.songDuration);
    if (position < loop.startSec - 1e-6 || position >= loop.endSec - 1e-6) {
      return loop.startSec;
    }
    return clamp(position, loop.startSec, loop.endSec - 1e-4);
  }

  /** Re-anchors a playing transport at `targetSongSec` with a short lead for scheduling. */
  private reanchor(targetSongSec: number, leadSec: number): void {
    const ctx = this.ctx;
    if (!ctx || this.state !== "playing") {
      this.anchorSongTime = targetSongSec;
      this.anchorRawSong = targetSongSec;
      this.lastMappedSong = targetSongSec;
      return;
    }
    let start = clamp(targetSongSec, 0, Math.max(0, this.songDuration - 0.001));
    if (this.loop) start = this.normalizeLoopPosition(start);
    // A re-anchor at the top while counting in (speed change, Easy toggle, audio
    // attach) restarts the count-in at the new tempo instead of dropping into the song.
    if (this.countInActive && start <= 0.001 && this.chart && this.countInBeats > 0) {
      this.replaceScheduleBus();
      this.cancelAudioChunks();
      const leadStart = ctx.currentTime + leadSec;
      const countInDuration = this.armCountIn(leadStart);
      this.anchorCtxTime = leadStart + countInDuration;
      this.anchorSongTime = 0;
      this.anchorRawSong = 0;
      this.lastMappedSong = 0;
      this.scheduledRawUntil = -1e-6;
      this.audioLoopCursorRaw = 0;
      this.wallSamples = [];
      this.scheduleInitialAudioChunk();
      this.scheduleWindow();
      return;
    }
    if (this.countInActive) {
      this.pendingCountIn = false;
      this.finishCountIn(true);
    }
    this.replaceScheduleBus();
    this.cancelAudioChunks();
    this.anchorCtxTime = ctx.currentTime + leadSec;
    this.anchorSongTime = start;
    this.anchorRawSong = start;
    this.lastMappedSong = start;
    this.scheduledRawUntil = start - 1e-6;
    this.audioLoopCursorRaw = start;
    this.wallSamples = [];
    this.scheduleInitialAudioChunk();
    this.scheduleWindow();
  }

  // ---------------------------------------------------------------------------
  // Scheduler
  // ---------------------------------------------------------------------------

  private startScheduler(): void {
    this.stopScheduler();
    this.schedulerId = setInterval(() => {
      this.tick();
    }, SCHEDULER_INTERVAL_MS);
  }

  private stopScheduler(): void {
    if (this.schedulerId !== null) {
      clearInterval(this.schedulerId);
      this.schedulerId = null;
    }
  }

  private tick(): void {
    const ctx = this.ctx;
    if (!ctx || this.state !== "playing" || this.disposed) return;
    const nowCtx = ctx.currentTime;
    this.sampleClockDrift(nowCtx);
    this.updateCountIn(nowCtx);
    this.scheduleLoopAudioPasses(nowCtx);
    this.scheduleWindow(nowCtx);

    const mappedNow = this.getSongTime();
    if (this.loop) {
      const loopLength = this.loop.endSec - this.loop.startSec;
      const wrapped =
        mappedNow + Math.min(0.02, loopLength * 0.25) < this.lastMappedSong &&
        this.lastMappedSong - mappedNow > loopLength * 0.5;
      if (wrapped) {
        this.emit({ type: "loop", timeSec: mappedNow, loop: { ...this.loop } });
      }
    }
    this.lastMappedSong = mappedNow;

    if (!this.loop && this.rawSongAtCtx(nowCtx) >= this.songDuration) {
      this.finishPlayback();
    }
  }

  private scheduleWindow(nowCtxOverride?: number): void {
    const ctx = this.ctx;
    if (!ctx || this.state !== "playing") return;
    const nowCtx = nowCtxOverride ?? ctx.currentTime;
    this.scheduleEvaluationEvents(nowCtx);
  }

  private scheduleEvaluationEvents(nowCtx: number): void {
    const synth = this.synth;
    const bus = this.scheduleBus;
    if (!synth || !bus) return;
    const horizonRaw = this.rawSongAtCtx(nowCtx + EVENT_LOOKAHEAD_SEC);
    const cursor = this.scheduledRawUntil;
    if (horizonRaw <= cursor) return;

    const loop = this.loop;
    if (loop) {
      const loopLength = loop.endSec - loop.startSec;
      if (!(loopLength > 0)) return;
      for (const event of this.baseEvents) {
        if (!this.eventEnabled(event)) continue;
        if (event.timeSec < loop.startSec - 1e-9 || event.timeSec >= loop.endSec - 1e-9) {
          continue;
        }
        const kMin = Math.floor((cursor - event.timeSec) / loopLength + 1e-12) + 1;
        const kMax = Math.floor((horizonRaw - event.timeSec) / loopLength + 1e-12);
        for (let k = kMin; k <= kMax; k += 1) {
          const raw = event.timeSec + k * loopLength;
          const at = this.ctxTimeForRaw(raw);
          if (at < nowCtx - 0.02) continue;
          this.spawnEvaluationEvent(event, Math.max(at, nowCtx + 0.001), synth, bus);
        }
      }
    } else {
      for (const event of this.baseEvents) {
        if (event.timeSec > horizonRaw + 1e-9) break;
        if (event.timeSec <= cursor + 1e-9) continue;
        if (!this.eventEnabled(event)) continue;
        const at = this.ctxTimeForRaw(event.timeSec);
        if (at < nowCtx - 0.02) continue;
        this.spawnEvaluationEvent(event, Math.max(at, nowCtx + 0.001), synth, bus);
      }
    }
    this.scheduledRawUntil = horizonRaw;
  }

  private eventEnabled(event: ScheduledEvent): boolean {
    return event.kind === "guide" ? this.guideEnabled : this.metronomeEnabled;
  }

  private spawnEvaluationEvent(
    event: ScheduledEvent,
    atCtxTime: number,
    synth: DrumSynth,
    bus: GainNode,
  ): void {
    if (event.kind === "guide") {
      if (!event.pad) return;
      synth.trigger(
        event.pad,
        atCtxTime,
        clamp((event.velocity ?? 0.8) * GUIDE_GAIN, 0.02, 1),
        bus,
        1,
      );
      return;
    }
    synth.triggerClick(atCtxTime, event.kind === "click-accent", bus);
  }

  // ---------------------------------------------------------------------------
  // Buffer audio chunks
  // ---------------------------------------------------------------------------

  /** Schedules the initial (possibly partial) buffer pass for a fresh anchor. */
  private scheduleInitialAudioChunk(): void {
    const ctx = this.ctx;
    if (!ctx) return;
    if (this.loop) {
      const position = this.anchorSongTime;
      const ctxEnd = this.anchorCtxTime + (this.loop.endSec - position) / this.playbackRate;
      this.scheduleBufferChunk(position, this.loop.endSec, this.anchorCtxTime, ctxEnd);
      this.audioLoopCursorRaw = this.anchorRawSong + (this.loop.endSec - position);
      return;
    }
    const ctxEnd =
      this.anchorCtxTime + Math.max(0, this.songDuration - this.anchorSongTime) / this.playbackRate;
    this.scheduleBufferChunk(this.anchorSongTime, this.songDuration, this.anchorCtxTime, ctxEnd);
    this.audioLoopCursorRaw = this.anchorRawSong;
  }

  /** Queues subsequent A-B loop passes up to the audio lookahead horizon. */
  private scheduleLoopAudioPasses(nowCtx: number): void {
    const ctx = this.ctx;
    const loop = this.loop;
    if (!ctx || !loop || !this.audioBuffer) return;
    const loopLength = loop.endSec - loop.startSec;
    if (!(loopLength > 0)) return;
    let guard = 0;
    while (guard < 128) {
      const ctxStart = this.ctxTimeForRaw(this.audioLoopCursorRaw);
      if (ctxStart > nowCtx + AUDIO_LOOKAHEAD_SEC) break;
      const ctxEnd = ctxStart + loopLength / this.playbackRate;
      if (ctxEnd > nowCtx + 0.004) {
        this.scheduleBufferChunk(loop.startSec, loop.endSec, ctxStart, ctxEnd);
      }
      this.audioLoopCursorRaw += loopLength;
      guard += 1;
    }
  }

  /**
   * Schedules one buffer segment mapping [startSongSec, endSongSec) onto
   * [ctxStart, ctxEnd). Handles chart offsets, partial passes, late starts and click-free
   * edge fades.
   */
  private scheduleBufferChunk(
    startSongSec: number,
    endSongSec: number,
    ctxStart: number,
    ctxEnd: number,
  ): void {
    const ctx = this.ctx;
    const buffer = this.audioBuffer;
    const master = this.masterGain;
    if (!ctx || !buffer || !master) return;
    if (!(endSongSec > startSongSec) || !(ctxEnd > ctxStart)) return;

    const rate = this.playbackRate;
    const offsetSec = this.chartOffsetSec;
    let effectiveStartSong = Math.max(startSongSec, offsetSec);
    let delayCtx = ctxStart + (effectiveStartSong - startSongSec) / rate;
    let bufferStart = effectiveStartSong - offsetSec;

    const now = ctx.currentTime;
    const earliestStart = now + 0.006;
    if (delayCtx < earliestStart) {
      const shiftSongSec = (earliestStart - delayCtx) * rate;
      delayCtx = earliestStart;
      effectiveStartSong += shiftSongSec;
      bufferStart += shiftSongSec;
    }
    if (bufferStart < 0 || bufferStart >= buffer.duration - 0.002) return;
    const remainingSongSec = endSongSec - effectiveStartSong;
    if (remainingSongSec <= 0.003) return;
    const ctxDuration = Math.min(remainingSongSec, buffer.duration - bufferStart) / rate;
    if (ctxDuration <= 0.004) return;
    const endCtx = delayCtx + ctxDuration;

    const source = ctx.createBufferSource();
    source.buffer = buffer;
    source.playbackRate.value = rate;
    const gain = ctx.createGain();
    const fade = Math.min(0.0035, ctxDuration / 4);
    gain.gain.setValueAtTime(0, delayCtx);
    gain.gain.linearRampToValueAtTime(1, delayCtx + fade);
    gain.gain.setValueAtTime(1, endCtx - fade);
    gain.gain.linearRampToValueAtTime(0, endCtx);
    source.connect(gain);
    gain.connect(master);
    source.start(delayCtx, bufferStart);
    source.stop(endCtx + 0.003);

    const chunk: AudioChunk = { source, gain };
    this.audioChunks.add(chunk);
    source.onended = () => {
      this.audioChunks.delete(chunk);
      try {
        source.disconnect();
        gain.disconnect();
      } catch {
        // Already cleaned up.
      }
    };
  }

  private cancelAudioChunks(): void {
    const ctx = this.ctx;
    if (!ctx || this.audioChunks.size === 0) {
      this.audioChunks.clear();
      return;
    }
    const now = ctx.currentTime;
    for (const chunk of this.audioChunks) {
      try {
        chunk.gain.gain.cancelScheduledValues(now);
        chunk.gain.gain.setValueAtTime(Math.max(chunk.gain.gain.value, 0.0001), now);
        chunk.gain.gain.linearRampToValueAtTime(0, now + 0.005);
        chunk.source.stop(now + 0.008);
      } catch {
        // A source that already ended throws; nothing to stop.
      }
    }
    this.audioChunks.clear();
  }

  private cancelTransportAudio(): void {
    this.cancelAudioChunks();
    this.replaceScheduleBus();
  }

  private finishPlayback(): void {
    const end = this.songDuration;
    this.finishCountIn(true);
    this.pendingCountIn = true;
    this.cancelAudioChunks();
    this.replaceScheduleBus();
    this.stopScheduler();
    this.state = "paused";
    this.anchorSongTime = end;
    this.anchorRawSong = end;
    this.lastMappedSong = end;
    this.emit({ type: "state", state: "paused", songTimeSec: end });
    this.emit({ type: "ended", songTimeSec: end });
  }

  private sampleClockDrift(nowCtx: number): void {
    const nowWall = performance.now();
    this.wallSamples.push({ wallMs: nowWall, ctxSec: nowCtx });
    while (this.wallSamples.length > 2) {
      const first = this.wallSamples[0];
      if (!first || nowWall - first.wallMs <= 4000) break;
      this.wallSamples.shift();
    }
    const first = this.wallSamples[0];
    if (!first) return;
    const elapsedWallSec = (nowWall - first.wallMs) / 1000;
    if (elapsedWallSec < 0.75) return;
    const elapsedCtxSec = nowCtx - first.ctxSec;
    const rawPpm = ((elapsedCtxSec - elapsedWallSec) / elapsedWallSec) * 1e6;
    this.clockDriftPpm = clamp(rawPpm, -100_000, 100_000);
  }

  private emit(event: EngineEvent): void {
    for (const listener of this.listeners) listener(event);
  }
}

function buildScheduledEvents(chart: VeloKitChart): ScheduledEvent[] {
  const events: ScheduledEvent[] = [];
  for (const beat of buildBeatGrid(chart.tempo, chart.audio.durationSec)) {
    events.push({
      timeSec: beat.timeSec,
      kind: beat.isDownbeat ? "click-accent" : "click",
    });
  }
  // When bar 1 starts after t = 0, the beat lattice also covers beat indices
  // before bar 1 (pickup beats) inside the timeline. Keep the metronome on
  // those beats so the pulse is continuous from the count-in to bar 1.
  const originSec = Math.max(0, chart.tempo.originSec ?? 0);
  const numerator = Math.max(1, Math.floor(chart.tempo.timeSignature[0]));
  const initialBpm = getBpmAtTime(chart.tempo, originSec);
  const songBeatSec = 60 / Math.max(1, initialBpm);
  const firstPickupIndex = -Math.floor(originSec / songBeatSec + 1e-9);
  for (let beatIndex = firstPickupIndex; beatIndex < 0; beatIndex += 1) {
    const timeSec = originSec + beatIndex * songBeatSec;
    if (timeSec < -1e-9 || timeSec >= chart.audio.durationSec) continue;
    const isDownbeat = ((beatIndex % numerator) + numerator) % numerator === 0;
    events.push({
      timeSec: Math.max(0, timeSec),
      kind: isDownbeat ? "click-accent" : "click",
    });
  }
  const guideNotes: ScheduledEvent[] = chart.notes.map((note: ChartNote) => ({
    timeSec: note.timeSec,
    kind: "guide",
    pad: note.pad,
    velocity: note.velocity,
  }));
  events.push(...guideNotes);
  events.sort((a, b) => a.timeSec - b.timeSec);
  return events;
}
