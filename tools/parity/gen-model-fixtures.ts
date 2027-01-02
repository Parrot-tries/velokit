// Generates drumModel and autoChartPost parity fixtures from live TS sources.
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  cloneStarterGroove,
  type ChartNote,
  type DrumPadId,
  type VeloKitChart,
} from "@velokit/chart-schema";
import {
  DRUM_MODEL_KEY_COUNT,
  DRUM_MODEL_KEY_OFFSET,
  collapseHiHatConflicts,
  estimateDownbeatOrigin,
  estimateDrumGrid,
  estimateTempoFromHits,
  gmDrumToPad,
  pickDrumModelHits,
  resampleAudio,
} from "@/engine/drumModel";
import {
  estimateGridPhase,
  hasModelAutoChart,
  markModelAutoChart,
  mergeOnsetsIntoChart,
  phaseQuantizeOnsets,
  withEstimatedTempo,
  withGridOriginFromNotes,
  type TypedOnsetLike,
} from "@/engine/autoChartPost";

const here = path.dirname(fileURLToPath(import.meta.url));
const outDir = path.resolve(here, "..", "fixtures");
mkdirSync(outDir, { recursive: true });

// ---- drum model mapping ----
const gmMap: Array<{ key: number; pad: DrumPadId | null }> = [];
for (let key = 20; key <= 95; key += 1) gmMap.push({ key, pad: gmDrumToPad(key) });

// ---- resampler ----
interface ResampleCase {
  name: string;
  input: number[];
  inRate: number;
  outRate: number;
  expected: number[] | null;
  length?: number;
  rms?: number;
  sampleAt?: Array<{ index: number; value: number }>;
}
const resampleCases: ResampleCase[] = [];
function shortInput(len: number, seed: number): number[] {
  const out: number[] = [];
  let state = seed;
  for (let i = 0; i < len; i += 1) {
    state = (state * 1103515245 + 12345) & 0x7fffffff;
    out.push(((state / 0x7fffffff) * 2 - 1) * 0.8);
  }
  return out;
}
for (const [name, len, inRate, outRate, seed] of [
  ["up-16-to-44", 37, 16000, 44100, 7],
  ["down-48-to-16", 53, 48000, 16000, 13],
  ["down-48-to-44", 71, 48000, 44100, 19],
  ["same-rate", 23, 44100, 44100, 23],
  ["weird-ratio", 41, 44100, 22050, 29],
  ["edge-one-sample", 1, 48000, 16000, 31],
] as const) {
  const input = shortInput(len, seed);
  const out = Array.from(resampleAudio(new Float32Array(input), inRate, outRate));
  resampleCases.push({ name, input, inRate, outRate, expected: out });
}
for (const [name, inRate, outRate] of [
  ["empty", 48000, 16000],
  ["in-zero", 0, 16000],
  ["out-zero", 48000, 0],
  ["both-neg", -48000, -16000],
] as const) {
  const out = resampleAudio(new Float32Array([0.1, 0.2, 0.3]), inRate, outRate);
  resampleCases.push({ name, input: [0.1, 0.2, 0.3], inRate, outRate, expected: Array.from(out) });
}
{
  const input = new Float32Array(48000);
  for (let i = 0; i < input.length; i += 1) input[i] = Math.sin((2 * Math.PI * 1000 * i) / 48000);
  const out = resampleAudio(input, 48000, 16000);
  let sum = 0;
  for (let i = 2000; i < 14000; i += 1) sum += out[i]! * out[i]!;
  resampleCases.push({
    name: "tone-1k-long",
    input: [],
    inRate: 48000,
    outRate: 16000,
    expected: null,
    length: out.length,
    rms: Math.sqrt(sum / 12000),
    sampleAt: [0, 1, 10, 100, 1000, 2000, 8000, 15999].map((index) => ({
      index,
      value: out[index]!,
    })),
  });
}

