import type { DrumPadId } from "@velokit/chart-schema";
import { phaseQuantizeOnsets } from "@/engine/autoChartPost";

export interface AutoChartRequest {
  type: "analyze";
  requestId: string;
  samples: Float32Array;
  sampleRate: number;
  /** 0 asks the detector to estimate tempo from spectral-flux autocorrelation. */
  bpm: number;
  /** Grid steps per quarter note: 0 disables snapping, 4 = sixteenth, 3 = eighth triplet. */
  stepsPerBeat: number;
  sensitivity: number;
  minGapSec: number;
}

export interface AutoChartOnset {
  timeSec: number;
  pad: DrumPadId;
  velocity: number;
  strength: number;
}

export interface AutoChartResult {
  engine: "wasm" | "fallback";
  experimental: true;
  warning: string;
  onsets: AutoChartOnset[];
  estimatedBpm: number | null;
  analyzedSec: number;
  frameSize: number;
  hopSize: number;
  sampleRate: number;
}

export type AutoChartWorkerResponse =
  | { type: "progress"; requestId: string; progress: number; stage: string }
  | { type: "result"; requestId: string; result: AutoChartResult }
  | { type: "error"; requestId: string; error: string };

interface WorkerScope {
  postMessage(message: AutoChartWorkerResponse): void;
  onmessage: ((event: MessageEvent<AutoChartRequest>) => void) | null;
}

const workerScope = self as unknown as WorkerScope;
const EXPERIMENTAL_WARNING =
  "Experimental approximate transcription: onset timing is quantized to the FFT hop grid and pad guesses use five coarse spectral bands. Review and edit every hit before practice.";

// Mirrors the Rust onset detector's percussion gate constants.
const MIN_ATTACK_FLATNESS = 0.06;
const MIN_TAIL_FLATNESS = 0.06;
const MIN_TAIL_HIGH_TO_MID = 0.12;
const FLATNESS_EPSILON = 1e-6;

type BandPad = Extract<
  DrumPadId,
  "kick" | "snare" | "hihat_closed" | "tom_high" | "tom_mid" | "tom_floor"
>;

interface WasmEnvelope {
  ok?: boolean;
  data?: {
    experimental?: boolean;
    warning?: string;
    estimated_bpm?: number | null;
    analyzed_sec?: number;
    frame_size?: number;
    hop_size?: number;
    sample_rate?: number;
    onsets?: Array<{
      time_sec?: number;
      pad?: string;
      velocity?: number;
      strength?: number;
    }>;
  };
  error?: { code?: string; message?: string };
}

interface WasmModule {
  default: () => Promise<unknown>;
  detect_onsets_json: (
    samples: Float32Array,
    sampleRate: number,
    bpm: number,
    stepsPerBeat: number,
  ) => string;
}

let wasmModulePromise: Promise<WasmModule | null> | null = null;

async function loadWasmModule(): Promise<WasmModule | null> {
  if (wasmModulePromise) return wasmModulePromise;
  wasmModulePromise = (async () => {
    try {
      const moduleUrl = "/wasm/velokit_dsp.js";
      const loaded = (await import(/* webpackIgnore: true */ /* turbopackIgnore: true */ moduleUrl)) as Partial<WasmModule>;
      if (typeof loaded.default !== "function" || typeof loaded.detect_onsets_json !== "function") {
        return null;
      }
      await loaded.default();
      return loaded as WasmModule;
    } catch {
      return null;
    }
  })();
  return wasmModulePromise;
}

const VALID_PADS = new Set<string>([
  "kick",
  "snare",
  "hihat_closed",
  "hihat_open",
  "tom_high",
  "tom_mid",
  "tom_floor",
  "crash_left",
  "crash_right",
  "ride",
]);

