// Generates HitDetector, song map, coach and helper parity fixtures from TS sources.
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_KIT_MAPPING,
  DEFAULT_MIDI_MAPPING,
  STARTER_GROOVES,
  parseChart,
  type ChartNote,
  type DrumPadId,
  type Hand,
  type VeloKitChart,
} from "@velokit/chart-schema";
import {
  HitDetector,
  createEmptySummary,
  effectivePressTime,
  gradeForDelta,
  timingDeltaMs,
  type DetectorEvent,
  type DetectorOffsets,
} from "@/engine/HitDetector";
import { buildSongParts, buildStrumGroups, findStrumGroup, formatPartTime } from "@/lib/songParts";
import {
  buildCoachView,
  describeGroup,
  findActiveBlockIndex,
  findPartAt,
  formatPartChip,
} from "@/lib/coach";

const here = path.dirname(fileURLToPath(import.meta.url));
const outDir = path.resolve(here, "..", "fixtures");
mkdirSync(outDir, { recursive: true });

function makeChart(
  notes: Array<{ timeSec: number; pad: DrumPadId; hand?: Hand; velocity?: number }>,
  durationSec = 10,
  tempo: any = { bpm: 120, timeSignature: [4, 4], beats: [] },
): VeloKitChart {
  return parseChart({
    schemaVersion: 1,
    id: "detector-test",
    title: "Detector Test",
    artist: "VeloKit Tests",
    license: "CC0-1.0",
    difficulty: "beginner",
    audio: { mode: "synth", durationSec, offsetMs: 0 },
    tempo,
    kitMapping: { ...DEFAULT_KIT_MAPPING },
    midiMapping: { ...DEFAULT_MIDI_MAPPING },
    notes: notes.map((seed, index) => ({
      id: `n${index + 1}`,
      timeSec: seed.timeSec,
      pad: seed.pad,
      hand: seed.hand ?? "ANY",
      velocity: seed.velocity ?? 0.9,
    })),
  });
}

type Op =
  | { op: "press"; pad: DrumPadId; pressCtx: number; songTime: number; velocity?: number }
  | { op: "advance"; songTime: number }
  | { op: "resetAt"; songTime: number }
  | { op: "reset" }
  | { op: "resetRange"; start: number; end: number }
  | { op: "setOffsets"; offsets: Partial<DetectorOffsets> };

interface DetectorScenario {
  name: string;
  chart: VeloKitChart;
  offsets?: Partial<DetectorOffsets>;
  ops: Op[];
}

const n = (
  timeSec: number,
  pad: DrumPadId,
  velocity?: number,
): { timeSec: number; pad: DrumPadId; velocity?: number } => ({ timeSec, pad, velocity });