// ---- pickDrumModelHits ----
interface ActivationScenario {
  name: string;
  frames: number;
  sparse: Array<{ frame: number; key: number; prob: number; vel?: number }>;
  options: { threshold?: number; minGapSec?: number; peakRadiusFrames?: number };
  velsShorter?: boolean;
  framesArg?: number;
  expected: any[];
}
const activationScenarios: ActivationScenario[] = [];
function baseSparse(): ActivationScenario["sparse"] {
  return [
    { frame: 10, key: 36, prob: 0.9, vel: 0.8 },
    { frame: 20, key: 38, prob: 0.85, vel: 0.7 },
    { frame: 20, key: 40, prob: 0.7, vel: 0.6 },
    { frame: 40, key: 46, prob: 0.75, vel: 0.5 },
    { frame: 44, key: 42, prob: 0.8, vel: 0.6 },
    { frame: 50, key: 36, prob: 0.2, vel: 0.2 },
    { frame: 60, key: 69, prob: 0.95, vel: 0.9 },
  ];
}
activationScenarios.push({
  name: "basic",
  frames: 120,
  sparse: baseSparse(),
  options: { threshold: 0.5, minGapSec: 0.06 },
  expected: [],
});
activationScenarios.push({
  name: "suppression",
  frames: 100,
  sparse: [
    { frame: 20, key: 42, prob: 0.9, vel: 0.8 },
    { frame: 22, key: 42, prob: 0.6, vel: 0.5 },
    { frame: 26, key: 42, prob: 0.7, vel: 0.6 },
    { frame: 22, key: 36, prob: 0.7, vel: 0.6 },
  ],
  options: { threshold: 0.5, minGapSec: 0.06 },
  expected: [],
});
activationScenarios.push({
  name: "plateau",
  frames: 50,
  sparse: [
    { frame: 10, key: 38, prob: 0.7, vel: 0.7 },
    { frame: 11, key: 38, prob: 0.7, vel: 0.7 },
  ],
  options: { threshold: 0.5 },
  expected: [],
});
activationScenarios.push({
  name: "threshold-low",
  frames: 40,
  sparse: [{ frame: 8, key: 36, prob: 0.35, vel: 0.4 }],
  options: { threshold: 0.3 },
  expected: [],
});
activationScenarios.push({
  name: "threshold-high",
  frames: 40,
  sparse: [{ frame: 8, key: 36, prob: 0.35, vel: 0.4 }],
  options: { threshold: 0.5 },
  expected: [],
});
activationScenarios.push({
  name: "edges-and-ties",
  frames: 30,
  sparse: [
    { frame: 0, key: 35, prob: 0.8, vel: 0.2 },
    { frame: 29, key: 57, prob: 0.8, vel: 0.2 },
    { frame: 10, key: 38, prob: 0.8, vel: 0.2 },
    { frame: 15, key: 38, prob: 0.8, vel: 0.1 },
    { frame: 12, key: 40, prob: 0.8, vel: 0.9 },
    { frame: 20, key: 51, prob: 1, vel: 5 },
    { frame: 22, key: 53, prob: 0.9, vel: -3 },
    { frame: 25, key: 59, prob: 0.9, vel: Number.NaN },
    { frame: 26, key: 37, prob: 0.6, vel: 0.6 },
    { frame: 27, key: 39, prob: 0.6, vel: 0.6 },
    { frame: 25, key: 42, prob: 0.7, vel: 0.7 },
    { frame: 26, key: 42, prob: 0.7, vel: 0.7 },
  ],
  options: { threshold: 0.5, minGapSec: 0.01, peakRadiusFrames: 3 },
  expected: [],
});
activationScenarios.push({
  name: "radius-one-no-gap-option",
  frames: 60,
  sparse: [
    { frame: 5, key: 42, prob: 0.8, vel: 0.8 },
    { frame: 7, key: 42, prob: 0.9, vel: 0.9 },
    { frame: 9, key: 42, prob: 0.7, vel: 0.7 },
    { frame: 5, key: 46, prob: 0.6, vel: 0.6 },
  ],
  options: { peakRadiusFrames: 1, minGapSec: 0.01 },
  expected: [],
});
activationScenarios.push({
  name: "short-vels-fallback",
  frames: 20,
  sparse: [{ frame: 5, key: 36, prob: 0.8, vel: 0.9 }],
  options: {},
  velsShorter: true,
  expected: [],
});
activationScenarios.push({
  name: "zero-frames",
  frames: 0,
  sparse: [],
  options: {},
  expected: [],
});
function runActivation(scenario: ActivationScenario) {
  const total = scenario.frames * DRUM_MODEL_KEY_COUNT;
  const probs = new Float32Array(total);
  const vels = new Float32Array(scenario.velsShorter ? 1 : total);
  for (const item of scenario.sparse) {
    const index = item.frame * DRUM_MODEL_KEY_COUNT + (item.key - DRUM_MODEL_KEY_OFFSET);
    probs[index] = item.prob;
    if (!scenario.velsShorter && index < vels.length) vels[index] = item.vel ?? item.prob;
  }
  return pickDrumModelHits(
    probs,
    vels,
    scenario.framesArg ?? scenario.frames,
    scenario.options as any,
  );
}
for (const scenario of activationScenarios) scenario.expected = runActivation(scenario);

