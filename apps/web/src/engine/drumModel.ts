import type { DrumPadId } from "@velokit/chart-schema";

/**
 * Pure helpers for the Dettato drum-kit ONNX model used by the auto-chart
 * worker. The model takes mono audio at 44.1 kHz and 16 kHz and emits 50 fps
 * sigmoid activations for 61 GM drum keys (27..87). These functions resample
 * audio, pick per-pad hits and estimate tempo without touching ONNX Runtime,
 * so they can be unit-tested in Node.
 */

export const DRUM_MODEL_FPS = 50;
export const DRUM_MODEL_KEY_OFFSET = 27;
export const DRUM_MODEL_KEY_COUNT = 61;
export const DRUM_MODEL_44K_RATE = 44_100;
export const DRUM_MODEL_16K_RATE = 16_000;
export const DRUM_MODEL_DEFAULT_THRESHOLD = 0.5;
export const DRUM_MODEL_PEAK_RADIUS_FRAMES = 3;

export interface DrumModelHit {
  timeSec: number;
  pad: DrumPadId;
  velocity: number;
  strength: number;
}

/**
 * Maps General MIDI drum keys (27..87) to VeloKit practice pads. Keys that do
 * not belong to the 10-pad kit (hand percussion, whistles, sound effects) are
 * ignored so the chart stays playable.
 */
export function gmDrumToPad(key: number): DrumPadId | null {
  switch (key) {
    case 35:
    case 36:
      return "kick";
    case 37:
    case 38:
    case 39:
    case 40:
      return "snare";
    case 42:
    case 44:
      return "hihat_closed";
    case 46:
      return "hihat_open";
    case 41:
    case 43:
      return "tom_floor";
    case 45:
    case 47:
      return "tom_mid";
    case 48:
    case 50:
      return "tom_high";
    case 49:
    case 57:
      return "crash_left";
    case 52:
    case 55:
      return "crash_right";
    case 51:
    case 53:
    case 59:
      return "ride";
    default:
      return null;
  }
}

const RESAMPLE_HALF_TAPS = 12;
const RESAMPLE_PHASES = 256;

function hann(offset: number, halfTaps: number): number {
  const x = (offset + halfTaps) / (2 * halfTaps);
  return 0.5 - 0.5 * Math.cos(2 * Math.PI * x);
}

/**
 * Band-limited windowed-sinc resampler with a precomputed polyphase table.
 * The cutoff follows the lower of the two Nyquist rates so downsampling does
 * not fold high frequencies into the model's input bands.
 */
export function resampleAudio(
  samples: Float32Array,
  inRate: number,
  outRate: number,
): Float32Array {
  if (!(inRate > 0) || !(outRate > 0) || samples.length === 0) return new Float32Array(0);
  if (inRate === outRate) return samples.slice();
  const outLength = Math.max(1, Math.round((samples.length * outRate) / inRate));
  const step = inRate / outRate;
  const cutoff = 0.94 * Math.min(1, outRate / inRate);
  const width = RESAMPLE_HALF_TAPS * 2;

  // Polyphase table: each row holds `width` kernel taps for one fractional phase.
  const table = new Float32Array((RESAMPLE_PHASES + 1) * width);
  for (let phase = 0; phase <= RESAMPLE_PHASES; phase += 1) {
    const frac = phase / RESAMPLE_PHASES;
    let sum = 0;
    for (let tap = 0; tap < width; tap += 1) {
      const offset = tap - RESAMPLE_HALF_TAPS + 1;
      const d = offset - frac;
      const x = Math.PI * d * cutoff;
      const sinc = Math.abs(x) < 1e-8 ? 1 : Math.sin(x) / x;
      const weight = cutoff * sinc * hann(offset - frac, RESAMPLE_HALF_TAPS);
      table[phase * width + tap] = weight;
      sum += weight;
    }
    if (sum !== 0) {
      for (let tap = 0; tap < width; tap += 1) {
        table[phase * width + tap] = table[phase * width + tap]! / sum;
      }
    }
  }

  const out = new Float32Array(outLength);
  const last = samples.length - 1;
  for (let n = 0; n < outLength; n += 1) {
    const pos = n * step;
    const base = Math.floor(pos);
    const frac = pos - base;
    const phase = Math.min(RESAMPLE_PHASES, Math.round(frac * RESAMPLE_PHASES));
    const row = phase * width;
    let acc = 0;
    const first = base - RESAMPLE_HALF_TAPS + 1;
    for (let tap = 0; tap < width; tap += 1) {
      const index = first + tap;
      if (index < 0 || index > last) continue;
      acc += samples[index]! * table[row + tap]!;
    }
    out[n] = acc;
  }
  return out;
}