const detectorScenarios: DetectorScenario[] = [
  {
    name: "offset-perfect",
    chart: makeChart([n(1.0, "kick")]),
    offsets: { audioOffsetMs: 20, inputOffsetMs: 10 },
    ops: [
      { op: "press", pad: "kick", pressCtx: 1.04, songTime: 1.03, velocity: 0.8 },
      { op: "advance", songTime: 2 },
    ],
  },
  {
    name: "great-good-stray",
    chart: makeChart([n(1.0, "snare"), n(2.0, "snare")]),
    ops: [
      { op: "press", pad: "snare", pressCtx: 1.06, songTime: 1.06 },
      { op: "press", pad: "snare", pressCtx: 1.5, songTime: 1.5 },
      { op: "press", pad: "snare", pressCtx: 2.1, songTime: 2.1 },
      { op: "advance", songTime: 2.3 },
    ],
  },
  {
    name: "closest-pending",
    chart: makeChart([n(1.0, "kick"), n(1.2, "kick"), n(1.2, "snare"), n(1.25, "kick")]),
    ops: [
      { op: "press", pad: "kick", pressCtx: 1.17, songTime: 1.17 },
      { op: "press", pad: "kick", pressCtx: 1.05, songTime: 1.23 },
      { op: "advance", songTime: 1.31 },
      { op: "advance", songTime: 1.33 },
      { op: "advance", songTime: 1.37 },
      { op: "press", pad: "kick", pressCtx: 1.5, songTime: 1.5 },
    ],
  },
  {
    name: "wrong-pad-and-windows",
    chart: makeChart([n(0.5, "kick"), n(1.0, "snare"), n(1.5, "hihat_closed"), n(2.5, "ride")]),
    ops: [
      { op: "press", pad: "snare", pressCtx: 0.5, songTime: 0.5 },
      { op: "press", pad: "kick", pressCtx: 0.38, songTime: 0.38 },
      { op: "press", pad: "kick", pressCtx: 0.61, songTime: 0.61 },
      { op: "press", pad: "snare", pressCtx: 0.9, songTime: 0.9 },
      { op: "advance", songTime: 1.12 },
      { op: "advance", songTime: 1.1201 },
      { op: "advance", songTime: 1.75 },
      { op: "press", pad: "ride", pressCtx: 2.62, songTime: 2.62 },
      { op: "advance", songTime: 3.0 },
    ],
  },
  {
    name: "bias-accuracy",
    chart: makeChart([
      n(0.5, "kick"),
      n(1.0, "snare"),
      n(1.5, "snare"),
      n(2.5, "hihat_closed"),
      n(3.25, "tom_mid"),
      n(4.0, "crash_left"),
    ]),
    ops: [
      { op: "press", pad: "kick", pressCtx: 0.48, songTime: 0.48 },
      { op: "press", pad: "snare", pressCtx: 1.06, songTime: 1.06 },
      { op: "press", pad: "snare", pressCtx: 1.61, songTime: 1.61 },
      { op: "advance", songTime: 3.0 },
      { op: "press", pad: "tom_mid", pressCtx: 3.18, songTime: 3.18 },
      { op: "press", pad: "crash_left", pressCtx: 4.2, songTime: 4.2 },
    ],
  },
  {
    name: "loop-and-seek",
    chart: makeChart([n(0.5, "kick"), n(1.0, "snare"), n(1.5, "hihat_closed"), n(2.5, "ride")]),
    ops: [
      { op: "press", pad: "kick", pressCtx: 0.5, songTime: 0.5 },
      { op: "advance", songTime: 1.13 },
      { op: "resetRange", start: 0.4, end: 1.6 },
      { op: "press", pad: "kick", pressCtx: 0.5, songTime: 0.5 },
      { op: "press", pad: "snare", pressCtx: 1.0, songTime: 1.0 },
      { op: "press", pad: "hihat_closed", pressCtx: 1.5, songTime: 1.5 },
      { op: "resetRange", start: 2.6, end: 2.4 },
      { op: "resetAt", songTime: 1.0 },
      { op: "advance", songTime: 1.0 },
      { op: "advance", songTime: 1.121 },
      { op: "resetAt", songTime: 0.95 },
      { op: "setOffsets", offsets: { inputOffsetMs: 25 } },
      { op: "press", pad: "snare", pressCtx: 1.045, songTime: 1.045 },
      { op: "reset" },
      { op: "press", pad: "kick", pressCtx: 0.5, songTime: 0.5 },
      { op: "setOffsets", offsets: { audioOffsetMs: -5, inputOffsetMs: 15 } },
      { op: "press", pad: "snare", pressCtx: 1.01, songTime: 1.01 },
    ],
  },
  {
    name: "odd-meter-tempo-origin",
    chart: makeChart(
      [n(0.75, "kick"), n(1.5, "snare"), n(2.8, "hihat_open"), n(4.2, "tom_floor")],
      8,
      {
        bpm: 100,
        timeSignature: [3, 4],
        beats: [
          { timeSec: 2.0, bpm: 140 },
          { timeSec: 5, bpm: 90 },
        ],
        originSec: 0.5,
      },
    ),
    ops: [
      { op: "resetAt", songTime: 0 },
      { op: "press", pad: "kick", pressCtx: 0.75, songTime: 0.75 },
      { op: "press", pad: "snare", pressCtx: 1.48, songTime: 1.48 },
      { op: "press", pad: "hihat_open", pressCtx: 2.9, songTime: 2.9 },
      { op: "advance", songTime: 3.5 },
      { op: "advance", songTime: 5.0 },
    ],
  },
  {
    name: "unsorted-notes-same-time",
    chart: makeChart([
      n(1.0, "snare", 0.9),
      n(1.0, "kick", 0.5),
      n(1.02, "kick", 0.7),
      n(0.2, "ride", 0.4),
      n(1.0, "hihat_closed", 0.6),
    ]),
    ops: [
      { op: "press", pad: "kick", pressCtx: 1.0, songTime: 1.0, velocity: 0.4 },
      { op: "press", pad: "kick", pressCtx: 1.0, songTime: 1.0, velocity: 0.5 },
      { op: "press", pad: "snare", pressCtx: 1.0, songTime: 1.0 },
      { op: "press", pad: "ride", pressCtx: 0.2, songTime: 0.3 },
      { op: "press", pad: "hihat_closed", pressCtx: 1.0, songTime: 1.0 },
      { op: "advance", songTime: 5 },
    ],
  },
];