// ---- collapseHiHatConflicts ----
const hit = (timeSec: number, pad: string, strength: number, tag?: string) => ({
  timeSec,
  pad,
  strength,
  velocity: 0.8,
  ...(tag ? { tag } : {}),
});
const collapseScenarios = [
  {
    name: "basic",
    windowSec: undefined as number | undefined,
    hits: [
      hit(1.0, "hihat_closed", 0.7, "a"),
      hit(1.02, "hihat_open", 0.9, "b"),
      hit(1.5, "kick", 0.8, "c"),
    ],
  },
  {
    name: "closed-wins",
    windowSec: undefined,
    hits: [hit(1.0, "hihat_closed", 0.95, "a"), hit(1.02, "hihat_open", 0.8, "b")],
  },
  {
    name: "distinct",
    windowSec: undefined,
    hits: [
      hit(1.0, "hihat_closed", 0.8, "a"),
      hit(1.08, "hihat_open", 0.8, "b"),
      hit(1.0, "kick", 0.6, "c"),
    ],
  },
  {
    name: "equal-strength-and-edge",
    windowSec: 0.05,
    hits: [
      hit(0.0, "hihat_open", 0.5, "a"),
      hit(0.05, "hihat_closed", 0.5, "b"),
      hit(0.06, "hihat_open", 0.9, "c"),
      hit(0.2, "hihat_closed", 0.9, "d"),
      hit(0.19, "hihat_open", 0.1, "e"),
      hit(0.3, "hihat_closed", 0.1, "f"),
      hit(0.2, "hihat_open", 0.8, "g"),
    ],
  },
  {
    name: "no-closed",
    windowSec: 0.05,
    hits: [hit(0.0, "hihat_open", 0.5, "a"), hit(0.01, "kick", 0.5, "b")],
  },
  { name: "empty", windowSec: undefined, hits: [] },
].map((scenario) => ({
  ...scenario,
  expected: collapseHiHatConflicts(
    scenario.hits as any,
    scenario.windowSec === undefined ? 0.035 : scenario.windowSec,
  ),
}));

// ---- tempo / grid / downbeat ----
type GridHit = { timeSec: number; pad: DrumPadId; strength?: number; velocity?: number };
function groove(bpm: number, originSec: number, bars: number, startBar = 0, jitter = 0): GridHit[] {
  const beat = 60 / bpm;
  const hits: GridHit[] = [];
  let seed = 1;
  const jit = () => {
    if (!jitter) return 0;
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return ((seed / 0x7fffffff) * 2 - 1) * jitter;
  };
  for (let bar = startBar; bar < startBar + bars; bar += 1) {
    const barStart = originSec + bar * 4 * beat;
    hits.push({ timeSec: barStart + jit(), pad: "kick", strength: 0.95 });
    hits.push({ timeSec: barStart + jit(), pad: "crash_left", strength: 0.8 });
    hits.push({ timeSec: barStart + beat + jit(), pad: "snare", strength: 0.9 });
    hits.push({ timeSec: barStart + 2 * beat + jit(), pad: "kick", strength: 0.9 });
    hits.push({ timeSec: barStart + 3 * beat + jit(), pad: "snare", strength: 0.9 });
    for (let eighth = 0; eighth < 8; eighth += 1) {
      hits.push({
        timeSec: barStart + (eighth * beat) / 2 + jit(),
        pad: "hihat_closed",
        strength: 0.6,
      });
    }
  }
  return hits.sort((a, b) => a.timeSec - b.timeSec);
}

