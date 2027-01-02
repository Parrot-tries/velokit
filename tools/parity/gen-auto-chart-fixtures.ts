// Generates auto-chart worker parity fixtures from the live worker implementation.
// Run `node tools/parity/build-auto-chart-oracle.mjs` first to refresh the exported
// oracle bundle from apps/web/src/workers/autoChart.worker.ts.
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const outDir = path.resolve(here, "..", "fixtures");
mkdirSync(outDir, { recursive: true });

const inbox: any[] = [];
(globalThis as any).self = {
  postMessage: (message: any) => inbox.push(message),
  onmessage: null,
};

const oracle: any = await import("./dist/auto_chart_oracle.mjs");
const { pickDrumModelHits, DRUM_MODEL_DEFAULT_THRESHOLD } = await import("@/engine/drumModel");

function tagNumber(value: any): any {
  if (typeof value === "number") {
    if (Number.isNaN(value)) return { $num: "NaN" };
    if (value === Infinity) return { $num: "Infinity" };
    if (value === -Infinity) return { $num: "-Infinity" };
    if (Object.is(value, -0)) return { $num: "-0" };
  }
  return value;
}

// ---------------------------------------------------------------------------
// Deterministic synthetic percussion
// ---------------------------------------------------------------------------
type EventKind = "kick" | "snare" | "hat" | "openhat" | "tone";

function synth(
  sampleRate: number,
  durationSec: number,
  events: Array<{ t: number; kind: EventKind; amp?: number }>,
  seed = 0x5eed1234,
): Float32Array {
  const n = Math.floor(sampleRate * durationSec);
  const out = new Float32Array(n);
  let state = seed >>> 0;
  const noise = () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return (state / 0x100000000) * 2 - 1;
  };
  for (const ev of events) {
    const start = Math.floor(ev.t * sampleRate);
    const amp = ev.amp ?? 1;
    if (ev.kind === "kick") {
      const len = Math.floor(sampleRate * 0.22);
      let phase = 0;
      for (let i = 0; i < len && start + i < n; i += 1) {
        const t = i / sampleRate;
        phase += (2 * Math.PI * (48 + 95 * Math.exp(-t * 38))) / sampleRate;
        const body = Math.sin(phase) * Math.exp(-t * 16);
        const click = i < sampleRate * 0.006 ? noise() * Math.exp(-t * 700) : 0;
        out[start + i] = (out[start + i] ?? 0) + amp * (0.9 * body + 0.25 * click);
      }
    } else if (ev.kind === "snare") {
      const len = Math.floor(sampleRate * 0.16);
      for (let i = 0; i < len && start + i < n; i += 1) {
        const t = i / sampleRate;
        const nz = noise() * Math.exp(-t * 34);
        const body = Math.sin(2 * Math.PI * 185 * t) * Math.exp(-t * 40);
        out[start + i] = (out[start + i] ?? 0) + amp * (0.7 * nz + 0.35 * body);
      }
    } else if (ev.kind === "hat") {
      const len = Math.floor(sampleRate * 0.07);
      for (let i = 0; i < len && start + i < n; i += 1) {
        const t = i / sampleRate;
        const nz = noise() * Math.exp(-t * 90);
        out[start + i] = (out[start + i] ?? 0) + amp * 0.55 * nz;
      }
    } else if (ev.kind === "openhat") {
      const len = Math.floor(sampleRate * 0.2);
      for (let i = 0; i < len && start + i < n; i += 1) {
        const t = i / sampleRate;
        const nz = noise() * Math.exp(-t * 22);
        out[start + i] = (out[start + i] ?? 0) + amp * 0.42 * nz;
      }
    } else if (ev.kind === "tone") {
      const len = Math.min(n - start, Math.floor(sampleRate * 0.8));
      for (let i = 0; i < len; i += 1) {
        const t = i / sampleRate;
        const edge = Math.min(1, t / 0.02, (len / sampleRate - t) / 0.02);
        out[start + i] =
          (out[start + i] ?? 0) + amp * 0.3 * Math.sin(2 * Math.PI * 440 * t) * Math.max(0, edge);
      }
    }
  }
  return out;
}