const detectorResults = detectorScenarios.map((scenario) => {
  const detector = new HitDetector(scenario.chart, scenario.offsets ?? {});
  const events: DetectorEvent[] = [];
  detector.subscribe((event) => events.push(event));
  const steps: any[] = [];
  for (const op of scenario.ops) {
    let start = events.length;
    let output: any = {};
    if (op.op === "press") {
      const result = detector.press(op.pad, op.pressCtx, op.songTime, op.velocity);
      output = { result };
    } else if (op.op === "advance") {
      const misses = detector.advance(op.songTime);
      output = { misses };
    } else if (op.op === "resetAt") {
      detector.resetAt(op.songTime);
    } else if (op.op === "reset") {
      detector.reset();
    } else if (op.op === "resetRange") {
      detector.resetRange(op.start, op.end);
    } else if (op.op === "setOffsets") {
      detector.setOffsets(op.offsets);
      output = { offsets: detector.getOffsets() };
      start = events.length;
    }
    steps.push({
      op,
      output: {
        ...output,
        events: events.slice(start),
        summary: detector.getSummary(),
        pending: detector.countPending(),
        offsets: detector.getOffsets(),
      },
    });
  }
  return { scenario, steps };
});

const helperProbes = {
  grades: [
    -120.0001, -120, -75.0001, -75, -35.0001, -35, -0, 0, 35, 35.0001, 75, 75.0001, 120, 120.0001,
  ].map((delta) => ({
    delta,
    grade: gradeForDelta(delta),
  })),
  offsets: [
    [{}, 1.04, 0.98],
    [{ audioOffsetMs: 20, inputOffsetMs: 10 }, 1.04, 0.98],
    [{ audioOffsetMs: -5 }, 1.0, 1.0],
    [{ inputOffsetMs: 15 }, 1.0, 1.0],
  ].map(([offsets, press, note]) => ({
    offsets,
    press,
    note,
    effective: effectivePressTime(press as number, offsets as Partial<DetectorOffsets>),
    delta: timingDeltaMs(press as number, note as number, offsets as Partial<DetectorOffsets>),
  })),
  empty: createEmptySummary(4),
  empty0: createEmptySummary(),
};

writeFileSync(
  path.join(outDir, "detector.json"),
  JSON.stringify({ scenarios: detectorResults, helpers: helperProbes }),
);