const tempoScenarios: any[] = [];
for (const [name, bpm, origin, bars, duration, startBar] of [
  ["92-eighths", 92, 0, 12, 24, 0],
  ["100-twelve-bars", 100, 0.3, 12, 30, 0],
  ["96-late-entry", 96, 0.3, 10, 45, 4],
  ["120-sparse", 120, 0.1, 6, 16, 0],
  ["140-short", 140, 0.02, 8, 12, 0],
  ["76-slow", 76, 0.4, 10, 36, 0],
  ["long-110", 110, 0.13, 40, 100, 0],
] as const) {
  const hits = groove(bpm, origin, bars, startBar);
  tempoScenarios.push({
    name,
    bpm,
    origin,
    hits,
    duration,
    tempo: estimateTempoFromHits(hits, duration),
    grid: estimateDrumGrid(hits, duration),
  });
}
tempoScenarios.push({
  name: "sparse-fail",
  hits: [{ timeSec: 1, pad: "kick", strength: 1 }],
  duration: 10,
  tempo: estimateTempoFromHits([{ timeSec: 1, strength: 1 }], 10),
  grid: estimateDrumGrid([{ timeSec: 1, pad: "kick", strength: 1 }], 10),
});
tempoScenarios.push({
  name: "empty-fail",
  hits: [],
  duration: 0,
  tempo: estimateTempoFromHits([], 0),
  grid: estimateDrumGrid([], 0),
});
tempoScenarios.push({
  name: "short-duration-fail",
  hits: groove(120, 0, 3),
  duration: 2,
  tempo: estimateTempoFromHits(groove(120, 0, 3), 2),
  grid: estimateDrumGrid(groove(120, 0, 3), 2),
});
// Zero/one/missing strength variants for tempo weighting.
{
  const hits = groove(104, 0.05, 8).map((h, i) => ({
    ...h,
    strength: i % 5 === 0 ? 0 : i % 7 === 0 ? 1 : i % 11 === 0 ? undefined : 0.5,
  }));
  tempoScenarios.push({
    name: "strength-edge",
    bpm: 104,
    origin: 0.05,
    hits,
    duration: 22,
    tempo: estimateTempoFromHits(hits as any, 22),
    grid: estimateDrumGrid(hits as any, 22),
  });
}
// Downbeat origin probes.
const downbeatScenarios: any[] = [];
{
  const bar = 2;
  const hits: GridHit[] = [];
  for (let index = 0; index < 8; index += 1) {
    const start = 0.5 + index * bar;
    hits.push({ timeSec: start, pad: "crash_left", strength: 0.9 });
    hits.push({ timeSec: start, pad: "kick", strength: 0.95 });
    hits.push({ timeSec: start + 0.5, pad: "snare", strength: 0.9 });
    hits.push({ timeSec: start + 1.0, pad: "kick", strength: 0.85 });
    hits.push({ timeSec: start + 1.5, pad: "snare", strength: 0.9 });
  }
  downbeatScenarios.push({
    name: "crash-kick",
    hits,
    bpm: 120,
    phaseSec: null,
    beatsPerBar: null,
    expected: estimateDownbeatOrigin(hits, 120),
  });
  for (const [bpm, origin, bars, startBar] of [
    [100, 0.3, 12, 0],
    [96, 0.3, 10, 4],
    [85, 0.77, 6, 0],
    [150, 0.11, 8, 0],
  ] as const) {
    const g = groove(bpm, origin, bars, startBar);
    downbeatScenarios.push({
      name: `groove-${bpm}-${startBar}`,
      hits: g,
      bpm,
      phaseSec: null,
      beatsPerBar: null,
      expected: estimateDownbeatOrigin(g, bpm),
    });
    downbeatScenarios.push({
      name: `phase-${bpm}`,
      hits: g,
      bpm,
      phaseSec: 0.123,
      beatsPerBar: 3,
      expected: estimateDownbeatOrigin(g, bpm, 0.123, 3),
    });
  }
  downbeatScenarios.push({
    name: "no-finite",
    hits: [{ timeSec: Number.NaN, pad: "kick", strength: 1 }],
    bpm: 120,
    phaseSec: 0.3,
    beatsPerBar: 4,
    expected: estimateDownbeatOrigin(
      [{ timeSec: Number.NaN, pad: "kick", strength: 1 }],
      120,
      0.3,
      4,
    ),
  });
  downbeatScenarios.push({
    name: "empty",
    hits: [],
    bpm: 120,
    phaseSec: 0.3,
    beatsPerBar: 4,
    expected: estimateDownbeatOrigin([], 120, 0.3, 4),
  });
}