export interface PickDrumHitsOptions {
  /** Activation threshold before per-pad non-maximum suppression. */
  threshold?: number;
  /** Minimum spacing between accepted hits on the same pad. */
  minGapSec?: number;
  /** Radius in frames for the per-key local-maximum test. */
  peakRadiusFrames?: number;
}

/**
 * Picks hits from the model's `kit` probability map and `kit_vel` map.
 *
 * `probs` and `vels` are row-major `[frames][61]` arrays for GM keys 27..87.
 * Each key is peak-picked independently, mapped onto a VeloKit pad, then
 * non-maximum suppressed per pad so double-triggered activations (for example
 * snare 38 and electric snare 40 on the same backbeat) collapse into one hit.
 */
export function pickDrumModelHits(
  probs: Float32Array,
  vels: Float32Array,
  frames: number,
  options: PickDrumHitsOptions = {},
): DrumModelHit[] {
  const threshold = options.threshold ?? DRUM_MODEL_DEFAULT_THRESHOLD;
  const minGapSec = Math.max(0.01, options.minGapSec ?? 0.06);
  const radius = Math.max(1, Math.round(options.peakRadiusFrames ?? DRUM_MODEL_PEAK_RADIUS_FRAMES));
  const minGapFrames = Math.max(1, Math.round(minGapSec * DRUM_MODEL_FPS));
  const keyCount = DRUM_MODEL_KEY_COUNT;
  if (frames <= 0 || probs.length < frames * keyCount) return [];

  const candidatesByPad = new Map<DrumPadId, Array<{ frame: number; prob: number; vel: number }>>();
  for (let keyIndex = 0; keyIndex < keyCount; keyIndex += 1) {
    const pad = gmDrumToPad(DRUM_MODEL_KEY_OFFSET + keyIndex);
    if (!pad) continue;
    for (let frame = 0; frame < frames; frame += 1) {
      const value = probs[frame * keyCount + keyIndex]!;
      if (!(value >= threshold)) continue;
      const lo = Math.max(0, frame - radius);
      const hi = Math.min(frames - 1, frame + radius);
      let isPeak = true;
      for (let other = lo; other <= hi; other += 1) {
        const neighbour = probs[other * keyCount + keyIndex]!;
        // Strictly greater on the left half keeps plateaus from double-triggering.
        if (other < frame ? neighbour >= value : neighbour > value) {
          isPeak = false;
          break;
        }
      }
      if (!isPeak) continue;
      const vel = vels.length >= probs.length ? vels[frame * keyCount + keyIndex]! : value;
      let list = candidatesByPad.get(pad);
      if (!list) {
        list = [];
        candidatesByPad.set(pad, list);
      }
      list.push({ frame, prob: value, vel: Number.isFinite(vel) ? Math.max(0, Math.min(1, vel)) : value });
    }
  }

  const hits: DrumModelHit[] = [];
  for (const [pad, candidates] of candidatesByPad) {
    candidates.sort((a, b) => b.prob - a.prob || a.frame - b.frame);
    const accepted: Array<{ frame: number; prob: number; vel: number }> = [];
    for (const candidate of candidates) {
      const crowded = accepted.some(
        (other) => Math.abs(other.frame - candidate.frame) < minGapFrames,
      );
      if (!crowded) accepted.push(candidate);
    }
    for (const item of accepted) {
      const velocity = Math.min(1, Math.max(0.05, 0.3 + 0.7 * item.vel));
      hits.push({
        timeSec: Math.round((item.frame / DRUM_MODEL_FPS) * 10_000) / 10_000,
        pad,
        velocity: Math.round(velocity * 1000) / 1000,
        strength: Math.round(Math.min(1, Math.max(0, item.prob)) * 10_000) / 10_000,
      });
    }
  }
  hits.sort((a, b) => a.timeSec - b.timeSec || a.pad.localeCompare(b.pad));
  return hits;
}