function groove(bpm: number, beats: number): Array<{ t: number; kind: EventKind; amp?: number }> {
  const beat = 60 / bpm;
  const events: Array<{ t: number; kind: EventKind; amp?: number }> = [];
  for (let i = 0; i < beats * 4; i += 1) {
    const t = 0.08 + (i * beat) / 4;
    const slot = i % 8;
    if (slot === 0) events.push({ t, kind: "kick", amp: 0.95 });
    if (slot === 2) events.push({ t, kind: "hat", amp: 0.5 });
    if (slot === 4) events.push({ t, kind: "snare", amp: 0.85 });
    if (slot === 5) events.push({ t: t + 0.012, kind: "kick", amp: 0.6 });
    if (slot === 6) events.push({ t, kind: "openhat", amp: 0.45 });
    if (slot === 7) events.push({ t, kind: "hat", amp: 0.35 });
  }
  return events;
}

function roundTripSamples(samples: Float32Array): number[] {
  return Array.from(samples, (value) => Math.fround(value));
}

// ---------------------------------------------------------------------------
// Fallback detector
// ---------------------------------------------------------------------------
interface FallbackCase {
  name: string;
  request: {
    sampleRate: number;
    bpm: number;
    stepsPerBeat: number;
    sensitivity: number;
    minGapSec: number;
  };
  samples: number[];
  progress: Array<{ progress: number; stage: string }>;
  result: any;
}

function makeFallbackRequest(
  samples: Float32Array,
  sampleRate: number,
  bpm: number,
  stepsPerBeat: number,
  sensitivity: number,
  minGapSec: number,
) {
  return {
    type: "analyze" as const,
    requestId: "fallback",
    samples,
    sampleRate,
    bpm,
    stepsPerBeat,
    sensitivity,
    minGapSec,
  };
}

function runFallbackCase(
  name: string,
  sampleRate: number,
  durationSec: number,
  events: Array<{ t: number; kind: EventKind; amp?: number }>,
  bpm: number,
  stepsPerBeat: number,
  sensitivity: number,
  minGapSec: number,
  seed = 0x5eed1234,
): FallbackCase {
  const samples = synth(sampleRate, durationSec, events, seed);
  const request = makeFallbackRequest(
    samples,
    sampleRate,
    bpm,
    stepsPerBeat,
    sensitivity,
    minGapSec,
  );
  const progress: Array<{ progress: number; stage: string }> = [];
  const result = oracle.runFallbackAnalysis(request, (p: number, stage: string) => {
    progress.push({ progress: p, stage });
  });
  return {
    name,
    request: {
      sampleRate: tagNumber(sampleRate),
      bpm: tagNumber(bpm),
      stepsPerBeat: tagNumber(stepsPerBeat),
      sensitivity: tagNumber(sensitivity),
      minGapSec: tagNumber(minGapSec),
    },
    samples: roundTripSamples(samples),
    progress: progress.map((entry) => ({ ...entry, progress: tagNumber(entry.progress) })),
    result,
  };
}