writeFileSync(
  path.join(outDir, "drum_model.json"),
  JSON.stringify({
    gmMap,
    resampleCases,
    activationScenarios,
    collapseScenarios,
    tempoScenarios: tempoScenarios.map((s) => ({
      ...s,
      hits: s.hits.map((h: any) => ({
        ...h,
        timeSec: Number.isFinite(h.timeSec) ? h.timeSec : null,
        strength: h.strength === undefined ? null : Number.isFinite(h.strength) ? h.strength : null,
      })),
      tempo: s.tempo,
      grid: s.grid,
    })),
    downbeatScenarios: downbeatScenarios.map((s) => ({
      ...s,
      hits: s.hits.map((h: any) => ({
        ...h,
        timeSec: Number.isFinite(h.timeSec) ? h.timeSec : null,
        strength: h.strength === undefined ? null : Number.isFinite(h.strength) ? h.strength : null,
      })),
    })),
  }),
);

// ---- autoChartPost ----
function onset(
  timeSec: number,
  pad: DrumPadId,
  patch: Partial<TypedOnsetLike> = {},
): TypedOnsetLike {
  return { timeSec, pad, velocity: 0.8, strength: 0.5, ...patch };
}
function localChart(durationSec = 20): VeloKitChart {
  const chart = cloneStarterGroove();
  return {
    ...chart,
    id: "test-chart",
    audio: { mode: "local", durationSec, offsetMs: 0 },
    notes: [],
  };
}
const phaseCases: any[] = [];
const phaseInputs: Array<[string, TypedOnsetLike[], number]> = [
  ["on-grid", [0, 0.125, 0.25, 0.5, 1.0].map((t) => onset(t, "kick")), 0.125],
  ["offset", [0.02, 0.145, 0.27, 0.52, 1.02].map((t) => onset(t, "snare")), 0.125],
  ["empty", [], 0.125],
  ["zero-step", [onset(1, "kick")], 0],
  ["negative-times", [-0.08, -0.1, 0.3].map((t) => onset(t, "kick", { strength: 0.8 })), 0.25],
  [
    "weights",
    [0.01, 0.5, 0.9, 1.3].map((t, i) =>
      onset(t, "ride", { strength: i === 0 ? 5 : 0, velocity: i === 1 ? 0 : 0.4 }),
    ),
    1,
  ],
  ["near-cancel", [0.25, 0.75].map((t) => onset(t, "kick", { strength: 1 })), 1],
  ["cancel", [0.5].map((t) => onset(t, "kick", { strength: 1 })), 1],
  ["clamp", [0.001, 0.999].map((t) => onset(t, "snare", { strength: 0.001 })), 0.5],
];
for (const [name, onsets, step] of phaseInputs)
  phaseCases.push({ name, onsets, stepSec: step, expected: estimateGridPhase(onsets, step) });