/**
 * A hi-hat pedal cannot be open and closed at the same instant. The model can
 * fire both keys a frame or two apart on the same stroke, which would chart two
 * simultaneous hat notes; keep only the stronger one inside the window.
 */
export function collapseHiHatConflicts<T extends { timeSec: number; pad: DrumPadId; strength: number }>(
  hits: readonly T[],
  windowSec = 0.035,
): T[] {
  const closed = hits.filter((hit) => hit.pad === "hihat_closed");
  const open = hits.filter((hit) => hit.pad === "hihat_open");
  if (closed.length === 0 || open.length === 0) return hits.slice();
  const dropped = new Set<T>();
  for (const a of closed) {
    for (const b of open) {
      if (Math.abs(a.timeSec - b.timeSec) > windowSec) continue;
      dropped.add(b.strength >= a.strength ? a : b);
    }
  }
  return dropped.size === 0 ? hits.slice() : hits.filter((hit) => !dropped.has(hit));
}

export interface DrumGridEstimate {
  /** Beat-grid tempo refined against the hits, two decimal places. */
  bpm: number;
  /** Chart-timeline time of the grid's first downbeat in [0, one bar). */
  originSec: number;
}

type GridHit = {
  timeSec: number;
  pad: DrumPadId;
  strength?: number;
  velocity?: number;
};

const GRID_BEAT_WEIGHTS: Record<string, number> = {
  kick: 1,
  snare: 1,
  crash_left: 1,
  crash_right: 1,
  tom_floor: 0.7,
  tom_mid: 0.7,
  tom_high: 0.7,
  ride: 0.45,
  hihat_closed: 0.35,
  hihat_open: 0.35,
};

const GRID_DOWNBEAT_WEIGHTS: Record<string, number> = {
  kick: 1,
  snare: 0.6,
  crash_left: 1.6,
  crash_right: 1.6,
  tom_floor: 0.5,
  tom_mid: 0.5,
  tom_high: 0.5,
  ride: 0.3,
  hihat_closed: 0.1,
  hihat_open: 0.1,
};

const GRID_BEATS_PER_BAR = 4;
const GRID_SEARCH_RADIUS_BPM = 1.5;
const GRID_DOWNBEAT_WINDOW_SEC = 48;
const GRID_DOWNBEAT_TOLERANCE_SEC = 0.05;

function gridHitStrength(hit: GridHit): number {
  const raw = hit.strength ?? hit.velocity ?? 0.6;
  return Number.isFinite(raw) ? Math.max(0, Math.min(1, raw)) : 0.6;
}

function gridHitWeight(hit: GridHit): number {
  const base = GRID_BEAT_WEIGHTS[hit.pad] ?? 0.5;
  return base * (0.5 + 0.5 * gridHitStrength(hit));
}

function downbeatHitWeight(hit: GridHit): number {
  const base = GRID_DOWNBEAT_WEIGHTS[hit.pad] ?? 0.3;
  return base * (0.5 + 0.5 * gridHitStrength(hit));
}

/**
 * Fits a beat lattice of period 60/bpm to the hits. The circular mean of the
 * weighted hit positions gives the beat phase; the comb score rewards hits on
 * beats and (at a quarter of the weight) on eighth-note off-beats, so a steady
 * groove pulls harder than one stray loud hit.
 */
function fitBeatLattice(
  hits: ReadonlyArray<GridHit>,
  bpm: number,
): { phaseSec: number; score: number } {
  const period = 60 / bpm;
  if (!(period > 0)) return { phaseSec: 0, score: 0 };
  let sumCos = 0;
  let sumSin = 0;
  let totalWeight = 0;
  for (const hit of hits) {
    if (!Number.isFinite(hit.timeSec)) continue;
    const weight = gridHitWeight(hit);
    const angle = (2 * Math.PI * hit.timeSec) / period;
    sumCos += Math.cos(angle) * weight;
    sumSin += Math.sin(angle) * weight;
    totalWeight += weight;
  }
  if (!(totalWeight > 0) || (sumCos === 0 && sumSin === 0)) return { phaseSec: 0, score: 0 };
  let angle = Math.atan2(sumSin, sumCos);
  if (angle < 0) angle += 2 * Math.PI;
  const phaseSec = (angle / (2 * Math.PI)) * period;
  let comb = 0;
  for (const hit of hits) {
    if (!Number.isFinite(hit.timeSec)) continue;
    const d = (hit.timeSec - phaseSec) / period;
    const onBeat = Math.cos(Math.PI * d) ** 4;
    const onEighth = Math.cos(Math.PI * (d - 0.5)) ** 4;
    comb += gridHitWeight(hit) * (onBeat + 0.25 * onEighth);
  }
  return { phaseSec, score: comb / totalWeight };
}