const fallbackCases: FallbackCase[] = [];
fallbackCases.push(
  runFallbackCase("groove-16k-estimate", 16000, 2.4, groove(120, 4), 0, 4, 1, 0.06),
  runFallbackCase("groove-16k-fixed-tempo", 16000, 2.4, groove(120, 4), 120, 4, 1, 0.06),
  runFallbackCase("groove-16k-triplet-sensitive", 16000, 2.4, groove(96, 4), 96, 3, 2.5, 0.12),
  runFallbackCase("groove-16k-unsnapped-low-sens", 16000, 2.4, groove(140, 4), 0, 0, 0.3, 0.02),
  runFallbackCase(
    "groove-44k-estimate",
    44100,
    0.7,
    [
      { t: 0.05, kind: "kick" },
      { t: 0.09, kind: "hat", amp: 0.6 },
      { t: 0.22, kind: "snare" },
      { t: 0.36, kind: "openhat", amp: 0.7 },
      { t: 0.5, kind: "kick", amp: 0.8 },
    ],
    0,
    4,
    1.5,
    0.06,
    0x1234abcd,
  ),
  runFallbackCase(
    "groove-64k-wide-fft",
    64000,
    0.35,
    [
      { t: 0.03, kind: "kick" },
      { t: 0.12, kind: "snare" },
      { t: 0.24, kind: "hat", amp: 0.7 },
    ],
    132.5,
    4,
    4,
    0.05,
    0x7777aaaa,
  ),
  runFallbackCase(
    "groove-8k-kick-only",
    8000,
    1.6,
    [
      { t: 0.1, kind: "kick" },
      { t: 0.5, kind: "kick", amp: 0.8 },
      { t: 0.95, kind: "kick", amp: 0.9 },
    ],
    0,
    4,
    1,
    0.06,
    0xfeedbeef,
  ),
  runFallbackCase("tone-only-estimate", 16000, 1.2, [{ t: 0.1, kind: "tone" }], 0, 4, 1, 0.06),
  runFallbackCase("tone-only-fixed", 16000, 1.2, [{ t: 0.1, kind: "tone" }], 110, 4, 1, 0.06),
  runFallbackCase("silence", 16000, 0.5, [], 0, 4, 1, 0.06),
  runFallbackCase("too-short", 16000, 0.05, [{ t: 0.01, kind: "kick" }], 0, 4, 1, 0.06),
  runFallbackCase("low-sample-rate", 4000, 0.5, [{ t: 0.1, kind: "kick" }], 0, 4, 1, 0.06),
  runFallbackCase("max-sensitivity", 16000, 2.0, groove(150, 3), 150, 8, 4, 0.3, 0x0badf00d),
  runFallbackCase(
    "zero-sensitivity-fallback",
    16000,
    2.0,
    groove(150, 3),
    0,
    4,
    0,
    0.0,
    0x0badf00d,
  ),
  runFallbackCase("nan-min-gap", 16000, 2.0, groove(150, 3), 0, 4, 1, NaN, 0x0badf00d),
);
// A tiny non-representable sample values check (subnormals, negative zero, large amplitudes).
{
  const samples = new Float32Array(4096);
  for (let i = 0; i < samples.length; i += 1) {
    samples[i] = i % 2 === 0 ? 0 : (i % 97) / 100 - 0.5;
  }
  samples[0] = -0;
  samples[1] = 1e-40;
  const request = makeFallbackRequest(samples, 8000, 0, 4, 1, 0.06);
  const progress: Array<{ progress: number; stage: string }> = [];
  const result = oracle.runFallbackAnalysis(request, (p: number, stage: string) =>
    progress.push({ progress: p, stage }),
  );
  fallbackCases.push({
    name: "tiny-sample-values",
    request: { sampleRate: 8000, bpm: 0, stepsPerBeat: 4, sensitivity: 1, minGapSec: 0.06 },
    samples: Array.from(samples),
    progress: progress.map((entry) => ({ ...entry, progress: tagNumber(entry.progress) })),
    result,
  });
}

writeFileSync(
  path.join(outDir, "auto_chart_fallback.json"),
  JSON.stringify({ cases: fallbackCases }),
);

// ---------------------------------------------------------------------------
// Model window planning, suppression and finalization
// ---------------------------------------------------------------------------
const windowCases = [
  0,
  0.049,
  0.05,
  0.051,
  0.06,
  0.5,
  2.999,
  3,
  7.999,
  8,
  8.001,
  12.345,
  20,
  25.999,
  26,
  26.001,
  27.9,
  28,
  28.001,
  29.999,
  30,
  30.001,
  35.5,
  52,
  54,
  54.001,
  56,
  60,
  61.999,
  62,
  62.001,
  70.5,
  83.333,
  84,
  84.001,
  100,
  120.25,
  500,
  NaN,
  Infinity,
  -Infinity,
  -1,
].map((durationSec) => ({
  durationSec: tagNumber(durationSec),
  windows: oracle.buildModelWindows(durationSec),
}));

function hit(timeSec: number, pad: string, velocity: number, strength: number) {
  return { timeSec, pad, velocity, strength };
}