const quantizeCases: any[] = [];
const qInputs: Array<{
  name: string;
  onsets: TypedOnsetLike[];
  bpm: number;
  steps: number;
  max?: number;
}> = [
  {
    name: "snap",
    onsets: [0.02, 0.145, 0.27, 0.52].map((t) => onset(t, "kick")),
    bpm: 120,
    steps: 4,
  },
  {
    name: "slots",
    onsets: [
      onset(0.12, "snare", { strength: 0.3 }),
      onset(0.13, "snare", { strength: 0.9 }),
      onset(0.13, "kick", { strength: 0.4 }),
    ],
    bpm: 120,
    steps: 4,
  },
  {
    name: "max-drop",
    onsets: [onset(0.0, "kick"), onset(0.5, "snare"), onset(9.5, "hihat_closed")],
    bpm: 120,
    steps: 4,
    max: 1.0,
  },
  { name: "bpm-zero", onsets: [onset(0.5, "kick"), onset(0.1, "snare")], bpm: 0, steps: 4 },
  { name: "steps-zero", onsets: [onset(0.5, "kick"), onset(0.1, "snare")], bpm: 120, steps: 0 },
  { name: "bpm-neg", onsets: [onset(0.5, "kick"), onset(0.1, "snare")], bpm: -120, steps: 4 },
  {
    name: "unsorted-ties",
    onsets: [
      onset(0.25, "snare"),
      onset(0.25, "kick"),
      onset(0.0, "ride"),
      onset(-0.01, "kick"),
      onset(Number.NaN, "kick"),
    ],
    bpm: 120,
    steps: 4,
    max: 5,
  },
  {
    name: "strength-zero-collision",
    onsets: [
      onset(0.01, "ride", { strength: 0.01 }),
      onset(0.02, "snare", { strength: 0.2 }),
      onset(0.02, "snare", { strength: -1 }),
      onset(0.02, "kick", { strength: 0 }),
      onset(0.4, "crash_left", { strength: 1 }),
    ],
    bpm: 120,
    steps: 4,
  },
  {
    name: "triplet",
    onsets: [onset(0.01, "kick"), onset(0.17, "snare"), onset(0.34, "kick"), onset(0.5, "ride")],
    bpm: 100,
    steps: 3,
    max: 1.2,
  },
  {
    name: "max-zero",
    onsets: [onset(0.0, "kick"), onset(0.001, "snare")],
    bpm: 120,
    steps: 4,
    max: 0,
  },
  {
    name: "max-nan",
    onsets: [onset(0.0, "kick"), onset(0.001, "snare")],
    bpm: 120,
    steps: 4,
    max: Number.NaN,
  },
];
for (const input of qInputs) {
  const expected =
    input.max === undefined
      ? phaseQuantizeOnsets(input.onsets, input.bpm, input.steps)
      : phaseQuantizeOnsets(input.onsets, input.bpm, input.steps, input.max);
  quantizeCases.push({
    ...input,
    max: input.max === undefined ? null : Number.isFinite(input.max) ? input.max : null,
    maxKind: input.max === undefined ? "undefined" : Number.isNaN(input.max) ? "nan" : "number",
    expected,
  });
}

