import type { DrumPadId } from "@velokit/chart-schema";
import type { DrumSampleBank } from "./DrumKitSamples";

type Pad = DrumPadId;

interface OpenHatSampleVoice {
  source: AudioBufferSourceNode;
  gain: GainNode;
}

interface FilterSpec {
  type: BiquadFilterType;
  frequency: number;
  q?: number;
  gain?: number;
}

interface BufferLayer {
  source: AudioBufferSourceNode;
  tail: AudioNode;
}

interface OpenHatVoice {
  envelopes: GainNode[];
  sources: AudioScheduledSourceNode[];
}

interface ContextBuffers {
  noise: AudioBuffer;
  metal: AudioBuffer;
  room: AudioBuffer;
}

interface PadPlacement {
  pan: number;
  room: number;
}

const MIN_GAIN = 0.0001;
const NOISE_SECONDS = 5;
const METAL_SECONDS = 5;
const ROOM_SECONDS = 0.95;
const SOURCE_MARGIN = 0.05;
/** Below this normalized velocity the soft recorded layer answers, above it the hard layer. */
const SAMPLE_LAYER_SPLIT = 0.48;
/** The recorded kit already carries room mics, so the synth room send stays subtle. */
const SAMPLE_ROOM_SEND = 0.05;
const SAMPLE_FADE_OUT_SEC = 0.012;

/** Stereo placement and room send per pad, from a right-handed drummer's seat. */
const PAD_PLACEMENT: Record<Pad, PadPlacement> = {
  kick: { pan: 0, room: 0.05 },
  snare: { pan: 0, room: 0.15 },
  hihat_closed: { pan: -0.16, room: 0.07 },
  hihat_open: { pan: -0.16, room: 0.11 },
  tom_high: { pan: -0.24, room: 0.13 },
  tom_mid: { pan: 0.02, room: 0.13 },
  tom_floor: { pan: 0.22, room: 0.14 },
  crash_left: { pan: -0.3, room: 0.12 },
  crash_right: { pan: 0.3, room: 0.12 },
  ride: { pan: 0.2, room: 0.09 },
};

const bufferCache = new WeakMap<BaseAudioContext, ContextBuffers>();
const saturatorCurves = new Map<number, Float32Array<ArrayBuffer>>();
const roomReturnCache = new WeakMap<
  AudioNode,
  { input: GainNode; context: BaseAudioContext }
>();

function clamp(value: number, minimum: number, maximum: number): number {
  return Math.min(maximum, Math.max(minimum, value));
}

function createRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    state >>>= 0;
    return state / 0xffffffff;
  };
}

/**
 * Acoustic-leaning procedural drum synthesis. Every pad is modelled as layers of
 * parts: a tuned membrane (pitch-dropping sine/triangle modes with a soft clip),
 * a stick/beater transient, and the noise or metallic body of the instrument,
 * placed in a small synthetic room so the kit sounds like one kit in one space.
 * Nothing is sampled, so the app stays offline and the bundled grooves play at once.
 */
export class DrumSynth {
  private readonly ctx: BaseAudioContext;
  private readonly buffers: ContextBuffers;
  private openHatVoice: OpenHatVoice | null = null;
  private openHatSample: OpenHatSampleVoice | null = null;
  private sampleBank: DrumSampleBank | null = null;
  private sampleCursor: Partial<Record<Pad, number>> = {};
  private randomState = 0x6d2b79f5;

  constructor(ctx: BaseAudioContext) {
    this.ctx = ctx;
    this.buffers = getContextBuffers(ctx);
  }

  /**
   * Installs a decoded recorded kit. Once present, hits play the recorded samples with
   * velocity layers and round-robin alternates; the procedural voices stay as the fallback
   * while the kit is loading or if decoding fails.
   */
  setSampleBank(bank: DrumSampleBank | null): void {
    this.sampleBank = bank;
    this.sampleCursor = {};
  }

  hasSampleBank(): boolean {
    return this.sampleBank !== null;
  }

  /** Triggers any canonical VeloKit pad. `when` is an AudioContext timestamp. */
  trigger(
    pad: Pad,
    when: number,
    velocity = 0.85,
    destination: AudioNode = this.ctx.destination,
    gainScale = 1,
  ): void {
    const safeVelocity = Number.isFinite(velocity) ? velocity : 0;
    const safeScale = Number.isFinite(gainScale) ? gainScale : 0;
    const level = clamp(safeVelocity, 0.01, 1) * clamp(safeScale, 0, 4);
    if (safeVelocity <= 0 || safeScale <= 0 || level <= 0.0001) return;
    const safeWhen = Number.isFinite(when) ? when : this.ctx.currentTime;
    const t = Math.max(safeWhen, this.ctx.currentTime + 0.0005);
    if (this.playSample(pad, t, level, destination)) return;
    const placement = PAD_PLACEMENT[pad];
    const bus = this.createVoiceBus(destination, placement.pan, placement.room);

    switch (pad) {
      case "kick":
        this.kick(t, level, bus);
        break;
      case "snare":
        this.snare(t, level, bus);
        break;
      case "hihat_closed":
        this.chokeOpenHat(t);
        this.hihat(t, level, bus, false);
        break;
      case "hihat_open":
        this.chokeOpenHat(t);
        this.hihat(t, level, bus, true);
        break;
      case "tom_high":
        this.tom(t, level, bus, 196, 0.44);
        break;
      case "tom_mid":
        this.tom(t, level, bus, 146, 0.56);
        break;
      case "tom_floor":
        this.tom(t, level, bus, 94, 0.74);
        break;
      case "crash_left":
        this.crash(t, level, bus, 0);
        break;
      case "crash_right":
        this.crash(t, level, bus, 1);
        break;
      case "ride":
        this.ride(t, level, bus);
        break;
    }
  }