const suppressCases = [
  {
    name: "mixed",
    minGapSec: 0.06,
    hits: [
      hit(1.0, "kick", 0.8, 0.7),
      hit(1.02, "kick", 0.7, 0.9),
      hit(1.03, "kick", 0.6, 0.85),
      hit(1.02, "snare", 0.7, 0.5),
      hit(1.0, "snare", 0.75, 0.6),
      hit(1.0, "tom_mid", 0.5, 0.2),
      hit(1.0, "crash_left", 0.5, 0.2),
      hit(1.0, "tom_floor", 0.5, 0.2),
      hit(1.0, "tom_high", 0.5, 0.2),
      hit(0.995, "hihat_closed", 0.4, 0.3),
      hit(1.005, "hihat_open", 0.4, 0.31),
      hit(1.0, "ride", 0.4, 0.32),
      hit(1.0, "crash_right", 0.4, 0.33),
    ],
  },
  {
    name: "gap-clamp",
    minGapSec: 0,
    hits: [
      hit(0.0, "kick", 0.6, 0.2),
      hit(0.009, "kick", 0.7, 0.9),
      hit(0.01, "kick", 0.8, 0.8),
      hit(0.019, "kick", 0.9, 0.85),
      hit(0.02, "kick", 0.95, 0.7),
    ],
  },
  {
    name: "negative-gap",
    minGapSec: -2,
    hits: [hit(0.5, "hihat_closed", 0.1, 0.1), hit(0.5, "hihat_closed", 0.1, 0.1)],
  },
  {
    name: "nan-gap",
    minGapSec: NaN,
    hits: [hit(1.0, "kick", 0.8, 0.7), hit(1.0, "kick", 0.8, 0.8), hit(1.0, "snare", 0.8, 0.6)],
  },
  {
    name: "empty",
    minGapSec: 0.06,
    hits: [],
  },
  {
    name: "same-time-tie-order",
    minGapSec: 0.02,
    hits: [
      hit(2.0, "ride", 0.1, 0.5),
      hit(2.0, "crash_right", 0.1, 0.5),
      hit(2.0, "tom_floor", 0.1, 0.5),
      hit(2.0, "hihat_closed", 0.1, 0.5),
      hit(2.0, "hihat_open", 0.1, 0.5),
      hit(2.0, "kick", 0.1, 0.5),
      hit(2.0, "crash_left", 0.1, 0.5),
      hit(2.0, "snare", 0.1, 0.5),
      hit(2.0, "tom_high", 0.1, 0.5),
      hit(2.0, "tom_mid", 0.1, 0.5),
    ],
  },
].map((scenario) => ({
  ...scenario,
  minGapSec: tagNumber(scenario.minGapSec),
  result: oracle.suppressAcrossWindows(scenario.hits, scenario.minGapSec),
}));

const gridOriginInputs: any[] = [];
function pushWithGridOrigin(name: string, input: any) {
  gridOriginInputs.push({ name, input, result: oracle.withGridOrigin(input) });
}
const sampleOnsets = [
  { timeSec: 0.12, pad: "kick", velocity: 0.8, strength: 0.9 },
  { timeSec: 0.62, pad: "snare", velocity: 0.7, strength: 0.8 },
  { timeSec: 1.13, pad: "kick", velocity: 0.75, strength: 0.85 },
  { timeSec: 1.61, pad: "hihat_closed", velocity: 0.6, strength: 0.5 },
  { timeSec: 2.11, pad: "snare", velocity: 0.7, strength: 0.8 },
];
function sampleResult(overrides: Record<string, unknown> = {}) {
  return {
    engine: "wasm",
    experimental: true,
    warning: "w",
    onsets: sampleOnsets,
    estimatedBpm: 120,
    gridOriginSec: null,
    analyzedSec: 3,
    frameSize: 1024,
    hopSize: 256,
    sampleRate: 16000,
    ...overrides,
  };
}
pushWithGridOrigin("wasm-no-bpm", sampleResult({ estimatedBpm: null }));
pushWithGridOrigin("wasm-with-origin", sampleResult({ gridOriginSec: 0.123 }));
pushWithGridOrigin("wasm-empty-onsets", sampleResult({ onsets: [] }));
pushWithGridOrigin("wasm-odd-bpm", sampleResult({ estimatedBpm: 93.7 }));
pushWithGridOrigin("wasm-zero-bpm", sampleResult({ estimatedBpm: 0 }));
pushWithGridOrigin("fallback-bpm", sampleResult({ engine: "fallback", estimatedBpm: 151.3 }));
pushWithGridOrigin("model-bpm", sampleResult({ engine: "model", estimatedBpm: 128 }));