const mergeCases: any[] = [];
const mergeInputs: Array<{
  name: string;
  duration: number;
  onsets: TypedOnsetLike[];
  mode: "replace" | "append";
  appendFirst?: TypedOnsetLike[];
}> = [
  {
    name: "replace",
    duration: 10,
    onsets: [onset(0.5, "kick", { velocity: 0.95 }), onset(1.0, "snare", { velocity: 0.6 })],
    mode: "replace",
  },
  {
    name: "append-skip",
    duration: 10,
    onsets: [onset(1.01, "kick"), onset(1.01, "snare")],
    mode: "append",
    appendFirst: [onset(1.0, "kick")],
  },
  {
    name: "clamp-ids",
    duration: 2,
    onsets: [onset(1.5, "kick"), onset(5.0, "snare"), onset(1.6, "kick")],
    mode: "replace",
  },
  { name: "nan", duration: 10, onsets: [onset(Number.NaN, "kick")], mode: "replace" },
  {
    name: "velocity-clamp",
    duration: 10,
    onsets: [
      onset(0.0, "kick", { velocity: 5 }),
      onset(0.1, "snare", { velocity: -2 }),
      onset(0.2, "ride", { velocity: 0.8999 }),
      onset(0.3, "crash_left", { velocity: 0.9001 }),
    ],
    mode: "replace",
  },
  {
    name: "duplicate-times",
    duration: 10,
    onsets: [onset(1.0, "kick"), onset(1.0, "kick"), onset(1.0, "snare"), onset(1.0, "kick")],
    mode: "replace",
  },
  {
    name: "negative-time",
    duration: 10,
    onsets: [onset(-1, "kick"), onset(-0.001, "kick"), onset(0, "snare")],
    mode: "replace",
  },
  { name: "append-empty", duration: 5, onsets: [], mode: "append" },
  { name: "replace-empty", duration: 5, onsets: [], mode: "replace" },
  {
    name: "existing-boundaries",
    duration: 3,
    onsets: [onset(2.9999, "kick"), onset(2.999, "snare"), onset(0, "ride")],
    mode: "append",
    appendFirst: [onset(0.5, "kick")],
  },
];
for (const input of mergeInputs) {
  let chart = localChart(input.duration);
  if (input.appendFirst) {
    chart = mergeOnsetsIntoChart(chart, input.appendFirst, "replace").chart!;
  }
  const expected = mergeOnsetsIntoChart(chart, input.onsets, input.mode);
  mergeCases.push({
    name: input.name,
    chart,
    onsets: input.onsets.map((o) => ({
      ...o,
      timeSec: Number.isFinite(o.timeSec) ? o.timeSec : null,
      _nan: !Number.isFinite(o.timeSec),
    })),
    mode: input.mode,
    expected,
  });
}

