import type { DrumPadId } from "@velokit/chart-schema";

type Pad = DrumPadId;
export type SampleLayer = "soft" | "hard";

/** One decoded hit plus the gain that brings its recorded peak up to the kit target. */
export interface DrumSample {
  buffer: AudioBuffer;
  /** peakTarget / recordedPeak, measured across both channels at decode time. */
  scale: number;
  layer: SampleLayer;
}

export interface DrumPadSamples {
  soft: DrumSample[];
  hard: DrumSample[];
}

/** Decoded acoustic kit: per pad, velocity layers with round-robin alternates. */
export interface DrumSampleBank {
  pads: Partial<Record<Pad, DrumPadSamples>>;
}

export interface KitSampleSlot {
  file: string;
  layer: SampleLayer;
  /** Peak amplitude this sample is normalised to before velocity gain is applied. */
  peakTarget: number;
}

export const ACOUSTIC_KIT_BASE_URL = "/drums/acoustic/";

export const ACOUSTIC_KIT_CREDIT =
  "Acoustic kit by Re: TUNES (fingerdrum.io), edited from DRSKit by DrumGizmo & Jes Eiler (CC BY 4.0), Virtuosity Drums by Versilian Studios & Karoryfer Samples (CC0) and VCSL by Versilian Studios (CC0).";

/** Recorded 16-bit 48 kHz stereo hits, converted to 192 kbps MP3. */
export const ACOUSTIC_KIT_MANIFEST: Record<Pad, readonly KitSampleSlot[]> = {
  kick: [
    { file: "kick_soft_1.mp3", layer: "soft", peakTarget: 0.62 },
    { file: "kick_soft_2.mp3", layer: "soft", peakTarget: 0.62 },
    { file: "kick_hard_1.mp3", layer: "hard", peakTarget: 0.95 },
    { file: "kick_hard_2.mp3", layer: "hard", peakTarget: 0.95 },
  ],
  snare: [
    { file: "snare_soft_1.mp3", layer: "soft", peakTarget: 0.58 },
    { file: "snare_hard_1.mp3", layer: "hard", peakTarget: 0.95 },
    { file: "snare_hard_2.mp3", layer: "hard", peakTarget: 0.95 },
  ],
  hihat_closed: [
    { file: "hihat_soft_1.mp3", layer: "soft", peakTarget: 0.58 },
    { file: "hihat_soft_2.mp3", layer: "soft", peakTarget: 0.58 },
    { file: "hihat_hard_1.mp3", layer: "hard", peakTarget: 0.92 },
    { file: "hihat_hard_2.mp3", layer: "hard", peakTarget: 0.92 },
  ],
  hihat_open: [
    { file: "hihat_open_1.mp3", layer: "hard", peakTarget: 0.92 },
    { file: "hihat_open_2.mp3", layer: "hard", peakTarget: 0.92 },
  ],
  tom_high: [{ file: "tom_high_1.mp3", layer: "hard", peakTarget: 0.95 }],
  tom_mid: [
    { file: "tom_mid_1.mp3", layer: "hard", peakTarget: 0.95 },
    { file: "tom_mid_2.mp3", layer: "hard", peakTarget: 0.95 },
  ],
  tom_floor: [{ file: "floor_tom_1.mp3", layer: "hard", peakTarget: 0.95 }],
  crash_left: [{ file: "crash_1.mp3", layer: "hard", peakTarget: 0.9 }],
  crash_right: [{ file: "crash_2.mp3", layer: "hard", peakTarget: 0.9 }],
  ride: [
    { file: "ride_1.mp3", layer: "hard", peakTarget: 0.86 },
    { file: "ride_2.mp3", layer: "hard", peakTarget: 0.86 },
  ],
};

const bankCache = new WeakMap<BaseAudioContext, Promise<DrumSampleBank>>();

function peakOf(buffer: AudioBuffer): number {
  let peak = 0;
  const channels = Math.max(1, buffer.numberOfChannels);
  for (let channel = 0; channel < channels; channel += 1) {
    const data = buffer.getChannelData(channel);
    for (let index = 0; index < data.length; index += 1) {
      const magnitude = Math.abs(data[index] ?? 0);
      if (magnitude > peak) peak = magnitude;
    }
  }
  return peak;
}

async function fetchSample(ctx: BaseAudioContext, slot: KitSampleSlot): Promise<DrumSample> {
  const response = await fetch(`${ACOUSTIC_KIT_BASE_URL}${slot.file}`);
  if (!response.ok) throw new Error(`HTTP ${response.status} for ${slot.file}`);
  const bytes = await response.arrayBuffer();
  const buffer = await ctx.decodeAudioData(bytes);
  const peak = peakOf(buffer);
  const scale = peak > 1e-4 ? Math.min(6, slot.peakTarget / peak) : 0;
  return { buffer, scale, layer: slot.layer };
}

async function decodeKit(ctx: BaseAudioContext): Promise<DrumSampleBank> {
  const pads: Partial<Record<Pad, DrumPadSamples>> = {};
  const entries = Object.entries(ACOUSTIC_KIT_MANIFEST) as Array<[Pad, readonly KitSampleSlot[]]>;
  const decoded = await Promise.all(
    entries.map(async ([pad, slots]) => {
      const samples = await Promise.all(slots.map((slot) => fetchSample(ctx, slot)));
      return [pad, samples] as const;
    }),
  );
  for (const [pad, samples] of decoded) {
    const soft = samples.filter((sample) => sample.layer === "soft");
    const hard = samples.filter((sample) => sample.layer === "hard");
    pads[pad] = { soft, hard };
  }
  return { pads };
}

/**
 * Loads and decodes the bundled acoustic kit once per AudioContext. The returned promise is
 * shared so the Play screen can warm the kit in the background and playback can await the
 * same work before the first hit is scheduled.
 */
export function loadDrumSampleBank(ctx: BaseAudioContext): Promise<DrumSampleBank> {
  const cached = bankCache.get(ctx);
  if (cached) return cached;
  const pending = decodeKit(ctx);
  bankCache.set(ctx, pending);
  return pending;
}