// Model analysis: fake ORT session serving deterministic sparse activations.
function plantPattern(callIndex: number, frames: number, mode: "mixed" | "regular") {
  const entries: Array<{ keyIndex: number; frame: number; prob: number; vel: number }> = [];
  const push = (keyIndex: number, frame: number, prob: number, vel: number) => {
    const clamped = Math.max(0, Math.min(frames - 1, Math.round(frame)));
    entries.push({ keyIndex, frame: clamped, prob, vel });
  };
  if (mode === "regular") {
    const beats = Math.min(48, Math.floor((frames - 30) / 25));
    for (let beat = 0; beat < beats; beat += 1) {
      const frame = 20 + beat * 25;
      if (beat % 8 === 0) push(22, frame, 0.76, 0.7); // crash_left on the bar
      if (beat % 2 === 0)
        push(9, frame, 0.72 + 0.01 * (beat % 4), 0.7); // kick
      else push(11, frame, 0.7 + 0.01 * (beat % 3), 0.65); // snare
      if (beat % 4 === 2) push(15, frame + 12, 0.56, 0.5); // off-beat hi-hat
    }
    return entries;
  }
  const jitter = callIndex % 3;
  push(9, frames * 0.1 + jitter, 0.84 - 0.01 * jitter, 0.75); // kick (key 36)
  push(8, frames * 0.1 + 1 + jitter, 0.8, 0.6); // kick (key 35), suppressed by key 36
  push(11, frames * 0.33, 0.77, 0.65); // snare (key 38)
  push(13, frames * 0.33 + 2, 0.71, 0.55); // snare (key 40), suppressed
  push(15, frames * 0.33 + 1, 0.69, 0.7); // hihat_closed (key 42)
  push(15, frames * 0.62, 0.64, 0.6); // hihat_closed again
  push(19, frames * 0.33 + 2, 0.66, 0.7); // hihat_open (key 46), collapsed
  push(14, frames * 0.5, 0.58, 0.5); // tom_floor (key 41)
  push(24, frames * 0.8, 0.9, 0.8); // ride (key 51)
  push(22, 0, 0.72, 0.6); // crash_left (key 49) at window start
  push(22, frames - 1, 0.73, 0.65); // crash_left at window end
  push(25, frames - 2, 0.68, 0.55); // crash_right (key 52)
  return entries;
}

function buildSparseArrays(entries: ReturnType<typeof plantPattern>, frames: number) {
  const probs = new Float32Array(frames * 61);
  const vels = new Float32Array(frames * 61);
  for (const entry of entries) {
    if (entry.frame < 0 || entry.frame >= frames) continue;
    probs[entry.frame * 61 + entry.keyIndex] = entry.prob;
    vels[entry.frame * 61 + entry.keyIndex] = entry.vel;
  }
  return { probs, vels };
}