  /** Woodblock-style metronome click; accented downbeats are a fifth higher and brighter. */
  triggerClick(when: number, accent: boolean, destination: AudioNode): void {
    const safeWhen = Number.isFinite(when) ? when : this.ctx.currentTime;
    const t = Math.max(safeWhen, this.ctx.currentTime + 0.0005);
    const pitch = (accent ? 1660 : 1180) * this.humanize(0.004);
    const peak = accent ? 0.24 : 0.13;

    const body = this.createOscillator("triangle", pitch);
    body.frequency.setValueAtTime(pitch, t);
    body.frequency.exponentialRampToValueAtTime(pitch * 0.94, t + 0.02);
    const bodyFilter = this.createFilter({ type: "bandpass", frequency: pitch, q: 5 });
    const bodyGain = this.decayEnvelope(t, peak, 0.0008, accent ? 0.055 : 0.04);
    body.connect(bodyFilter);
    bodyFilter.connect(bodyGain);
    bodyGain.connect(destination);
    body.start(t);
    body.stop(t + 0.075);

    const overtone = this.createOscillator("sine", pitch * 2.01);
    const overtoneGain = this.decayEnvelope(t, peak * 0.32, 0.0006, accent ? 0.025 : 0.018);
    overtone.connect(overtoneGain);
    overtoneGain.connect(destination);
    overtone.start(t);
    overtone.stop(t + 0.045);

    this.noiseHit(t, destination, 0.02, peak * 0.5, 0.0005, 0.004, [
      { type: "bandpass", frequency: 4200, q: 1.4 },
    ]);
  }