function runWasmAnalysis(request: AutoChartRequest, wasm: WasmModule): AutoChartResult | null {
  try {
    const raw = wasm.detect_onsets_json(
      request.samples,
      request.sampleRate,
      request.bpm,
      request.stepsPerBeat,
    );
    const envelope = JSON.parse(raw) as WasmEnvelope;
    if (!envelope.ok || !envelope.data || !Array.isArray(envelope.data.onsets)) return null;
    const data = envelope.data;
    const rawOnsets = data.onsets ?? [];
    const onsets: AutoChartOnset[] = [];
    for (const onset of rawOnsets) {
      if (
        typeof onset.time_sec !== "number" ||
        !Number.isFinite(onset.time_sec) ||
        typeof onset.pad !== "string" ||
        !VALID_PADS.has(onset.pad)
      ) {
        continue;
      }
      onsets.push({
        timeSec: Math.max(0, onset.time_sec),
        pad: onset.pad as DrumPadId,
        velocity: typeof onset.velocity === "number" ? onset.velocity : 0.65,
        strength: typeof onset.strength === "number" ? onset.strength : 0.5,
      });
    }
    return {
      engine: "wasm",
      experimental: true,
      warning: typeof data.warning === "string" ? data.warning : EXPERIMENTAL_WARNING,
      onsets,
      estimatedBpm:
        typeof data.estimated_bpm === "number" && Number.isFinite(data.estimated_bpm)
          ? data.estimated_bpm
          : null,
      analyzedSec: typeof data.analyzed_sec === "number" ? data.analyzed_sec : 0,
      frameSize: typeof data.frame_size === "number" ? data.frame_size : 1024,
      hopSize: typeof data.hop_size === "number" ? data.hop_size : 256,
      sampleRate: typeof data.sample_rate === "number" ? data.sample_rate : request.sampleRate,
    };
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Pure TypeScript fallback (mirrors crates/velokit-dsp/src/onset.rs)
// ---------------------------------------------------------------------------

function fft(re: Float32Array, im: Float32Array): void {
  const n = re.length;
  if (n <= 1 || (n & (n - 1)) !== 0) return;
  let j = 0;
  for (let i = 1; i < n; i += 1) {
    let bit = n >> 1;
    while ((j & bit) !== 0) {
      j ^= bit;
      bit >>= 1;
      if (bit === 0) break;
    }
    j ^= bit;
    if (i < j) {
      const tempRe = re[i] ?? 0;
      re[i] = re[j] ?? 0;
      re[j] = tempRe;
      const tempIm = im[i] ?? 0;
      im[i] = im[j] ?? 0;
      im[j] = tempIm;
    }
  }
  for (let length = 2; length <= n; length <<= 1) {
    const angle = (-2 * Math.PI) / length;
    const wLengthRe = Math.cos(angle);
    const wLengthIm = Math.sin(angle);
    const half = length >> 1;
    for (let block = 0; block < n; block += length) {
      let wRe = 1;
      let wIm = 0;
      for (let k = 0; k < half; k += 1) {
        const even = block + k;
        const odd = even + half;
        const oddRe = (re[odd] ?? 0) * wRe - (im[odd] ?? 0) * wIm;
        const oddIm = (re[odd] ?? 0) * wIm + (im[odd] ?? 0) * wRe;
        const evenRe = re[even] ?? 0;
        const evenIm = im[even] ?? 0;
        re[even] = evenRe + oddRe;
        im[even] = evenIm + oddIm;
        re[odd] = evenRe - oddRe;
        im[odd] = evenIm - oddIm;
        const nextWRe = wRe * wLengthRe - wIm * wLengthIm;
        wIm = wRe * wLengthIm + wIm * wLengthRe;
        wRe = nextWRe;
      }
    }
  }
}

function bandForFrequency(frequency: number): number {
  if (frequency < 30) return 255;
  if (frequency < 160) return 0;
  if (frequency < 400) return 1;
  if (frequency < 2500) return 2;
  if (frequency < 6000) return 3;
  if (frequency < 16000) return 4;
  return 255;
}

function classifyBands(bands: readonly number[], scale: readonly number[]): BandPad {
  const low = (bands[0] ?? 0) / Math.max(1e-3, scale[0] ?? 1);
  const lowMid = (bands[1] ?? 0) / Math.max(1e-3, scale[1] ?? 1);
  const mid = (bands[2] ?? 0) / Math.max(1e-3, scale[2] ?? 1);
  const highMid = (bands[3] ?? 0) / Math.max(1e-3, scale[3] ?? 1);
  const high = (bands[4] ?? 0) / Math.max(1e-3, scale[4] ?? 1);
  const scores: Array<[BandPad, number]> = [
    ["kick", low * 1.35 + lowMid * 0.3 - highMid * 0.05 - high * 0.1],
    ["tom_floor", lowMid * 1.0 + low * 0.1 + mid * 0.1 - highMid * 0.25 - high * 0.3],
    ["tom_mid", lowMid * 0.35 + mid * 0.95 - highMid * 0.15 - high * 0.3],
    ["tom_high", mid * 0.9 + lowMid * 0.1 + highMid * 0.1 - low * 0.2 - high * 0.2],
    ["snare", lowMid * 0.45 + mid * 0.8 + highMid * 0.65 + high * 0.3],
    ["hihat_closed", high * 1.0 + highMid * 0.45 - lowMid * 0.1 - low * 0.05],
  ];
  let best: BandPad = "snare";
  let bestScore = -Infinity;
  for (const [pad, score] of scores) {
    if (score > bestScore) {
      best = pad;
      bestScore = score;
    }
  }
  return best;
}

function estimateBpm(flux: Float32Array, frameRate: number): number | null {
  if (flux.length < 32 || frameRate <= 0) return null;
  const minLag = Math.max(1, Math.floor((60 / 180) * frameRate));
  const maxLag = Math.min(flux.length >> 1, Math.ceil((60 / 60) * frameRate));
  if (maxLag <= minLag) return null;
  let bestBpm = 0;
  let bestScore = 0;
  for (let lag = minLag; lag <= maxLag; lag += 1) {
    let correlation = 0;
    let energyA = 0;
    let energyB = 0;
    for (let index = lag; index < flux.length; index += 1) {
      const a = flux[index] ?? 0;
      const b = flux[index - lag] ?? 0;
      correlation += a * b;
      energyA += a * a;
      energyB += b * b;
    }
    const normalizer = Math.sqrt(energyA * energyB);
    if (normalizer <= 1e-9) continue;
    const bpm = (60 * frameRate) / lag;
    const prior = Math.exp(-0.5 * ((bpm - 118) / 52) ** 2);
    const score = (correlation / normalizer) * prior;
    if (score > bestScore) {
      bestScore = score;
      bestBpm = bpm;
    }
  }
  return bestScore > 0 ? Math.round(bestBpm * 10) / 10 : null;
}

function medianOfWindow(flux: Float32Array, center: number, radius: number): number {
  const start = Math.max(0, center - radius);
  const end = Math.min(flux.length, center + radius + 1);
  const values: number[] = [];
  for (let index = start; index < end; index += 1) {
    const value = flux[index];
    if (value !== undefined) values.push(value);
  }
  values.sort((a, b) => a - b);
  return values[Math.floor(values.length / 2)] ?? 0;
}

function runFallbackAnalysis(
  request: AutoChartRequest,
  reportProgress: (progress: number, stage: string) => void,
): AutoChartResult {
  const samples = request.samples;
  const sampleRate = request.sampleRate;
  const frameSize = sampleRate >= 64_000 ? 2048 : 1024;
  const hopSize = frameSize >> 2;
  const analyzedSec = sampleRate > 0 ? samples.length / sampleRate : 0;
  const base: AutoChartResult = {
    engine: "fallback",
    experimental: true,
    warning: EXPERIMENTAL_WARNING,
    onsets: [],
    estimatedBpm: request.bpm > 0 ? request.bpm : null,
    analyzedSec,
    frameSize,
    hopSize,
    sampleRate,
  };
  if (sampleRate < 8_000 || samples.length < frameSize * 2) return base;

  const bins = (frameSize >> 1) + 1;
  const frameCount = Math.floor((samples.length + frameSize) / hopSize);
  const window = new Float32Array(frameSize);
  for (let index = 0; index < frameSize; index += 1) {
    window[index] = 0.5 - 0.5 * Math.cos((2 * Math.PI * index) / frameSize);
  }
  const bandForBin = new Uint8Array(bins);
  const bandBins = new Int32Array(5);
  for (let bin = 1; bin < bins; bin += 1) {
    const band = bandForFrequency((bin * sampleRate) / frameSize);
    bandForBin[bin] = band;
    if (band < 5) bandBins[band] = (bandBins[band] ?? 0) + 1;
  }

  const re = new Float32Array(frameSize);
  const im = new Float32Array(frameSize);
  const mags = new Float32Array(bins);
  const previousMags = new Float32Array(bins);
  const flux = new Float32Array(frameCount);
  const bandHistory = new Float32Array(frameCount * 5);
  const bandLevelHistory = new Float32Array(frameCount * 5);
  const flatHistory = new Float32Array(frameCount);

  reportProgress(0.05, "Running fallback FFT");
  for (let frame = 0; frame < frameCount; frame += 1) {
    const start = frame * hopSize;
    for (let index = 0; index < frameSize; index += 1) {
      const sample = samples[start + index] ?? 0;
      re[index] = sample * (window[index] ?? 0);
      im[index] = 0;
    }
    fft(re, im);
    for (let bin = 0; bin < bins; bin += 1) {
      const real = re[bin] ?? 0;
      const imaginary = im[bin] ?? 0;
      mags[bin] = Math.sqrt(real * real + imaginary * imaginary);
    }
    let totalFlux = 0;
    const bands = [0, 0, 0, 0, 0];
    const bandSquares = [0, 0, 0, 0, 0];
    let flatLogSum = 0;
    let flatMagSum = 0;
    let flatCount = 0;
    for (let bin = 1; bin < bins; bin += 1) {
      const magnitude = mags[bin] ?? 0;
      const band = bandForBin[bin] ?? 255;
      const current = Math.log1p(magnitude);
      const previous = Math.log1p(previousMags[bin] ?? 0);
      const difference = current - previous;
      if (difference > 0) {
        totalFlux += difference;
        if (band < 5) bands[band] = (bands[band] ?? 0) + difference;
      }
      if (band < 5) {
        bandSquares[band] = (bandSquares[band] ?? 0) + magnitude * magnitude;
        const tolerant = magnitude + FLATNESS_EPSILON;
        flatLogSum += Math.log(tolerant);
        flatMagSum += tolerant;
        flatCount += 1;
      }
    }
    flux[frame] = totalFlux;
    for (let band = 0; band < 5; band += 1) {
      const count = Math.max(1, bandBins[band] ?? 1);
      bandHistory[frame * 5 + band] = (bands[band] ?? 0) / count;
      bandLevelHistory[frame * 5 + band] = Math.sqrt((bandSquares[band] ?? 0) / count);
    }
    flatHistory[frame] =
      flatCount > 0 && flatMagSum > 0
        ? Math.exp(flatLogSum / flatCount) / (flatMagSum / flatCount)
        : 0;
    previousMags.set(mags);
    if (frame % 320 === 0) {
      reportProgress(0.05 + 0.78 * (frame / Math.max(1, frameCount)), "Computing spectral flux");
    }
  }

  let globalPeak = 0;
  for (let frame = 0; frame < frameCount; frame += 1) {
    const value = flux[frame] ?? 0;
    if (value > globalPeak) globalPeak = value;
  }
  if (globalPeak <= 1e-6) {
    reportProgress(1, "No onsets found");
    return base;
  }

  const frameRate = sampleRate / hopSize;
  const estimatedBpm =
    request.bpm > 0 ? request.bpm : estimateBpm(flux, frameRate);
  const sensitivity = Math.min(4, Math.max(0.25, request.sensitivity || 1));
  const radius = Math.max(2, Math.round(0.05 * frameRate));
  const minGapFrames = Math.max(1, Math.round(Math.max(0, request.minGapSec) * frameRate));
  const noiseFloor = (globalPeak * 0.035) / sensitivity;
  const peakFrames: Array<{ frame: number; value: number }> = [];

  reportProgress(0.86, "Picking onset peaks");
  for (let frame = 1; frame < frameCount - 1; frame += 1) {
    const value = flux[frame] ?? 0;
    if (value <= noiseFloor) continue;
    if (value < (flux[frame - 1] ?? 0) || value < (flux[frame + 1] ?? 0)) continue;
    const median = medianOfWindow(flux, frame, radius);
    const threshold = (median * 1.75) / sensitivity + noiseFloor;
    if (value <= threshold) continue;
    const last = peakFrames[peakFrames.length - 1];
    if (last && frame - last.frame < minGapFrames) {
      if (value > last.value) {
        last.frame = frame;
        last.value = value;
      }
      continue;
    }
    peakFrames.push({ frame, value });
  }
  if (peakFrames.length === 0) return { ...base, estimatedBpm: estimatedBpm ?? base.estimatedBpm };

  const bandLevel = (frame: number, band: number): number =>
    bandLevelHistory[frame * 5 + band] ?? 0;
  const bandEnergy = (frame: number, band: number): number => {
    const level = bandLevel(frame, band);
    return level * level * (bandBins[band] ?? 1);
  };

  // Percussion gate, identical in behaviour to crates/velokit-dsp/src/onset.rs:
  // a broadband, noise-like attack that stays noise-like 50 ms later and keeps more
  // high-band than mid-band energy 40 ms later. Tonal instruments fail those checks.
  // A click-less isolated kick passes through a low-band fast-decay branch instead.
  const flatnessScale = 1 / Math.sqrt(sensitivity);
  const minAttackFlatness = Math.min(0.4, Math.max(0.03, MIN_ATTACK_FLATNESS * flatnessScale));
  const minTailFlatness = Math.min(0.4, Math.max(0.03, MIN_TAIL_FLATNESS * flatnessScale));
  const tailFlatOffset = Math.max(1, Math.round(0.05 * frameRate));
  const tailRatioOffset = Math.max(1, Math.round(0.04 * frameRate));
  const decayOffset = Math.max(1, Math.round(0.10 * frameRate));
  const preOffset = Math.max(1, Math.round(0.03 * frameRate));
  const isPercussive = (frame: number): boolean => {
    const attackFlatness = flatHistory[frame] ?? 0;
    if (attackFlatness >= minAttackFlatness) {
      const flatStart = Math.min(frameCount - 1, frame + tailFlatOffset);
      let tailFlatness = 0;
      for (let index = flatStart; index < Math.min(frameCount, flatStart + 3); index += 1) {
        tailFlatness = Math.max(tailFlatness, flatHistory[index] ?? 0);
      }
      const ratioStart = Math.min(frameCount - 1, frame + tailRatioOffset);
      let highToMid = 0;
      for (let index = ratioStart; index < Math.min(frameCount, ratioStart + 3); index += 1) {
        const high = bandEnergy(index, 3) + bandEnergy(index, 4);
        const mid = bandEnergy(index, 2);
        highToMid = Math.max(highToMid, high / (mid + 1e-9));
      }
      if (tailFlatness >= minTailFlatness && highToMid >= MIN_TAIL_HIGH_TO_MID) {
        return true;
      }
    }
    const lowFlux = bandHistory[frame * 5] ?? 0;
    const otherFlux =
      (bandHistory[frame * 5 + 1] ?? 0) +
      (bandHistory[frame * 5 + 2] ?? 0) +
      (bandHistory[frame * 5 + 3] ?? 0) +
      (bandHistory[frame * 5 + 4] ?? 0);
    if (lowFlux < 0.15 / sensitivity || lowFlux < otherFlux * 0.8) return false;
    let peakLevel = 0;
    for (let index = frame; index < Math.min(frameCount, frame + 3); index += 1) {
      peakLevel = Math.max(peakLevel, bandLevel(index, 0));
    }
    const tailStart = Math.min(frameCount - 1, frame + decayOffset);
    let tailLevel = 0;
    for (let index = tailStart; index < Math.min(frameCount, tailStart + 3); index += 1) {
      tailLevel = Math.max(tailLevel, bandLevel(index, 0));
    }
    const preStart = Math.max(0, frame - preOffset);
    let preSum = 0;
    for (let index = preStart; index < frame; index += 1) {
      preSum += bandLevel(index, 0);
    }
    const preLevel = preSum / Math.max(1, frame - preStart);
    return peakLevel > 0 && peakLevel >= 1.8 * preLevel && tailLevel <= 0.45 * peakLevel;
  };
  const keptPeaks = peakFrames.filter((peak) => isPercussive(peak.frame));
  if (keptPeaks.length === 0) {
    return {
      ...base,
      estimatedBpm: request.bpm > 0 ? request.bpm : null,
    };
  }

  const bandScale = [1, 1, 1, 1, 1];
  for (let band = 0; band < 5; band += 1) {
    const values = keptPeaks
      .map((peak) => bandHistory[peak.frame * 5 + band] ?? 0)
      .sort((a, b) => a - b);
    const index = Math.min(
      values.length - 1,
      Math.max(0, Math.ceil(values.length * 0.9) - 1),
    );
    bandScale[band] = Math.max(1e-3, values[index] ?? 0);
  }

  const sortedFlux = keptPeaks.map((peak) => peak.value).sort((a, b) => a - b);
  const p95Index = Math.min(
    sortedFlux.length - 1,
    Math.max(0, Math.ceil(sortedFlux.length * 0.95) - 1),
  );
  const p95 = Math.max(1e-6, sortedFlux[p95Index] ?? globalPeak);

  let onsets: AutoChartOnset[] = keptPeaks.map((peak) => {
    const centerSample = peak.frame * hopSize + frameSize / 2;
    const timeSec = Math.min(analyzedSec, Math.max(0, centerSample / sampleRate));
    const bands: number[] = [];
    for (let band = 0; band < 5; band += 1) {
      bands.push(bandHistory[peak.frame * 5 + band] ?? 0);
    }
    const normalized = Math.min(1.25, peak.value / p95) / 1.25;
    const velocity = Math.min(1, Math.max(0, 0.38 + 0.62 * Math.sqrt(normalized)));
    return {
      timeSec,
      pad: classifyBands(bands, bandScale),
      velocity: Math.round(velocity * 1000) / 1000,
      strength: Math.round(Math.min(1, peak.value / globalPeak) * 10_000) / 10_000,
    };
  });

  if (estimatedBpm !== null && request.stepsPerBeat > 0) {
    // Phase-aligned snapping keeps the groove's real downbeat offset instead
    // of forcing every hit onto a grid that starts at t = 0.
    onsets = phaseQuantizeOnsets(onsets, estimatedBpm, request.stepsPerBeat, analyzedSec);
  }

  reportProgress(1, "Analysis complete");
  return {
    engine: "fallback",
    experimental: true,
    warning: EXPERIMENTAL_WARNING,
    onsets,
    estimatedBpm: estimatedBpm ?? null,
    analyzedSec,
    frameSize,
    hopSize,
    sampleRate,
  };
}

async function handleAnalyze(request: AutoChartRequest): Promise<void> {
  const post = (response: AutoChartWorkerResponse): void => workerScope.postMessage(response);
  try {
    const safeRequest: AutoChartRequest = {
      ...request,
      bpm: Number.isFinite(request.bpm) ? Math.max(0, Math.min(400, request.bpm)) : 0,
      stepsPerBeat: Number.isFinite(request.stepsPerBeat)
        ? Math.max(0, Math.min(64, Math.round(request.stepsPerBeat)))
        : 4,
      sensitivity: Number.isFinite(request.sensitivity)
        ? Math.max(0.25, Math.min(4, request.sensitivity))
        : 1,
      minGapSec: Number.isFinite(request.minGapSec)
        ? Math.max(0.01, Math.min(1, request.minGapSec))
        : 0.06,
    };

    post({ type: "progress", requestId: request.requestId, progress: 0.01, stage: "Checking WASM module" });
    const wasm = await loadWasmModule();
    if (wasm) {
      post({ type: "progress", requestId: request.requestId, progress: 0.35, stage: "Running WASM detector" });
      const wasmResult = runWasmAnalysis(safeRequest, wasm);
      if (wasmResult) {
        if (wasmResult.estimatedBpm !== null && safeRequest.stepsPerBeat > 0) {
          wasmResult.onsets = phaseQuantizeOnsets(
            wasmResult.onsets,
            wasmResult.estimatedBpm,
            safeRequest.stepsPerBeat,
            wasmResult.analyzedSec,
          );
        }
        post({ type: "result", requestId: request.requestId, result: wasmResult });
        return;
      }
    }
    const result = runFallbackAnalysis(safeRequest, (progress, stage) => {
      post({ type: "progress", requestId: request.requestId, progress: progress * 0.99, stage });
    });
    post({ type: "result", requestId: request.requestId, result });
  } catch (error) {
    post({
      type: "error",
      requestId: request.requestId,
      error: error instanceof Error ? error.message : "Auto-chart analysis failed",
    });
  }
}

workerScope.onmessage = (event: MessageEvent<AutoChartRequest>) => {
  const request = event.data;
  if (!request || request.type !== "analyze") return;
  if (!(request.samples instanceof Float32Array) || request.samples.length === 0) {
    workerScope.postMessage({
      type: "error",
      requestId: request.requestId,
      error: "No decoded audio samples were supplied to the auto-chart worker.",
    });
    return;
  }
  void handleAnalyze(request);
};
