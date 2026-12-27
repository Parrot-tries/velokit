export const CLOCK_WORKLET_NAME = "velokit-clock-engine";
export const CLOCK_WORKLET_MODULE_URL = "/worklets/clock-engine.worklet.js";

/**
 * SharedArrayBuffer layout (64 bytes):
 * - Int32  @ 0   seqlock sequence (odd while float fields are being written)
 * - Float32 @ 4  output peak (linear, 0..1+)
 * - Float32 @ 8  output RMS (linear)
 * - Int32  @ 12  reserved
 * - Int32  @ 16  sample rate (written by the main thread once)
 * - bytes  @ 20..31 padding
 * - BigInt64 @ 32 total frames processed (Atomics.load on the reader side)
 */
export const TELEMETRY_SAB_BYTES = 64;
export const TELEMETRY_SEQLOCK_INDEX = 0;
export const TELEMETRY_PEAK_BYTE_OFFSET = 4;
export const TELEMETRY_RMS_BYTE_OFFSET = 8;
export const TELEMETRY_SAMPLE_RATE_BYTE_OFFSET = 16;
export const TELEMETRY_FRAMES_BYTE_OFFSET = 32;

export interface WorkletInitMessage {
  type: "init";
  sab: SharedArrayBuffer | null;
  reportIntervalBlocks: number;
}

export type WorkletInboundMessage = WorkletInitMessage | { type: "ping" };

export interface WorkletTelemetryPacket {
  type: "telemetry";
  frames: number;
  peak: number;
  rms: number;
  sampleRate: number;
}