// Song parts and strum fixtures.
const partCustomCharts = [
  makeChart(
    [
      n(0, "kick"),
      n(0.25, "hihat_closed"),
      n(0.5, "snare"),
      n(1, "kick"),
      n(1.5, "snare"),
      n(2, "kick"),
      n(2.25, "tom_high"),
      n(2.5, "tom_mid"),
      n(2.75, "tom_floor"),
      n(3.1, "crash_left"),
      n(4.0, "ride"),
      n(4.4, "ride"),
    ],
    6,
    { bpm: 97, timeSignature: [3, 4], beats: [] },
  ),
  makeChart(
    Array.from({ length: 210 }, (_, i) =>
      n(
        i * 0.23,
        (["kick", "snare", "hihat_closed", "ride"] as DrumPadId[])[i % 4] as DrumPadId,
        i % 5 === 0 ? 0.95 : 0.5,
      ),
    ),
    60,
    { bpm: 133, timeSignature: [5, 4], beats: [{ timeSec: 12.5, bpm: 90 }], originSec: 0.25 },
  ),
  makeChart([n(0, "kick"), n(0.9999995, "snare"), n(1, "hihat_closed"), n(2.00001, "ride")], 4, {
    bpm: 120,
    timeSignature: [4, 4],
    beats: [],
  }),
];
const partFixtures: any[] = [];
for (const groove of STARTER_GROOVES) {
  partFixtures.push({
    name: `starter:${groove.id}`,
    source: "starter",
    grooveId: groove.id,
    customIndex: null,
    override: null,
    parts: buildSongParts(groove),
  });
  for (const override of [1, 2, 3, 5, 100, 0.4]) {
    partFixtures.push({
      name: `starter:${groove.id}:${override}`,
      source: "starter",
      grooveId: groove.id,
      customIndex: null,
      override,
      parts: buildSongParts(groove, override),
    });
  }
}
partCustomCharts.forEach((chart, index) => {
  partFixtures.push({
    name: `custom:${index}`,
    source: "custom",
    grooveId: null,
    customIndex: index,
    override: null,
    parts: buildSongParts(chart),
  });
  for (const override of [1, 7, 64, 65]) {
    partFixtures.push({
      name: `custom:${index}:${override}`,
      source: "custom",
      grooveId: null,
      customIndex: index,
      override,
      parts: buildSongParts(chart, override),
    });
  }
});

const strumNotes: ChartNote[] = [
  { id: "a", timeSec: 0, pad: "kick", hand: "ANY", velocity: 0.94, accent: true },
  { id: "b", timeSec: 0.01, pad: "hihat_closed", hand: "ANY", velocity: 0.5 },
  { id: "c", timeSec: 0.048, pad: "snare", hand: "ANY", velocity: 0.6 },
  { id: "d", timeSec: 0.0480001, pad: "ride", hand: "ANY", velocity: 0.6 },
  { id: "e", timeSec: 0.05, pad: "snare", hand: "ANY", velocity: 0.95, accent: true },
  { id: "f", timeSec: 0.059, pad: "kick", hand: "ANY", velocity: 0.879 },
  { id: "g", timeSec: 0.06, pad: "tom_mid", hand: "ANY", velocity: 0.88 },
  { id: "h", timeSec: 0.2, pad: "snare", hand: "ANY", velocity: 0.89, accent: false },
  { id: "i", timeSec: 1.0, pad: "crash_left", hand: "ANY", velocity: 0.9, accent: false },
];
const strumGroupCases = [
  { name: "default", groups: buildStrumGroups(strumNotes) },
  { name: "zero", groups: buildStrumGroups(strumNotes, 0) },
  { name: "negative", groups: buildStrumGroups(strumNotes, -1) },
  { name: "wide", groups: buildStrumGroups(strumNotes, 5) },
  { name: "empty", groups: buildStrumGroups([]) },
];
const queryTimes = [
  -1, 0, 0.01, 0.048, 0.04800005, 0.05, 0.1, 0.25, 0.5, 0.98, 1.0, 1.06, 1.07, 1.12, 2, 100,
];
const strumQueries: any[] = [];
for (const groupCase of strumGroupCases) {
  for (const windowSec of [undefined, 0, 0.05, 0.12, 0.5, 1]) {
    for (const songTime of queryTimes) {
      strumQueries.push({
        groupCase: groupCase.name,
        windowSec: windowSec ?? null,
        songTime,
        index:
          windowSec === undefined
            ? findStrumGroup(groupCase.groups, songTime)
            : findStrumGroup(groupCase.groups, songTime, windowSec),
      });
    }
  }
}
const formatTimes = [0, 0.001, 9.999, 10.43, 59.99, 60, 125.9, -4, 1e9, 1e-9];
const formatProbes = formatTimes.map((seconds) => ({ seconds, text: formatPartTime(seconds) }));
writeFileSync(
  path.join(outDir, "song_parts.json"),
  JSON.stringify({
    partFixtures,
    partCustomCharts,
    strumNotes,
    strumGroupCases,
    strumQueries,
    formatProbes,
  }),
);