const tempoUpdateCases: any[] = [];
const tempoUpdateInputs: Array<{
  name: string;
  chart: VeloKitChart;
  estimatedBpm: number | null;
  origin: number | null;
  originNan?: boolean;
  estimatedNan?: boolean;
}> = [
  {
    name: "adopt-round",
    chart: { ...localChart(30), tempo: { bpm: 100, timeSignature: [4, 4], beats: [] } },
    estimatedBpm: 115.348,
    origin: null,
  },
  {
    name: "anchor",
    chart: { ...localChart(30), tempo: { bpm: 100, timeSignature: [4, 4], beats: [] } },
    estimatedBpm: 115.348,
    origin: 1.3924,
  },
  {
    name: "origin-only",
    chart: { ...localChart(30), tempo: { bpm: 120, timeSignature: [4, 4], beats: [] } },
    estimatedBpm: null,
    origin: 0.41,
  },
  { name: "unchanged", chart: localChart(30), estimatedBpm: null, origin: null },
  {
    name: "same-bpm",
    chart: { ...localChart(30), tempo: { bpm: 115.3, timeSignature: [4, 4], beats: [] } },
    estimatedBpm: 115.3,
    origin: null,
  },
  {
    name: "same-anchor",
    chart: {
      ...localChart(30),
      tempo: { bpm: 115.3, timeSignature: [4, 4], beats: [], originSec: 0.4 },
    },
    estimatedBpm: 115.3,
    origin: 0.4,
  },
  { name: "clamp-low", chart: localChart(30), estimatedBpm: 5, origin: null },
  { name: "clamp-high", chart: localChart(30), estimatedBpm: 900, origin: null },
  { name: "neg-origin", chart: localChart(30), estimatedBpm: 100, origin: -0.5 },
  {
    name: "nan-estimate",
    chart: localChart(30),
    estimatedBpm: 101,
    origin: null,
    estimatedNan: true,
  },
  {
    name: "nan-origin",
    chart: { ...localChart(30), tempo: { bpm: 92, timeSignature: [4, 4], beats: [] } },
    estimatedBpm: 92,
    origin: 1.2,
    originNan: true,
  },
  {
    name: "replace-origin",
    chart: {
      ...localChart(30),
      tempo: { bpm: 100, timeSignature: [4, 4], beats: [{ timeSec: 2, bpm: 110 }], originSec: 0.2 },
    },
    estimatedBpm: 100,
    origin: 0.4445,
  },
];
for (const input of tempoUpdateInputs) {
  const estimated = input.estimatedNan ? Number.NaN : input.estimatedBpm;
  const origin = input.originNan ? Number.NaN : input.origin;
  const expected = withEstimatedTempo(input.chart, estimated as any, origin as any);
  tempoUpdateCases.push({
    name: input.name,
    chart: input.chart,
    estimatedBpm: input.estimatedBpm === null || input.estimatedNan ? null : input.estimatedBpm,
    estimatedKind: input.estimatedNan ? "nan" : input.estimatedBpm === null ? "null" : "number",
    gridOriginSec: input.origin === null || input.originNan ? null : input.origin,
    originKind: input.originNan ? "nan" : input.origin === null ? "null" : "number",
    expected,
  });
}
const originCases: any[] = [];
{
  const makeNotes = (originOffset: number) =>
    Array.from({ length: 8 }, (_, bar) => {
      const start = originOffset + bar * 2.4;
      return [
        {
          id: `k-${bar}-0`,
          timeSec: start,
          pad: "kick" as const,
          hand: "ANY" as const,
          velocity: 0.9,
        },
        {
          id: `c-${bar}`,
          timeSec: start,
          pad: "crash_left" as const,
          hand: "ANY" as const,
          velocity: 0.8,
        },
        {
          id: `s-${bar}-1`,
          timeSec: start + 0.6,
          pad: "snare" as const,
          hand: "ANY" as const,
          velocity: 0.85,
        },
        {
          id: `s-${bar}-3`,
          timeSec: start + 1.8,
          pad: "snare" as const,
          hand: "ANY" as const,
          velocity: 0.85,
        },
      ];
    }).flat() as ChartNote[];
  for (const [name, offset] of [
    ["aligned", 0.5],
    ["aligned-2", 1.37],
    ["noisy", 0.03],
  ] as const) {
    const chart: VeloKitChart = {
      ...localChart(30),
      tempo: { bpm: 100, timeSignature: [4, 4], beats: [] },
      notes: makeNotes(offset),
    };
    originCases.push({ name, chart, expected: withGridOriginFromNotes(chart) });
  }
  const sparse: VeloKitChart = { ...localChart(30), notes: [] };
  originCases.push({ name: "sparse", chart: sparse, expected: withGridOriginFromNotes(sparse) });
  const anchored: VeloKitChart = {
    ...localChart(30),
    tempo: { ...localChart(30).tempo, originSec: 0.25 },
  };
  originCases.push({
    name: "anchored",
    chart: anchored,
    expected: withGridOriginFromNotes(anchored),
  });
  // 12-note chart with moderate spread.
  const mixed: VeloKitChart = {
    ...localChart(30),
    tempo: { bpm: 128, timeSignature: [4, 4], beats: [] },
    notes: [
      { id: "a", timeSec: 0.2, pad: "kick", hand: "ANY", velocity: 0.9 },
      { id: "b", timeSec: 0.2, pad: "crash_left", hand: "ANY", velocity: 0.8 },
      { id: "c", timeSec: 0.66875, pad: "snare", hand: "ANY", velocity: 0.85 },
      { id: "d", timeSec: 1.1375, pad: "kick", hand: "ANY", velocity: 0.9 },
      { id: "e", timeSec: 1.60625, pad: "snare", hand: "ANY", velocity: 0.85 },
      { id: "f", timeSec: 0.66875, pad: "hihat_closed", hand: "R", velocity: 0.5 },
      { id: "g", timeSec: 1.1375, pad: "hihat_closed", hand: "R", velocity: 0.5 },
      { id: "h", timeSec: 3.48125, pad: "ride", hand: "R", velocity: 0.5 },
      { id: "i", timeSec: 5.825, pad: "tom_high", hand: "L", velocity: 0.7 },
    ],
  };
  originCases.push({ name: "mixed", chart: mixed, expected: withGridOriginFromNotes(mixed) });
}

writeFileSync(
  path.join(outDir, "auto_chart_post.json"),
  JSON.stringify({ phaseCases, quantizeCases, mergeCases, tempoUpdateCases, originCases }),
);
console.log("Wrote model + autoChartPost fixtures");