  /** Immediately silences a ringing open hi-hat (also happens when the closed hat hits). */
  chokeOpenHat(when: number = this.ctx.currentTime): void {
    const t = Math.max(Number.isFinite(when) ? when : this.ctx.currentTime, this.ctx.currentTime);
    const voice = this.openHatVoice;
    if (voice) {
      this.openHatVoice = null;
      for (const envelope of voice.envelopes) {
        try {
          const param = envelope.gain;
          if (typeof param.cancelAndHoldAtTime === "function") {
            param.cancelAndHoldAtTime(t);
          } else {
            param.cancelScheduledValues(t);
            param.setValueAtTime(Math.max(param.value, MIN_GAIN), t);
          }
          param.exponentialRampToValueAtTime(MIN_GAIN, t + 0.022);
        } catch {
          // A voice that already ended cannot be ramped; nothing to silence.
        }
      }
      for (const source of voice.sources) {
        try {
          source.stop(t + 0.03);
        } catch {
          // Already stopped and cleaned up.
        }
      }
    }
    const sampleVoice = this.openHatSample;
    if (sampleVoice) {
      this.openHatSample = null;
      try {
        const param = sampleVoice.gain.gain;
        if (typeof param.cancelAndHoldAtTime === "function") {
          param.cancelAndHoldAtTime(t);
        } else {
          param.cancelScheduledValues(t);
          param.setValueAtTime(Math.max(param.value, MIN_GAIN), t);
        }
        param.exponentialRampToValueAtTime(MIN_GAIN, t + 0.022);
        sampleVoice.source.stop(t + 0.03);
      } catch {
        // The recorded open hat already ended; nothing left to choke.
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Recorded kit voice
  // ---------------------------------------------------------------------------

  /**
   * Plays one recorded hit when a sample bank is installed. Returns false when the pad has
   * no recorded sample, which drops the caller back to the procedural voice.
   */
  private playSample(pad: Pad, t: number, level: number, destination: AudioNode): boolean {
    const padBank = this.sampleBank?.pads[pad];
    if (!padBank) return false;
    const useSoft = level < SAMPLE_LAYER_SPLIT && padBank.soft.length > 0;
    const layer = useSoft ? "soft" : padBank.hard.length > 0 ? "hard" : "soft";
    const list = layer === "soft" ? padBank.soft : padBank.hard;
    if (list.length === 0) return false;

    const cursor = this.sampleCursor[pad] ?? 0;
    const sample = list[cursor % list.length];
    if (!sample) return false;
    this.sampleCursor[pad] = (cursor + 1) % 100_000;

    if (pad === "hihat_closed" || pad === "hihat_open") this.chokeOpenHat(t);

    const placement = PAD_PLACEMENT[pad];
    const bus = this.createVoiceBus(destination, placement.pan, SAMPLE_ROOM_SEND);
    const source = this.ctx.createBufferSource();
    source.buffer = sample.buffer;
    // A touch of detune keeps repeated round robins from sounding stamped.
    source.playbackRate.value = clamp(this.humanize(layer === "soft" ? 0.004 : 0.007), 0.9, 1.1);

    const velocityGain = useSoft
      ? clamp(level / SAMPLE_LAYER_SPLIT, 0.12, 1)
      : clamp(0.55 + ((level - SAMPLE_LAYER_SPLIT) / (1 - SAMPLE_LAYER_SPLIT)) * 0.5, 0.3, 1.08);
    const top = Math.max(MIN_GAIN * 2, sample.scale * velocityGain);

    const gain = this.createGain(MIN_GAIN);
    const duration = sample.buffer.duration / Math.max(0.5, source.playbackRate.value);
    gain.gain.setValueAtTime(MIN_GAIN, t);
    gain.gain.linearRampToValueAtTime(top, t + 0.0015);
    if (Number.isFinite(duration) && duration > SAMPLE_FADE_OUT_SEC * 2 && pad !== "hihat_open") {
      const fadeStart = t + duration - SAMPLE_FADE_OUT_SEC;
      gain.gain.setValueAtTime(top, fadeStart);
      gain.gain.linearRampToValueAtTime(MIN_GAIN, t + duration);
    }
    source.connect(gain);
    gain.connect(bus);
    source.start(t);

    if (pad === "hihat_open") {
      const voice: OpenHatSampleVoice = { source, gain };
      this.openHatSample = voice;
      source.onended = () => {
        if (this.openHatSample === voice) this.openHatSample = null;
      };
    }
    return true;
  }

  // ---------------------------------------------------------------------------
  // Voices
  // ---------------------------------------------------------------------------

  private kick(t: number, level: number, bus: AudioNode): void {
    // Beater impact briefly lifts the pitch of the batter head before the
    // fundamental settles near 55 Hz, which keeps the low end controlled.
    const startHz = 152 * this.humanize(0.02);
    const decay = 0.4 + level * 0.08;

    const body = this.createOscillator("sine", startHz);
    body.frequency.setValueAtTime(startHz, t);
    body.frequency.exponentialRampToValueAtTime(68, t + 0.038);
    body.frequency.exponentialRampToValueAtTime(56, t + 0.13);
    body.frequency.exponentialRampToValueAtTime(52, t + 0.36);
    const shaper = this.createSaturator(1.65);
    const bodyGain = this.createGain(MIN_GAIN);
    bodyGain.gain.setValueAtTime(MIN_GAIN, t);
    bodyGain.gain.linearRampToValueAtTime(level * 0.64, t + 0.0025);
    bodyGain.gain.exponentialRampToValueAtTime(level * 0.46, t + 0.045);
    bodyGain.gain.exponentialRampToValueAtTime(level * 0.18, t + 0.16);
    bodyGain.gain.exponentialRampToValueAtTime(MIN_GAIN, t + decay - 0.04);
    body.connect(shaper);
    shaper.connect(bodyGain);
    bodyGain.connect(bus);
    body.start(t);
    body.stop(t + decay + 0.02);

    // Second head mode and beater thud carry the kick on small speakers.
    const punch = this.createOscillator("triangle", 248);
    punch.frequency.setValueAtTime(248, t);
    punch.frequency.exponentialRampToValueAtTime(118, t + 0.05);
    const punchGain = this.decayEnvelope(t, level * 0.22, 0.0015, 0.16);
    punch.connect(punchGain);
    punchGain.connect(bus);
    punch.start(t);
    punch.stop(t + 0.2);

    // Felt beater click and the shell's low knock. The band-passed noise loses
    // most of its raw amplitude, so transient layers carry a healthy boost.
    this.noiseHit(t, bus, 0.22, level * 1.15, 0.0008, 0.18, [
      { type: "bandpass", frequency: 2900 * this.humanize(0.05), q: 0.8 },
      { type: "highpass", frequency: 1000, q: 0.7 },
    ]);
    this.noiseHit(t, bus, 0.24, level * 0.6, 0.0015, 0.22, [
      { type: "bandpass", frequency: 780 * this.humanize(0.04), q: 0.9 },
    ]);
  }

  private snare(t: number, level: number, bus: AudioNode): void {
    // Tuned head and shell modes; the fundamental carries the drum's body
    // while the wires supply the broadband crack.
    const headPitch = 204 * this.humanize(0.012);
    const head = this.createOscillator("triangle", headPitch);
    head.frequency.setValueAtTime(headPitch, t);
    head.frequency.exponentialRampToValueAtTime(184, t + 0.05);
    const headGain = this.decayEnvelope(t, level * 0.4, 0.0018, 0.15);
    head.connect(headGain);
    headGain.connect(bus);
    head.start(t);
    head.stop(t + 0.18);

    const shell = this.createOscillator("sine", 344);
    shell.frequency.setValueAtTime(344, t);
    shell.frequency.exponentialRampToValueAtTime(312, t + 0.03);
    const shellGain = this.decayEnvelope(t, level * 0.22, 0.0015, 0.1);
    shell.connect(shellGain);
    shellGain.connect(bus);
    shell.start(t);
    shell.stop(t + 0.13);

    // Snare-wire noise: bright sizzle, a quick bloom, then a soft tail.
    const wireDuration = 0.4 + level * 0.07;
    const wires = this.noiseBus(t, wireDuration, [
      { type: "highpass", frequency: 1000, q: 0.7 },
      { type: "peaking", frequency: 3600 * this.humanize(0.03), q: 0.85, gain: 3.5 },
      { type: "lowpass", frequency: 8200, q: 0.6 },
    ]);
    const wireGain = this.createGain(MIN_GAIN);
    wireGain.gain.setValueAtTime(MIN_GAIN, t);
    wireGain.gain.linearRampToValueAtTime(level * 0.4, t + 0.0015);
    wireGain.gain.exponentialRampToValueAtTime(level * 0.22, t + 0.09);
    wireGain.gain.exponentialRampToValueAtTime(MIN_GAIN, t + wireDuration - 0.03);
    wires.tail.connect(wireGain);
    wireGain.connect(bus);

    // Lower buzz of the wires under the sizzle.
    this.noiseHit(t, bus, 0.3, level * 0.2, 0.002, 0.17, [
      { type: "bandpass", frequency: 1550, q: 0.65 },
      { type: "lowpass", frequency: 5200, q: 0.5 },
    ]);

    // Stick attack.
    this.noiseHit(t, bus, 0.08, level * 0.6, 0.0008, 0.06, [
      { type: "bandpass", frequency: 4200 * this.humanize(0.05), q: 0.9 },
    ]);
  }

  private hihat(t: number, level: number, bus: AudioNode, open: boolean): void {
    if (!open) {
      const metal = this.metalBus(t, 0.09, [
        { type: "highpass", frequency: 5400 * this.humanize(0.02), q: 0.9 },
        { type: "peaking", frequency: 8400, q: 1.1, gain: 4 },
      ]);
      const metalGain = this.decayEnvelope(t, level * 0.44, 0.001, 0.05);
      metal.tail.connect(metalGain);
      metalGain.connect(bus);

      this.noiseHit(t, bus, 0.075, level * 0.3, 0.001, 0.038, [
        { type: "highpass", frequency: 6500, q: 0.8 },
        { type: "peaking", frequency: 9000, q: 0.9, gain: 3 },
      ]);

      // Stick "chick" knock, the short mid knock of the two cymbals meeting.
      this.noiseHit(t, bus, 0.08, level * 0.55, 0.0008, 0.055, [
        { type: "bandpass", frequency: 3600 * this.humanize(0.04), q: 1.3 },
      ]);
      return;
    }

    // Open hat: a sizzling cluster with a slow swell and a long, softly fading shimmer.
    const life = 0.78 + level * 0.2;
    const metal = this.metalBus(t, life + 0.05, [
      { type: "highpass", frequency: 4200, q: 0.8 },
      { type: "peaking", frequency: 7200, q: 1.0, gain: 4 },
    ]);
    const metalGain = this.createGain(MIN_GAIN);
    metalGain.gain.setValueAtTime(MIN_GAIN, t);
    metalGain.gain.linearRampToValueAtTime(level * 0.38, t + 0.002);
    metalGain.gain.exponentialRampToValueAtTime(level * 0.3, t + 0.12);
    metalGain.gain.exponentialRampToValueAtTime(MIN_GAIN, t + life);
    metal.tail.connect(metalGain);
    metalGain.connect(bus);

    const sizzle = this.noiseBus(t, life, [
      { type: "highpass", frequency: 5200, q: 0.7 },
      { type: "peaking", frequency: 8400, q: 0.9, gain: 3 },
      { type: "lowpass", frequency: 13500, q: 0.5 },
    ]);
    const sizzleGain = this.createGain(MIN_GAIN);
    sizzleGain.gain.setValueAtTime(MIN_GAIN, t);
    sizzleGain.gain.linearRampToValueAtTime(level * 0.28, t + 0.003);
    sizzleGain.gain.exponentialRampToValueAtTime(level * 0.22, t + 0.16);
    sizzleGain.gain.exponentialRampToValueAtTime(MIN_GAIN, t + life * 0.9);
    sizzle.tail.connect(sizzleGain);
    sizzleGain.connect(bus);

    this.noiseHit(t, bus, 0.12, level * 0.5, 0.002, 0.085, [
      { type: "bandpass", frequency: 2900, q: 1.0 },
    ]);

    const voice: OpenHatVoice = {
      envelopes: [metalGain, sizzleGain],
      sources: [metal.source, sizzle.source],
    };
    this.openHatVoice = voice;
    sizzle.source.onended = () => {
      if (this.openHatVoice === voice) this.openHatVoice = null;
    };
  }

  private tom(
    t: number,
    level: number,
    bus: AudioNode,
    frequency: number,
    decaySec: number,
  ): void {
    const pitch = frequency * this.humanize(0.01);
    const length = decaySec * (0.9 + level * 0.2);

    // Stick impact bends the head only slightly; real toms keep their pitch.
    const body = this.createOscillator("sine", pitch * 1.16);
    body.frequency.setValueAtTime(pitch * 1.16, t);
    body.frequency.exponentialRampToValueAtTime(pitch * 1.03, t + 0.05);
    body.frequency.exponentialRampToValueAtTime(pitch, t + 0.15);
    const bodyGain = this.createGain(MIN_GAIN);
    bodyGain.gain.setValueAtTime(MIN_GAIN, t);
    bodyGain.gain.linearRampToValueAtTime(level * 0.76, t + 0.0025);
    bodyGain.gain.exponentialRampToValueAtTime(level * 0.44, t + 0.09);
    bodyGain.gain.exponentialRampToValueAtTime(level * 0.14, t + length * 0.55);
    bodyGain.gain.exponentialRampToValueAtTime(MIN_GAIN, t + length);
    const shaper = this.createSaturator(1.3);
    body.connect(shaper);
    shaper.connect(bodyGain);
    bodyGain.connect(bus);
    body.start(t);
    body.stop(t + length + 0.02);

    // Upper modes of a circular drum head (1.593, 2.136, 2.296, 2.653).
    const modes = [
      { ratio: 1.593, weight: 0.3, decay: length * 0.44 },
      { ratio: 2.136, weight: 0.17, decay: length * 0.27 },
      { ratio: 2.296, weight: 0.1, decay: length * 0.2 },
      { ratio: 2.653, weight: 0.06, decay: length * 0.15 },
    ] as const;
    for (const mode of modes) {
      const modePitch = pitch * mode.ratio * this.humanize(0.004);
      const osc = this.createOscillator("sine", modePitch);
      osc.frequency.setValueAtTime(modePitch * 1.01, t);
      osc.frequency.exponentialRampToValueAtTime(modePitch, t + 0.06);
      const gain = this.decayEnvelope(t, level * mode.weight, 0.0018, mode.decay);
      osc.connect(gain);
      gain.connect(bus);
      osc.start(t);
      osc.stop(t + mode.decay + 0.03);
    }

    // Stick attack scales with velocity; soft hits are mostly felt and body.
    const attackScale = 0.4 + level * 0.6;
    const stickFrequency = clamp(pitch * 9.5, 1100, 3400);
    this.noiseHit(t, bus, 0.24, level * 1.05 * attackScale, 0.0008, 0.2, [
      { type: "bandpass", frequency: stickFrequency, q: 0.85 },
    ]);
    this.noiseHit(t, bus, 0.18, level * 0.48 * attackScale, 0.0005, 0.14, [
      { type: "highpass", frequency: 2800, q: 0.7 },
    ]);
    // Wrist/flesh dampening thud.
    this.noiseHit(t, bus, 0.2, level * 0.36, 0.001, 0.19, [
      { type: "bandpass", frequency: clamp(pitch * 4.2, 420, 1100), q: 1.1 },
    ]);
  }

  private crash(t: number, level: number, bus: AudioNode, variant: number): void {
    const detune = variant === 0 ? 1 : 1.13;
    const length = 2.8 + level * 0.4;

    // Dense metallic cluster, lower cutoff than a hat so the crash has clang.
    const metal = this.metalBus(t, length + 0.15, [
      { type: "highpass", frequency: 1750 * detune, q: 0.6 },
      { type: "peaking", frequency: 5600 * detune, q: 0.8, gain: 3 },
    ]);
    const metalGain = this.createGain(MIN_GAIN);
    metalGain.gain.setValueAtTime(MIN_GAIN, t);
    metalGain.gain.linearRampToValueAtTime(level * 0.43, t + 0.004);
    metalGain.gain.exponentialRampToValueAtTime(level * 0.3, t + 0.28);
    metalGain.gain.exponentialRampToValueAtTime(level * 0.15, t + 0.95);
    metalGain.gain.exponentialRampToValueAtTime(level * 0.055, t + 2.0);
    metalGain.gain.exponentialRampToValueAtTime(MIN_GAIN, t + length);
    metal.tail.connect(metalGain);
    metalGain.connect(bus);

    // Broad roar of the wash.
    const roar = this.noiseBus(t, length, [
      { type: "bandpass", frequency: 4300 * detune, q: 0.45 },
      { type: "highpass", frequency: 2200, q: 0.5 },
    ]);
    const roarGain = this.createGain(MIN_GAIN);
    roarGain.gain.setValueAtTime(MIN_GAIN, t);
    roarGain.gain.linearRampToValueAtTime(level * 0.38, t + 0.003);
    roarGain.gain.exponentialRampToValueAtTime(level * 0.19, t + 0.32);
    roarGain.gain.exponentialRampToValueAtTime(level * 0.09, t + 1.1);
    roarGain.gain.exponentialRampToValueAtTime(MIN_GAIN, t + length);
    roar.tail.connect(roarGain);
    roarGain.connect(bus);

    // Airy top end that rings after the roar has fallen away.
    this.noiseHit(t, bus, length * 0.85, level * 0.19, 0.002, length * 0.42, [
      { type: "highpass", frequency: 7800 * detune, q: 0.6 },
    ]);

    // Gong-like body: the first partials of a bronze cymbal sit in the low mids.
    const bodyPartials = [
      [472, 0.09, 1.35],
      [618, 0.075, 1.15],
      [945, 0.06, 0.85],
      [1370, 0.045, 0.6],
      [1910, 0.03, 0.45],
    ] as const;
    for (const [base, weight, decay] of bodyPartials) {
      const partialPitch = base * detune * this.humanize(0.006);
      const partial = this.createOscillator("sine", partialPitch);
      partial.frequency.setValueAtTime(partialPitch, t);
      const partialGain = this.decayEnvelope(t, level * weight, 0.003, decay);
      partial.connect(partialGain);
      partialGain.connect(bus);
      partial.start(t);
      partial.stop(t + decay + 0.04);
    }

    // Inharmonic shimmer partials keep the cymbal bright as the noise decays.
    const partials = [4270, 5380, 6710, 8230, 9860];
    for (let index = 0; index < partials.length; index += 1) {
      const base = partials[index] ?? 5000;
      const partialPitch = base * detune * this.humanize(0.004);
      const partial = this.createOscillator("sine", partialPitch);
      partial.frequency.setValueAtTime(partialPitch, t);
      const decay = 1.5 + (index % 2) * 0.45;
      const partialGain = this.decayEnvelope(t, level * (0.05 - index * 0.006), 0.003, decay);
      partial.connect(partialGain);
      partialGain.connect(bus);
      partial.start(t);
      partial.stop(t + decay + 0.04);
    }

    // Low-mid gong bloom and bright stick splash at the strike.
    this.noiseHit(t, bus, 0.55, level * 0.38, 0.002, 0.32, [
      { type: "bandpass", frequency: 900 * detune, q: 0.5 },
    ]);
    this.noiseHit(t, bus, 0.24, level * 0.68, 0.001, 0.16, [
      { type: "bandpass", frequency: 5800 * detune, q: 0.5 },
    ]);
  }

  private ride(t: number, level: number, bus: AudioNode): void {
    const length = 1.8 + level * 0.25;

    // Stick ping partials.
    const pingPartials = [
      [2580, 0.12],
      [3120, 0.105],
      [4010, 0.09],
      [5240, 0.075],
      [6740, 0.06],
    ] as const;
    for (const [frequency, weight] of pingPartials) {
      const osc = this.createOscillator("sine", frequency * this.humanize(0.003));
      const decay = 0.34 + weight * 2.2;
      const envelope = this.decayEnvelope(t, level * weight, 0.0012, decay);
      osc.connect(envelope);
      envelope.connect(bus);
      osc.start(t);
      osc.stop(t + decay + 0.04);
    }

    // Bell partials ring noticeably longer than the ping.
    const bellPartials = [
      [1970, 0.075],
      [2960, 0.065],
      [4130, 0.05],
    ] as const;
    for (const [frequency, weight] of bellPartials) {
      const osc = this.createOscillator("sine", frequency * this.humanize(0.003));
      const envelope = this.decayEnvelope(t, level * weight, 0.002, 0.95);
      osc.connect(envelope);
      envelope.connect(bus);
      osc.start(t);
      osc.stop(t + 1.04);
    }

    // Narrow metallic wash rather than the crash's broad roar.
    const wash = this.metalBus(t, length + 0.05, [
      { type: "highpass", frequency: 4800, q: 0.7 },
      { type: "bandpass", frequency: 6900 * this.humanize(0.02), q: 0.9 },
    ]);
    const washGain = this.createGain(MIN_GAIN);
    washGain.gain.setValueAtTime(MIN_GAIN, t);
    washGain.gain.linearRampToValueAtTime(level * 0.3, t + 0.002);
    washGain.gain.exponentialRampToValueAtTime(level * 0.19, t + 0.45);
    washGain.gain.exponentialRampToValueAtTime(level * 0.1, t + 1.1);
    washGain.gain.exponentialRampToValueAtTime(level * 0.05, t + 1.75);
    washGain.gain.exponentialRampToValueAtTime(MIN_GAIN, t + length);
    wash.tail.connect(washGain);
    washGain.connect(bus);

    // Airy cymbal shimmer sustains under the wash until the source ends.
    const air = this.noiseBus(t, length, [{ type: "highpass", frequency: 5600, q: 0.6 }]);
    const airGain = this.createGain(MIN_GAIN);
    airGain.gain.setValueAtTime(MIN_GAIN, t);
    airGain.gain.linearRampToValueAtTime(level * 0.24, t + 0.003);
    airGain.gain.exponentialRampToValueAtTime(level * 0.14, t + 0.35);
    airGain.gain.exponentialRampToValueAtTime(level * 0.08, t + 1.0);
    airGain.gain.exponentialRampToValueAtTime(level * 0.04, t + 1.65);
    airGain.gain.exponentialRampToValueAtTime(MIN_GAIN, t + length);
    air.tail.connect(airGain);
    airGain.connect(bus);

    // Hard stick "ting" at the strike, the signature of a ride hit.
    this.noiseHit(t, bus, 0.16, level * 0.62, 0.0008, 0.11, [
      { type: "bandpass", frequency: 4200 * this.humanize(0.04), q: 0.8 },
    ]);
  }

  // ---------------------------------------------------------------------------
  // Graph helpers
  // ---------------------------------------------------------------------------

  private random(): number {
    let state = this.randomState;
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    this.randomState = state >>> 0;
    return this.randomState / 0xffffffff;
  }

  /** Slight per-hit pitch/level variation so repeated strokes sound played, not stepped. */
  private humanize(spread: number): number {
    return 1 + (this.random() * 2 - 1) * spread;
  }

  private createGain(value: number): GainNode {
    const gain = this.ctx.createGain();
    gain.gain.value = value;
    return gain;
  }

  private createOscillator(type: OscillatorType, frequency: number): OscillatorNode {
    const oscillator = this.ctx.createOscillator();
    oscillator.type = type;
    oscillator.frequency.value = frequency;
    return oscillator;
  }

  private createFilter(spec: FilterSpec): BiquadFilterNode {
    const filter = this.ctx.createBiquadFilter();
    filter.type = spec.type;
    filter.frequency.value = spec.frequency;
    filter.Q.value = spec.q ?? 0.7;
    if (spec.type === "peaking" || spec.type === "lowshelf" || spec.type === "highshelf") {
      filter.gain.value = spec.gain ?? 0;
    }
    return filter;
  }

  private createSaturator(drive: number): WaveShaperNode {
    const shaper = this.ctx.createWaveShaper();
    shaper.curve = saturatorCurve(drive);
    shaper.oversample = "2x";
    return shaper;
  }

  private decayEnvelope(t: number, peak: number, attackSec: number, decaySec: number): GainNode {
    const envelope = this.createGain(MIN_GAIN);
    const top = Math.max(peak, MIN_GAIN * 2);
    const attack = Math.max(attackSec, 0.0005);
    envelope.gain.setValueAtTime(MIN_GAIN, t);
    envelope.gain.linearRampToValueAtTime(top, t + attack);
    envelope.gain.exponentialRampToValueAtTime(MIN_GAIN, t + attack + Math.max(decaySec, 0.005));
    return envelope;
  }

  /**
   * Routes one hit to dry output (panned when the pad sits off-centre) and to a
   * shared room convolver for that destination. The send is post-envelope because
   * every layer connects its own envelope into this bus.
   */
  private createVoiceBus(destination: AudioNode, pan: number, room: number): GainNode {
    const input = this.createGain(1);
    let tail: AudioNode = input;
    if (pan !== 0 && typeof this.ctx.createStereoPanner === "function") {
      const panner = this.ctx.createStereoPanner();
      panner.pan.value = clamp(pan, -1, 1);
      input.connect(panner);
      tail = panner;
    }
    tail.connect(destination);

    if (room > 0 && typeof this.ctx.createConvolver === "function") {
      let entry = roomReturnCache.get(destination);
      if (!entry || entry.context !== this.ctx) {
        const input = this.createGain(1);
        const convolver = this.ctx.createConvolver();
        convolver.normalize = true;
        convolver.buffer = this.buffers.room;
        input.connect(convolver);
        convolver.connect(destination);
        entry = { input, context: this.ctx };
        roomReturnCache.set(destination, entry);
      }
      const send = this.createGain(room);
      input.connect(send);
      send.connect(entry.input);
    }
    return input;
  }

  private bufferBus(
    buffer: AudioBuffer,
    bufferSeconds: number,
    t: number,
    duration: number,
    filters: readonly FilterSpec[],
  ): BufferLayer {
    const source = this.ctx.createBufferSource();
    source.buffer = buffer;
    let tail: AudioNode = source;
    for (const spec of filters) {
      const filter = this.createFilter(spec);
      tail.connect(filter);
      tail = filter;
    }
    const room = Math.max(0, bufferSeconds - duration - SOURCE_MARGIN);
    source.start(t, this.random() * room);
    source.stop(t + duration);
    return { source, tail };
  }

  private noiseBus(t: number, duration: number, filters: readonly FilterSpec[]): BufferLayer {
    return this.bufferBus(this.buffers.noise, NOISE_SECONDS, t, duration, filters);
  }

  private metalBus(t: number, duration: number, filters: readonly FilterSpec[]): BufferLayer {
    return this.bufferBus(this.buffers.metal, METAL_SECONDS, t, duration, filters);
  }

  private noiseHit(
    t: number,
    bus: AudioNode,
    duration: number,
    peak: number,
    attack: number,
    decay: number,
    filters: readonly FilterSpec[],
  ): GainNode {
    const layer = this.noiseBus(t, duration, filters);
    const envelope = this.decayEnvelope(t, peak, attack, decay);
    layer.tail.connect(envelope);
    envelope.connect(bus);
    return envelope;
  }
}

// -----------------------------------------------------------------------------
// Shared buffers (one set per AudioContext, generated deterministically)
// -----------------------------------------------------------------------------

function getContextBuffers(ctx: BaseAudioContext): ContextBuffers {
  const cached = bufferCache.get(ctx);
  if (cached) return cached;
  const buffers: ContextBuffers = {
    noise: createNoiseBuffer(ctx),
    metal: createMetalBuffer(ctx),
    room: createRoomBuffer(ctx),
  };
  bufferCache.set(ctx, buffers);
  return buffers;
}

function saturatorCurve(drive: number): Float32Array<ArrayBuffer> {
  const cached = saturatorCurves.get(drive);
  if (cached) return cached;
  const size = 1024;
  const curve = new Float32Array(size);
  const norm = Math.tanh(drive);
  for (let index = 0; index < size; index += 1) {
    const x = (index / (size - 1)) * 2 - 1;
    curve[index] = Math.tanh(drive * x) / norm;
  }
  saturatorCurves.set(drive, curve);
  return curve;
}

function createNoiseBuffer(ctx: BaseAudioContext): AudioBuffer {
  const length = Math.max(1, Math.floor(ctx.sampleRate * NOISE_SECONDS));
  const buffer = ctx.createBuffer(1, length, ctx.sampleRate);
  const data = buffer.getChannelData(0);
  const rand = createRng(0x9e3779b9);
  for (let index = 0; index < length; index += 1) {
    data[index] = rand() * 2 - 1;
  }
  return buffer;
}

/**
 * Dense inharmonic metal source: six soft square oscillators at the classic
 * electronic-cymbal ratios. Per-voice high-pass and band-pass filters carve it
 * into hi-hat sizzle, crash wash or ride ping.
 */
function createMetalBuffer(ctx: BaseAudioContext): AudioBuffer {
  const length = Math.max(1, Math.floor(ctx.sampleRate * METAL_SECONDS));
  const buffer = ctx.createBuffer(1, length, ctx.sampleRate);
  const data = buffer.getChannelData(0);
  const bases = [205.3, 304.4, 369.6, 522.7, 540.0, 800.0];
  const phases = [0.11, 0.37, 0.73, 0.19, 0.59, 0.91];
  const increments = bases.map((base) => (base * 2 * Math.PI) / ctx.sampleRate);
  for (let index = 0; index < length; index += 1) {
    let sum = 0;
    for (let voice = 0; voice < increments.length; voice += 1) {
      const increment = increments[voice] ?? 0;
      const phase = phases[voice] ?? 0;
      sum += Math.tanh(3.2 * Math.sin(increment * index + phase));
    }
    data[index] = sum * 0.17;
  }
  return buffer;
}

/**
 * Small wooden-room impulse: two decorrelated channels with a handed early
 * reflection cluster and a fast-decaying, gently low-passed diffuse tail.
 */
function createRoomBuffer(ctx: BaseAudioContext): AudioBuffer {
  const sampleRate = ctx.sampleRate;
  const length = Math.max(1, Math.floor(sampleRate * ROOM_SECONDS));
  const buffer = ctx.createBuffer(2, length, sampleRate);
  for (let channel = 0; channel < 2; channel += 1) {
    const data = buffer.getChannelData(channel);
    const rand = createRng(0x51f15e + channel * 0x9e37);
    const tau = 0.16 + channel * 0.015;
    let lowpass = 0;
    for (let index = 0; index < length; index += 1) {
      const seconds = index / sampleRate;
      const white = rand() * 2 - 1;
      lowpass += 0.38 * (white - lowpass);
      const tail = Math.exp(-seconds / tau) * (1 - Math.exp(-seconds / 0.009));
      data[index] = lowpass * tail;
    }
    const reflections = [0.011, 0.019, 0.028, 0.041, 0.057];
    for (let tap = 0; tap < reflections.length; tap += 1) {
      const time = reflections[tap] ?? 0;
      const position = Math.floor((time + channel * 0.0023) * sampleRate);
      if (position < length) {
        const sign = tap % 2 === 0 ? 1 : -1;
        const previous = data[position] ?? 0;
        data[position] = previous + sign * (0.55 - tap * 0.09);
      }
    }
  }
  return buffer;
}
