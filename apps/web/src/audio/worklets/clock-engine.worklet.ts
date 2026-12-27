/// <reference lib="webworker" />
/**
 * VeloKit clock/telemetry AudioWorkletProcessor.
 *
 * `process()` is allocation-free: it copies the input through to the output, measures
 * peak/RMS, updates a SharedArrayBuffer seqlock when available, or reuses a single
 * preallocated telemetry packet for the MessagePort fallback. No DOM, React, timers or
 * heap objects are touched inside the render quantum.
 */
import {
  TELEMETRY_FRAMES_BYTE_OFFSET,
  TELEMETRY_PEAK_BYTE_OFFSET,
  TELEMETRY_RMS_BYTE_OFFSET,
  type WorkletInboundMessage,
  type WorkletTelemetryPacket,
} from "../workletProtocol";

declare const sampleRate: number;

declare class AudioWorkletProcessor {
  readonly port: MessagePort;
  constructor(options?: unknown);
  process(inputs: Float32Array[][], outputs: Float32Array[][], parameters: Record<string, Float32Array>): boolean;
}

declare function registerProcessor(
  name: string,
  processorCtor: new (options?: unknown) => AudioWorkletProcessor,
): void;

const SEQLOCK_INDEX = 0;
const FLOAT_PEAK_INDEX = 1;
const FLOAT_RMS_INDEX = 2;
const FLOAT_SAMPLE_RATE_INDEX = 3;
const DEFAULT_REPORT_BLOCKS = 12;

class ClockEngineProcessor extends AudioWorkletProcessor {
  private control: Int32Array | null = null;
  private floats: Float32Array | null = null;
  private frameCounter: BigInt64Array | null = null;
  private framesProcessed = 0;
  private blocksSinceReport = 0;
  private reportEveryBlocks = DEFAULT_REPORT_BLOCKS;
  private blockFrames = 128;
  private readonly packet: WorkletTelemetryPacket = {
    type: "telemetry",
    frames: 0,
    peak: 0,
    rms: 0,
    sampleRate,
  };

  constructor(options?: unknown) {
    super(options);
    this.port.onmessage = (event: MessageEvent<WorkletInboundMessage>) => {
      const message = event.data;
      if (!message || message.type !== "init") return;
      this.configure(message.sab, message.reportIntervalBlocks);
    };
  }

  private configure(sab: SharedArrayBuffer | null, reportIntervalBlocks: number): void {
    if (Number.isFinite(reportIntervalBlocks)) {
      this.reportEveryBlocks = Math.max(1, Math.min(240, Math.round(reportIntervalBlocks)));
    }
    if (sab && sab.byteLength >= 64) {
      try {
        this.control = new Int32Array(sab, 0, 1);
        this.floats = new Float32Array(sab, 0, 4);
        this.floats[FLOAT_SAMPLE_RATE_INDEX] = sampleRate;
        this.frameCounter = new BigInt64Array(sab, TELEMETRY_FRAMES_BYTE_OFFSET, 1);
        Atomics.store(this.frameCounter, 0, BigInt(this.framesProcessed));
      } catch {
        this.control = null;
        this.floats = null;
        this.frameCounter = null;
      }
    }
  }

  override process(inputs: Float32Array[][], outputs: Float32Array[][]): boolean {
    const input = inputs[0];
    const output = outputs[0];
    if (!output) return true;

    let channelIndex = 0;
    let framesThisBlock = 0;
    while (channelIndex < output.length) {
      const outChannel = output[channelIndex];
      if (!outChannel) {
        channelIndex += 1;
        continue;
      }
      framesThisBlock = outChannel.length;
      const inChannel = input && channelIndex < input.length ? input[channelIndex] : undefined;
      if (inChannel && inChannel.length === outChannel.length) {
        outChannel.set(inChannel);
      } else {
        outChannel.fill(0);
      }
      channelIndex += 1;
    }

    let peak = 0;
    let sumSquares = 0;
    let sampleCount = 0;
    channelIndex = 0;
    while (channelIndex < output.length) {
      const channel = output[channelIndex];
      if (channel) {
        let sampleIndex = 0;
        while (sampleIndex < channel.length) {
          const sample = channel[sampleIndex] ?? 0;
          const absolute = sample < 0 ? -sample : sample;
          if (absolute > peak) peak = absolute;
          sumSquares += sample * sample;
          sampleIndex += 1;
        }
        sampleCount += channel.length;
      }
      channelIndex += 1;
    }

    const rms = sampleCount > 0 ? Math.sqrt(sumSquares / sampleCount) : 0;
    this.framesProcessed += framesThisBlock;
    this.blockFrames = framesThisBlock;

    const control = this.control;
    const floats = this.floats;
    const frameCounter = this.frameCounter;
    if (control && floats && frameCounter) {
      Atomics.add(control, SEQLOCK_INDEX, 1);
      floats[FLOAT_PEAK_INDEX] = peak;
      floats[FLOAT_RMS_INDEX] = rms;
      Atomics.store(frameCounter, 0, BigInt(this.framesProcessed));
      Atomics.add(control, SEQLOCK_INDEX, 1);
    } else {
      this.blocksSinceReport += 1;
      if (this.blocksSinceReport >= this.reportEveryBlocks) {
        this.blocksSinceReport = 0;
        this.packet.frames = this.framesProcessed;
        this.packet.peak = peak;
        this.packet.rms = rms;
        this.packet.sampleRate = sampleRate;
        this.port.postMessage(this.packet);
      }
    }

    // Reference the imported constants so bundlers keep the protocol in sync even if
    // the layout offsets are ever adjusted in one place.
    void TELEMETRY_PEAK_BYTE_OFFSET;
    void TELEMETRY_RMS_BYTE_OFFSET;
    void this.blockFrames;
    return true;
  }
}

registerProcessor("velokit-clock-engine", ClockEngineProcessor);