// Coach fixtures.
const coachFixtures: any[] = [];
for (const groove of STARTER_GROOVES) {
  const groups = buildStrumGroups(groove.notes);
  const parts = buildSongParts(groove);
  const activeProbes = [
    0,
    0.05,
    0.2,
    0.5,
    1.37,
    2.5,
    5.0,
    10.0,
    groove.audio.durationSec - 0.1,
    groove.audio.durationSec + 5,
    99999,
  ];
  for (const songTimeSec of activeProbes) {
    for (const transportState of ["stopped", "paused", "playing"] as const) {
      for (const countIn of [
        {
          countInActive: false,
          countInBeatsRemaining: 0,
          countInBeatsTotal: 4,
          countInEnabled: true,
        },
        {
          countInActive: true,
          countInBeatsRemaining: 3.4,
          countInBeatsTotal: 4,
          countInEnabled: true,
        },
        {
          countInActive: true,
          countInBeatsRemaining: -0.2,
          countInBeatsTotal: 4.6,
          countInEnabled: false,
        },
      ]) {
        const input = { groups, parts, songTimeSec, transportState, ...countIn };
        coachFixtures.push({
          name: `${groove.id}:${songTimeSec}:${transportState}:${countIn.countInActive}:${countIn.countInEnabled}:${countIn.countInBeatsRemaining}`,
          grooveId: groove.id,
          partsMode: "normal",
          songTimeSec,
          transportState,
          ...countIn,
          view: buildCoachView(input),
        });
      }
    }
  }
}
// Empty / degenerate inputs.
for (const spec of [
  {
    name: "empty",
    grooveId: STARTER_GROOVES[0]!.id,
    partsMode: "empty",
    songTimeSec: 0,
    transportState: "playing",
    countInActive: false,
    countInBeatsRemaining: 0,
    countInBeatsTotal: 4,
    countInEnabled: true,
  },
  {
    name: "empty-groups-with-parts",
    grooveId: STARTER_GROOVES[0]!.id,
    partsMode: "with-parts",
    songTimeSec: 0,
    transportState: "stopped",
    countInActive: false,
    countInBeatsRemaining: 0,
    countInBeatsTotal: 4,
    countInEnabled: true,
  },
] as const) {
  const groups = spec.partsMode === "empty" ? [] : [];
  const parts = spec.partsMode === "with-parts" ? buildSongParts(STARTER_GROOVES[0]!) : [];
  const input = {
    groups,
    parts,
    songTimeSec: spec.songTimeSec,
    transportState: spec.transportState,
    countInActive: spec.countInActive,
    countInBeatsRemaining: spec.countInBeatsRemaining,
    countInBeatsTotal: spec.countInBeatsTotal,
    countInEnabled: spec.countInEnabled,
  };
  coachFixtures.push({ ...spec, view: buildCoachView(input as any) });
}
const sampleGroups = buildStrumGroups(STARTER_GROOVES[0]!.notes);
const sampleParts = buildSongParts(STARTER_GROOVES[0]!);
const activeProbes = [-1, 0, 0.01, 0.12, 0.13, 0.25, 1.0, 5, 10000].map((t) => ({
  t,
  index: findActiveBlockIndex(sampleGroups, t),
  partIndex: findPartAt(sampleParts, t)?.index ?? null,
  chip: formatPartChip(findPartAt(sampleParts, t)),
}));
writeFileSync(
  path.join(outDir, "coach.json"),
  JSON.stringify({
    fixtures: coachFixtures,
    samples: {
      groups: sampleGroups,
      parts: sampleParts,
      activeProbes,
      describe: sampleGroups.map((group) => ({ group, text: describeGroup(group) })),
      chipAll: sampleParts.map((part) => formatPartChip(part)),
      chipNull: formatPartChip(null),
    },
  }),
);

console.log("Wrote domain fixtures to", outDir);