/**
 * Chooses which of the four beat positions in a bar is beat 1. Crashes and
 * kicks weigh most because they mark downbeats; the vote is taken over the
 * first 48 s of drumming so slow tempo drift later in a song cannot drown it.
 */
export function estimateDownbeatOrigin(
  hits: ReadonlyArray<GridHit>,
  bpm: number,
  phaseSec?: number,
  beatsPerBar = GRID_BEATS_PER_BAR,
): number {
  const period = 60 / Math.max(1, bpm);
  const barSec = period * Math.max(1, Math.round(beatsPerBar));
  const phase = phaseSec ?? fitBeatLattice(hits, bpm).phaseSec;
  if (!(barSec > 0) || hits.length === 0) return Math.max(0, phase);
  let firstTime = Infinity;
  for (const hit of hits) {
    if (Number.isFinite(hit.timeSec) && hit.timeSec < firstTime) firstTime = hit.timeSec;
  }
  if (!Number.isFinite(firstTime)) return Math.max(0, phase);
  const horizon = firstTime + GRID_DOWNBEAT_WINDOW_SEC;
  const kCount = Math.max(1, Math.round(beatsPerBar));
  let bestOrigin = 0;
  let bestEvidence = -1;
  for (let k = 0; k < kCount; k += 1) {
    const raw = phase + k * period;
    const candidate = ((raw % barSec) + barSec) % barSec;
    let evidence = 0;
    let m = Math.max(
      0,
      Math.ceil((firstTime - GRID_DOWNBEAT_TOLERANCE_SEC - candidate) / barSec),
    );
    while (candidate + m * barSec <= horizon + GRID_DOWNBEAT_TOLERANCE_SEC) {
      const downbeat = candidate + m * barSec;
      for (const hit of hits) {
        if (Math.abs(hit.timeSec - downbeat) <= GRID_DOWNBEAT_TOLERANCE_SEC) {
          evidence += downbeatHitWeight(hit);
        }
      }
      m += 1;
    }
    if (evidence > bestEvidence + 1e-9) {
      bestEvidence = evidence;
      bestOrigin = candidate;
    }
  }
  return bestOrigin;
}

/**
 * Refines the coarse hit-based tempo to hundredths of a BPM and finds the
 * first downbeat of the bar lattice. `originSec` lets a chart's beat grid,
 * bar lines, count-in and metronome line up with the recording instead of
 * assuming beat 1 sits at t = 0.
 */
export function estimateDrumGrid(
  hits: ReadonlyArray<GridHit>,
  durationSec: number,
): DrumGridEstimate | null {
  if (hits.length < 8 || !(durationSec > 2)) return null;
  const coarse = estimateTempoFromHits(hits, durationSec);
  if (coarse === null) return null;

  let center = coarse;
  let bestScore = -Infinity;
  let bestPhase = 0;
  for (const pass of [
    { radius: GRID_SEARCH_RADIUS_BPM, step: 0.02 },
    { radius: 0.03, step: 0.002 },
  ]) {
    let passCenter = center;
    let passScore = -Infinity;
    let passPhase = bestPhase;
    for (let offset = -pass.radius; offset <= pass.radius + 1e-9; offset += pass.step) {
      const candidate = center + offset;
      if (candidate < 68 || candidate > 186) continue;
      const { phaseSec, score } = fitBeatLattice(hits, candidate);
      if (score > passScore) {
        passScore = score;
        passCenter = candidate;
        passPhase = phaseSec;
      }
    }
    center = passCenter;
    bestScore = passScore;
    bestPhase = passPhase;
  }
  if (!(bestScore > -Infinity)) return null;
  const bpm = Math.round(Math.min(400, Math.max(20, center)) * 100) / 100;
  const refined = fitBeatLattice(hits, bpm);
  const originSec = estimateDownbeatOrigin(hits, bpm, refined.phaseSec);
  return {
    bpm,
    originSec: Math.round(originSec * 1000) / 1000,
  };
}