function runModelCase(
  name: string,
  sampleRate: number,
  durationSec: number,
  bpm: number,
  stepsPerBeat: number,
  sensitivity: number,
  minGapSec: number,
  mode: "mixed" | "regular" = "mixed",
) {
  const samples = new Float32Array(Math.floor(sampleRate * durationSec));
  const request = {
    type: "analyze" as const,
    requestId: "model",
    samples,
    sampleRate,
    bpm,
    stepsPerBeat,
    sensitivity,
    minGapSec,
  };
  const calls: Array<{
    frames: number;
    seg16Len: number;
    seg44Len: number;
    router: number;
    entries: ReturnType<typeof plantPattern>;
    probs: Float32Array;
    vels: Float32Array;
    localHits: any[];
  }> = [];
  let callIndex = 0;
  const fakeModel = {
    ort: {
      Tensor: class {
        data: any;
        dims: readonly number[];
        constructor(_type: string, data: any, dims: readonly number[]) {
          this.data = data;
          this.dims = dims;
        }
        dispose() {}
      },
    },
    session: {
      async run(feeds: any) {
        const frames = Number(feeds.frames.data[0]);
        const seg16Len = feeds.audio16.data.length as number;
        const seg44Len = feeds.audio44.data.length as number;
        const index = callIndex;
        callIndex += 1;
        const router = index % 3 === 1 ? 0.85 : 0.2;
        const entries = plantPattern(index, frames, mode);
        const { probs, vels } = buildSparseArrays(entries, frames);
        const threshold = Math.min(
          0.95,
          Math.max(0.15, DRUM_MODEL_DEFAULT_THRESHOLD / sensitivity),
        );
        const localHits = pickDrumModelHits(probs, vels, frames, {
          threshold,
          minGapSec,
        });
        calls.push({ frames, seg16Len, seg44Len, router, entries, probs, vels, localHits });
        const zeros = new Float32Array(frames * 61);
        const Tensor = fakeModel.ort.Tensor;
        const kit =
          router >= 0.5
            ? new Tensor("float32", zeros, [1, frames, 61])
            : new Tensor("float32", probs, [1, frames, 61]);
        const kitVel =
          router >= 0.5
            ? new Tensor("float32", zeros, [1, frames, 61])
            : new Tensor("float32", vels, [1, frames, 61]);
        const drum =
          router >= 0.5
            ? new Tensor("float32", probs, [1, frames, 61])
            : new Tensor("float32", zeros, [1, frames, 61]);
        const vel =
          router >= 0.5
            ? new Tensor("float32", vels, [1, frames, 61])
            : new Tensor("float32", zeros, [1, frames, 61]);
        return {
          router: new Tensor("float32", new Float32Array([router]), []),
          kit,
          kit_vel: kitVel,
          drum,
          vel,
        };
      },
    },
  };
  const progress: Array<{ progress: number; stage: string }> = [];
  const promise = oracle.runModelAnalysis(request, fakeModel, (p: number, stage: string) =>
    progress.push({ progress: p, stage }),
  );
  return promise.then((result: any) => {
    const windows = oracle.buildModelWindows(samples.length / sampleRate);
    const windowRuns: any[] = [];
    let call = 0;
    const collected: any[] = [];
    for (let index = 0; index < windows.length; index += 1) {
      const window = windows[index]!;
      const startSource = Math.max(0, Math.floor(window.winStart * sampleRate));
      const endSource = Math.min(samples.length, Math.ceil(window.winEnd * sampleRate));
      if (endSource - startSource < Math.max(16, Math.floor(sampleRate * 0.05))) continue;
      const segStartSec = startSource / sampleRate;
      const record = calls[call];
      call += 1;
      if (!record) continue;
      const keptHits: any[] = [];
      for (const local of record.localHits) {
        const timeSec = segStartSec + local.timeSec;
        const inFinalTail = window.winEnd >= durationSec - 1e-6;
        if (timeSec < window.keepStart - 1e-6) continue;
        if (inFinalTail ? timeSec > window.keepEnd + 1e-6 : timeSec >= window.keepEnd - 1e-6)
          continue;
        keptHits.push({
          ...local,
          timeSec: Math.round(Math.min(durationSec, Math.max(0, timeSec)) * 10_000) / 10_000,
        });
      }
      collected.push(...keptHits);
      windowRuns.push({
        winStart: window.winStart,
        winEnd: window.winEnd,
        keepStart: window.keepStart,
        keepEnd: window.keepEnd,
        segStartSec,
        seg16Len: record.seg16Len,
        seg44Len: record.seg44Len,
        frames: record.frames,
        router: record.router,
        planted: record.entries,
        localHits: record.localHits,
        keptHits,
      });
    }
    return {
      name,
      request: { sampleRate, durationSec, bpm, stepsPerBeat, sensitivity, minGapSec },
      windows,
      windowRuns,
      collected,
      progress,
      result,
    };
  });
}

const modelCases = await Promise.all([
  runModelCase("short-16k-fixed-bpm", 16000, 3.0, 120, 4, 1, 0.06),
  runModelCase("short-16k-estimate", 16000, 3.0, 0, 4, 1, 0.06),
  runModelCase("short-16k-unsnapped", 16000, 3.0, 97.5, 0, 2, 0.12),
  runModelCase("short-44k-high-sens", 44100, 3.0, 0, 3, 4, 0.01),
  runModelCase("short-8k-low-sens", 8000, 3.0, 128, 8, 0.2, 0.3),
  runModelCase("boundary-28s", 16000, 28.0, 0, 4, 1.5, 0.06),
  runModelCase("two-windows-30s", 16000, 30.0, 0, 4, 1, 0.06),
  runModelCase("sliver-29s", 16000, 29.0, 0, 0, 1, 0.06),
  runModelCase("three-windows-61s", 16000, 61.0, 0, 4, 2.5, 0.2),
  runModelCase("too-short-0.05", 16000, 0.05, 0, 4, 1, 0.06),
  runModelCase("tiny-0.2", 16000, 0.2, 130, 4, 1, 0.06),
  runModelCase("regular-10s-estimate", 16000, 10.0, 0, 4, 1, 0.06, "regular"),
  runModelCase("regular-10s-fixed", 16000, 10.0, 105, 4, 1, 0.06, "regular"),
  runModelCase("regular-10s-estimate-unsnapped", 16000, 10.0, 0, 0, 1, 0.06, "regular"),
  runModelCase("regular-10s-low-sens", 16000, 10.0, 0, 3, 0.6, 0.2, "regular"),
]);