/**
 * Estimates a practice tempo from detected hits using a 10 ms onset-strength
 * pulse train and harmonic autocorrelation in the 70..185 BPM range. Returns
 * null when there are too few hits to say anything useful.
 */
export function estimateTempoFromHits(
  hits: ReadonlyArray<{ timeSec: number; strength?: number }>,
  durationSec: number,
): number | null {
  if (hits.length < 8 || !(durationSec > 2)) return null;
  const resolution = 100; // 10 ms frames
  const sections = Math.max(1, Math.min(4, Math.floor(durationSec / 24)));
  const sectionFrames = Math.max(1, Math.floor((durationSec * resolution) / sections));
  const maxLagFrames = Math.floor(resolution * (60 / 64) * 2) + 2; // up to 128 BPM × 2
  const scores = new Float64Array(186 - 68);

  for (let section = 0; section < sections; section += 1) {
    const startSec = (section * durationSec) / sections;
    const endSec = ((section + 1) * durationSec) / sections;
    const pulses = new Float32Array(sectionFrames + maxLagFrames + 2);
    for (const hit of hits) {
      if (hit.timeSec < startSec || hit.timeSec >= endSec) continue;
      const frame = Math.round((hit.timeSec - startSec) * resolution);
      const weight = 0.35 + 0.65 * Math.max(0, Math.min(1, hit.strength || 0.5));
      if (frame >= 0 && frame < sectionFrames) pulses[frame] = Math.max(pulses[frame]!, weight);
    }
    const maxLag = Math.min(maxLagFrames, sectionFrames - 1);
    const autocorr = new Float64Array(maxLag + 1);
    for (let lag = 1; lag <= maxLag; lag += 1) {
      let acc = 0;
      const limit = sectionFrames - lag;
      for (let i = 0; i < limit; i += 1) {
        const a = pulses[i]!;
        if (a !== 0) acc += a * pulses[i + lag]!;
      }
      autocorr[lag] = acc;
    }
    for (let bpm = 68; bpm <= 186; bpm += 1) {
      const lag = (resolution * 60) / bpm;
      const sample = (multiple: number): number => {
        const x = lag * multiple;
        if (x < 1 || x > maxLag) return 0;
        const lo = Math.floor(x);
        const frac = x - lo;
        if (lo + 1 > maxLag) return autocorr[lo] ?? 0;
        return autocorr[lo]! * (1 - frac) + autocorr[lo + 1]! * frac;
      };
      // Harmonic summation: true beat period, its half (double-time feel) and
      // its double (half-time feel) all vote, weighted toward the base period.
      const score = sample(1) + 0.5 * sample(2) + 0.35 * sample(0.5);
      // Mild prior around 110 BPM breaks octave ties without locking the grid.
      const prior = Math.exp(-0.5 * (Math.log2(bpm / 110) / 0.85) ** 2);
      scores[bpm - 68] = (scores[bpm - 68] ?? 0) + score * (0.75 + 0.5 * prior);
    }
  }

  let bestIndex = -1;
  let bestScore = 0;
  for (let i = 0; i < scores.length; i += 1) {
    if (scores[i]! > bestScore) {
      bestScore = scores[i]!;
      bestIndex = i;
    }
  }
  if (bestIndex < 0) return null;
  const bpm = 68 + bestIndex;
  // Refine with a parabolic fit across neighbouring integer BPM bins.
  if (bestIndex > 0 && bestIndex < scores.length - 1) {
    const left = scores[bestIndex - 1]!;
    const center = scores[bestIndex]!;
    const right = scores[bestIndex + 1]!;
    const denom = left - 2 * center + right;
    if (Math.abs(denom) > 1e-9) {
      const delta = Math.max(-0.5, Math.min(0.5, (0.5 * (left - right)) / denom));
      return Math.round((bpm + delta) * 10) / 10;
    }
  }
  return bpm;
}