writeFileSync(
  path.join(outDir, "auto_chart_model.json"),
  JSON.stringify({
    windows: windowCases,
    suppress: suppressCases,
    withGridOrigin: gridOriginInputs,
    model: modelCases,
  }),
);

// ---------------------------------------------------------------------------
// WASM adapter normalization
// ---------------------------------------------------------------------------
const wasmCases: Array<{ name: string; raw: string; sampleRate: number; result: any }> = [];
function addWasm(name: string, envelope: any, sampleRate = 44100) {
  const raw = typeof envelope === "string" ? envelope : JSON.stringify(envelope);
  const fakeWasm = { detect_onsets_json: () => raw };
  const request = makeFallbackRequest(new Float32Array(4), sampleRate, 120, 4, 1, 0.06);
  const result = oracle.runWasmAnalysis(request, fakeWasm);
  wasmCases.push({ name, raw, sampleRate, result });
}
addWasm("valid-full", {
  ok: true,
  data: {
    experimental: true,
    warning: "custom warning",
    estimated_bpm: 123.45,
    analyzed_sec: 12.5,
    frame_size: 2048,
    hop_size: 512,
    sample_rate: 48000,
    onsets: [
      { time_sec: 0.5, pad: "kick", velocity: 0.8, strength: 0.9 },
      { time_sec: -0.25, pad: "snare", velocity: 0.4, strength: 0.3 },
      { time_sec: 1.23456789, pad: "tom_floor" },
      { time_sec: 2, pad: "crash_right", velocity: 0.5, strength: 0.6 },
    ],
  },
});
addWasm("defaults", { ok: true, data: { onsets: [] } });
addWasm("defaults-onsets", {
  ok: true,
  data: { onsets: [{ time_sec: 0.1, pad: "ride", velocity: 0.2, strength: 0.3 }] },
});
addWasm("missing-warning", {
  ok: true,
  data: { warning: 42, estimated_bpm: 90, analyzed_sec: 1, onsets: [] },
});
addWasm("invalid-pad-filtered", {
  ok: true,
  data: {
    onsets: [
      { time_sec: 0.1, pad: "tom_low", velocity: 1, strength: 1 },
      { time_sec: 0.2, pad: "KICK", velocity: 1, strength: 1 },
      { time_sec: 0.3, pad: "kick", velocity: 1, strength: 1 },
      { time_sec: "0.4", pad: "snare" },
      { pad: "snare" },
      { time_sec: 0.5, pad: null },
    ],
  },
});
addWasm("non-numeric-fields", {
  ok: true,
  data: {
    estimated_bpm: "120",
    analyzed_sec: "5",
    frame_size: null,
    hop_size: "256",
    sample_rate: 22050,
    onsets: [{ time_sec: 0.1, pad: "kick", velocity: "loud", strength: null }],
  },
});
addWasm("nonfinite-estimated-bpm", {
  ok: true,
  data: { estimated_bpm: null, onsets: [] },
});
addWasm("ok-false", { ok: false, data: { onsets: [{ time_sec: 0.1, pad: "kick" }] } });
addWasm("ok-missing", { data: { onsets: [{ time_sec: 0.1, pad: "kick" }] } });
addWasm("onsets-not-array", { ok: true, data: { onsets: { 0: { time_sec: 0.1, pad: "kick" } } } });
addWasm("onsets-missing", { ok: true, data: {} });
addWasm("data-missing", { ok: true });
addWasm("null-onset", { ok: true, data: { onsets: [null] } });
addWasm("number-onset", { ok: true, data: { onsets: [5, { time_sec: 0.1, pad: "kick" }] } });
addWasm("malformed-json", "{not json");
addWasm("empty-string", "");
addWasm("array-json", "[]");
addWasm("null-json", "null");
addWasm("ok-truthy-string", { ok: "yes", data: { onsets: [] } });
addWasm("ok-zero", { ok: 0, data: { onsets: [] } });
addWasm("unicode-pad", { ok: true, data: { onsets: [{ time_sec: 0.1, pad: "kick\u0000" }] } });

writeFileSync(path.join(outDir, "auto_chart_wasm.json"), JSON.stringify({ cases: wasmCases }));

// ---------------------------------------------------------------------------
// handleAnalyze sanitization + fallback pipeline (no browser runtime available)
// ---------------------------------------------------------------------------
const analyzeCases: any[] = [];
async function addAnalyzeCase(
  name: string,
  bpm: number,
  stepsPerBeat: number,
  sensitivity: number,
  minGapSec: number,
  samples: Float32Array,
  sampleRate: number,
  requestId = `req-${name}`,
) {
  const request = {
    type: "analyze" as const,
    requestId,
    samples,
    sampleRate,
    bpm,
    stepsPerBeat,
    sensitivity,
    minGapSec,
  };
  inbox.length = 0;
  await oracle.handleAnalyze(request);
  const messages = inbox.filter((message) => message.requestId === requestId);
  const resultMessage = messages.find(
    (message) => message.type === "result" || message.type === "error",
  );
  analyzeCases.push({
    name,
    requestId,
    request: {
      sampleRate: tagNumber(sampleRate),
      bpm: tagNumber(bpm),
      stepsPerBeat: tagNumber(stepsPerBeat),
      sensitivity: tagNumber(sensitivity),
      minGapSec: tagNumber(minGapSec),
    },
    safeRequest: {
      bpm: Number.isFinite(bpm) ? Math.max(0, Math.min(400, bpm)) : 0,
      stepsPerBeat: Number.isFinite(stepsPerBeat)
        ? Math.max(0, Math.min(64, Math.round(stepsPerBeat)))
        : 4,
      sensitivity: Number.isFinite(sensitivity) ? Math.max(0.25, Math.min(4, sensitivity)) : 1,
      minGapSec: Number.isFinite(minGapSec) ? Math.max(0.01, Math.min(1, minGapSec)) : 0.06,
    },
    sampleCount: samples.length,
    sampleRate,
    samples: roundTripSamples(samples),
    messages: messages.map((message) =>
      message.type === "result"
        ? { type: "result", requestId: message.requestId, result: message.result }
        : message.type === "error"
          ? { type: "error", requestId: message.requestId, error: message.error }
          : {
              type: "progress",
              requestId: message.requestId,
              progress: tagNumber(message.progress),
              stage: message.stage,
            },
    ),
    result: resultMessage?.type === "result" ? resultMessage.result : null,
  });
}

const analyzeAudio = synth(16000, 1.6, groove(120, 3), 0x2222bbbb);
const analyzeAudioSamples = new Float32Array(analyzeAudio);
await addAnalyzeCase("out-of-range-high", 999, 200, 9, 5, analyzeAudioSamples, 16000);
await addAnalyzeCase("out-of-range-low", -5, -3, -2, -1, analyzeAudioSamples, 16000);
await addAnalyzeCase("nan-fields", NaN, NaN, NaN, NaN, analyzeAudioSamples, 16000);
await addAnalyzeCase(
  "infinite-fields",
  Infinity,
  -Infinity,
  Infinity,
  -Infinity,
  analyzeAudioSamples,
  16000,
);
await addAnalyzeCase("fractional-steps", 120.4, 3.6, 1.234, 0.061, analyzeAudioSamples, 16000);
await addAnalyzeCase("negative-zero", -0, -0, 0, 0, analyzeAudioSamples, 16000);
await addAnalyzeCase(
  "short-audio",
  0,
  4,
  1,
  0.06,
  new Float32Array(synth(16000, 0.1, [{ t: 0.02, kind: "kick" }])),
  16000,
);

writeFileSync(
  path.join(outDir, "auto_chart_analyze.json"),
  JSON.stringify({ cases: analyzeCases }),
);

// eslint-disable-next-line no-console
console.log(
  `auto-chart fixtures: fallback=${fallbackCases.length} windows=${windowCases.length} suppress=${suppressCases.length} model=${modelCases.length} wasm=${wasmCases.length} analyze=${analyzeCases.length}`,
);
