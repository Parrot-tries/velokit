import { parseChart } from "../schema";
import {
  DEFAULT_KIT_MAPPING,
  DEFAULT_MIDI_MAPPING,
  MIN_SAME_PAD_GAP_SEC,
  SCHEMA_VERSION,
  type Difficulty,
  type DrumPadId,
  type Hand,
  type VeloKitChart,
} from "../types";
import { normalizeChart, sortNotes } from "../validators";

type AddNote = (
  bar: number,
  beat: number,
  pad: DrumPadId,
  hand: Hand,
  velocity: number,
  accent?: boolean,
) => void;

interface GrooveSpec {
  id: string;
  title: string;
  difficulty: Difficulty;
  bpm: number;
  bars: number;
  trailingSec: number;
  build: (add: AddNote) => void;
}

function createGroove(spec: GrooveSpec): VeloKitChart {
  const drafts: Array<{
    timeSec: number;
    pad: DrumPadId;
    hand: Hand;
    velocity: number;
    accent?: boolean;
  }> = [];
  const secondsPerBeat = 60 / spec.bpm;

  const add: AddNote = (bar, beat, pad, hand, velocity, accent) => {
    const timeSec = Math.round((bar * 4 + beat) * secondsPerBeat * 1_000_000) / 1_000_000;
    const duplicate = drafts.some(
      (draft) => draft.pad === pad && Math.abs(draft.timeSec - timeSec) < MIN_SAME_PAD_GAP_SEC,
    );
    if (duplicate) return;
    const clampedVelocity = Math.min(1, Math.max(0, Math.round(velocity * 1000) / 1000));
    const draft: (typeof drafts)[number] = {
      timeSec,
      pad,
      hand,
      velocity: clampedVelocity,
    };
    if (accent === true || clampedVelocity >= 0.9) draft.accent = true;
    drafts.push(draft);
  };

  spec.build(add);

  const ordered = [...drafts].sort((a, b) => a.timeSec - b.timeSec);
  const notes = ordered.map((draft, index) => ({
    id: `${spec.id}-n${String(index + 1).padStart(4, "0")}`,
    ...draft,
  }));

  const chart: VeloKitChart = {
    schemaVersion: SCHEMA_VERSION,
    id: spec.id,
    title: spec.title,
    artist: "VeloKit Starter Pack",
    license: "CC0-1.0",
    difficulty: spec.difficulty,
    audio: {
      mode: "synth",
      durationSec: Math.round((spec.bars * 4 * secondsPerBeat + spec.trailingSec) * 1000) / 1000,
      offsetMs: 0,
    },
    tempo: { bpm: spec.bpm, timeSignature: [4, 4], beats: [] },
    kitMapping: { ...DEFAULT_KIT_MAPPING },
    midiMapping: { ...DEFAULT_MIDI_MAPPING },
    notes: sortNotes(notes),
  };

  return parseChart(normalizeChart(chart));
}

function buildPocketBackbeat(add: AddNote): void {
  for (let bar = 0; bar < 8; bar += 1) {
    for (let eighth = 0; eighth < 8; eighth += 1) {
      const beat = eighth * 0.5;
      const onQuarter = eighth % 2 === 0;
      add(bar, beat, "hihat_closed", "R", beat === 0 ? 0.66 : onQuarter ? 0.52 : 0.38, beat === 0);
    }

    add(bar, 0, "kick", "ANY", 0.94, true);
    add(bar, 2, "kick", "ANY", 0.88, true);
    if (bar % 2 === 1) add(bar, 2.5, "kick", "ANY", 0.78);
    if (bar % 4 === 3) add(bar, 3.5, "kick", "ANY", 0.8);

    add(bar, 1, "snare", "L", 0.95, true);
    add(bar, 3, "snare", "L", 0.95, true);

    if (bar >= 2) add(bar, 2.75, "snare", "L", 0.24);
    if (bar % 2 === 1) add(bar, 1.75, "snare", "L", 0.2);
    if (bar % 2 === 1 && bar < 7) add(bar, 3.75, "snare", "L", 0.27);

    if (bar === 0 || bar === 4) add(bar, 0, "crash_left", "ANY", 0.95, true);
  }
}

function buildGhostNoteFunk(add: AddNote): void {
  const kickPatterns: readonly (readonly number[])[] = [
    [0, 1.5, 2.5],
    [0, 0.75, 2.75],
    [0, 2, 2.25],
    [0, 1.5, 3.25],
  ];

  for (let bar = 0; bar < 16; bar += 1) {
    const openHatBar = bar % 4 === 3;

    for (let step = 0; step < 16; step += 1) {
      if (openHatBar && step === 14) {
        add(bar, step * 0.25, "hihat_open", "R", 0.76, true);
        continue;
      }
      if (openHatBar && step === 15) continue;
      const onBeat = step % 4 === 0;
      const onEighth = step % 2 === 0;
      const velocity = onBeat ? 0.72 : step % 4 === 2 ? 0.5 : onEighth ? 0.42 : 0.32;
      add(bar, step * 0.25, "hihat_closed", step % 2 === 0 ? "R" : "L", velocity, onBeat);
    }

    const kicks = kickPatterns[bar % 4] ?? kickPatterns[0] ?? [];
    kicks.forEach((beat, index) => {
      add(bar, beat, "kick", "ANY", index === 0 ? 0.93 : 0.8, index === 0);
    });

    add(bar, 1, "snare", "R", 0.97, true);
    add(bar, 3, "snare", "R", 0.97, true);
    add(bar, 0.75, "snare", "L", bar % 2 === 0 ? 0.18 : 0.24);
    add(bar, 1.75, "snare", "L", 0.26);
    add(bar, 2.75, "snare", "L", 0.18);
    if (bar % 2 === 1) add(bar, 3.75, "snare", "L", 0.28);

    if (bar === 0 || bar === 8) add(bar, 0, "crash_left", "ANY", 0.96, true);
    if (bar === 12) add(bar, 0, "crash_right", "ANY", 0.94, true);

    if (bar === 15) {
      add(bar, 3.25, "tom_high", "R", 0.66);
      add(bar, 3.5, "tom_mid", "L", 0.72);
      add(bar, 3.75, "tom_floor", "R", 0.82, true);
    }
  }
}

type LinearStyle = "A" | "B" | "C" | "D";

const LINEAR_PATTERNS: Record<LinearStyle, readonly DrumPadId[]> = {
  A: [
    "kick",
    "hihat_closed",
    "snare",
    "hihat_closed",
    "kick",
    "kick",
    "snare",
    "hihat_closed",
    "kick",
    "hihat_closed",
    "snare",
    "hihat_closed",
    "kick",
    "snare",
    "kick",
    "hihat_closed",
  ],
  B: [
    "kick",
    "hihat_closed",
    "snare",
    "hihat_closed",
    "kick",
    "hihat_closed",
    "snare",
    "snare",
    "kick",
    "hihat_closed",
    "snare",
    "hihat_closed",
    "kick",
    "tom_mid",
    "kick",
    "hihat_closed",
  ],
  C: [
    "kick",
    "ride",
    "snare",
    "ride",
    "kick",
    "ride",
    "snare",
    "ride",
    "kick",
    "ride",
    "snare",
    "ride",
    "kick",
    "tom_high",
    "tom_mid",
    "tom_floor",
  ],
  D: [
    "kick",
    "hihat_closed",
    "snare",
    "hihat_closed",
    "kick",
    "hihat_open",
    "snare",
    "hihat_closed",
    "kick",
    "hihat_closed",
    "snare",
    "hihat_closed",
    "kick",
    "snare",
    "tom_mid",
    "tom_floor",
  ],
};

interface FillHit {
  step: number;
  pad: DrumPadId;
  hand: Hand;
  velocity: number;
  accent?: boolean;
}

const FILL_BAR_8: readonly FillHit[] = [
  { step: 0, pad: "snare", hand: "L", velocity: 0.72, accent: true },
  { step: 1, pad: "snare", hand: "R", velocity: 0.5 },
  { step: 2, pad: "snare", hand: "L", velocity: 0.55 },
  { step: 3, pad: "snare", hand: "R", velocity: 0.6 },
  { step: 4, pad: "tom_high", hand: "L", velocity: 0.86, accent: true },
  { step: 5, pad: "tom_high", hand: "R", velocity: 0.56 },
  { step: 6, pad: "tom_high", hand: "L", velocity: 0.56 },
  { step: 7, pad: "tom_high", hand: "R", velocity: 0.62 },
  { step: 8, pad: "tom_mid", hand: "L", velocity: 0.9, accent: true },
  { step: 9, pad: "tom_mid", hand: "R", velocity: 0.58 },
  { step: 10, pad: "tom_mid", hand: "L", velocity: 0.58 },
  { step: 11, pad: "tom_mid", hand: "R", velocity: 0.64 },
  { step: 12, pad: "tom_floor", hand: "L", velocity: 0.94, accent: true },
  { step: 13, pad: "tom_floor", hand: "R", velocity: 0.62 },
  { step: 14, pad: "tom_floor", hand: "L", velocity: 0.64 },
  { step: 15, pad: "tom_floor", hand: "R", velocity: 0.72 },
];

const FILL_BAR_11: readonly FillHit[] = [
  { step: 0, pad: "snare", hand: "L", velocity: 0.78, accent: true },
  { step: 1, pad: "snare", hand: "R", velocity: 0.52 },
  { step: 2, pad: "kick", hand: "ANY", velocity: 0.88, accent: true },
  { step: 3, pad: "snare", hand: "L", velocity: 0.56 },
  { step: 4, pad: "tom_high", hand: "R", velocity: 0.86, accent: true },
  { step: 5, pad: "tom_high", hand: "L", velocity: 0.56 },
  { step: 6, pad: "tom_mid", hand: "R", velocity: 0.72 },
  { step: 7, pad: "tom_mid", hand: "L", velocity: 0.6 },
  { step: 8, pad: "kick", hand: "ANY", velocity: 0.9, accent: true },
  { step: 9, pad: "snare", hand: "R", velocity: 0.66 },
  { step: 10, pad: "snare", hand: "L", velocity: 0.62 },
  { step: 11, pad: "tom_high", hand: "R", velocity: 0.72 },
  { step: 12, pad: "tom_mid", hand: "L", velocity: 0.8, accent: true },
  { step: 13, pad: "tom_mid", hand: "R", velocity: 0.78, accent: true },
  { step: 14, pad: "tom_floor", hand: "L", velocity: 0.86, accent: true },
  { step: 15, pad: "tom_floor", hand: "R", velocity: 0.94, accent: true },
];

function addLinearBar(add: AddNote, bar: number, style: LinearStyle): void {
  const steps = LINEAR_PATTERNS[style];
  let tomCount = 0;
  let snareCount = 0;
  steps.forEach((pad, step) => {
    const beat = step * 0.25;
    if (pad === "kick") {
      add(bar, beat, pad, "ANY", step === 0 || step === 8 ? 0.92 : 0.78, step === 0 || step === 8);
      return;
    }
    if (pad === "snare") {
      const strong = step === 2 || step === 10;
      snareCount += 1;
      add(bar, beat, pad, "L", strong ? 0.9 : 0.56 + Math.min(0.1, snareCount * 0.015), strong);
      return;
    }
    if (pad === "tom_high" || pad === "tom_mid" || pad === "tom_floor") {
      tomCount += 1;
      add(bar, beat, pad, tomCount % 2 === 1 ? "L" : "R", step >= 13 ? 0.82 : 0.7, step >= 13);
      return;
    }
    if (pad === "ride") {
      add(bar, beat, pad, "R", step % 4 === 0 ? 0.64 : 0.46, step % 8 === 0);
      return;
    }
    const open = pad === "hihat_open";
    add(
      bar,
      beat,
      pad,
      "R",
      open ? 0.72 : step % 4 === 0 ? 0.62 : 0.42,
      open || step % 8 === 0,
    );
  });
}

function addFillBar(add: AddNote, bar: number, hits: readonly FillHit[]): void {
  for (const hit of hits) {
    add(bar, hit.step * 0.25, hit.pad, hit.hand, hit.velocity, hit.accent);
  }
}

function buildLinearFillStudy(add: AddNote): void {
  for (let bar = 0; bar < 12; bar += 1) {
    if (bar === 8) {
      addFillBar(add, bar, FILL_BAR_8);
      add(bar, 3, "kick", "ANY", 0.9, true);
    } else if (bar === 11) {
      addFillBar(add, bar, FILL_BAR_11);
    } else if (bar === 9) {
      addLinearBar(add, bar, "D");
    } else if (bar === 10) {
      addLinearBar(add, bar, "B");
    } else if (bar >= 4 && bar <= 5) {
      addLinearBar(add, bar, "C");
    } else {
      addLinearBar(add, bar, bar % 2 === 0 ? "A" : "B");
    }
  }
  add(12, 0, "crash_left", "ANY", 1, true);
  add(12, 0, "kick", "ANY", 0.96, true);
}

function buildHalfTimeShuffle(add: AddNote): void {
  const third = 1 / 3;
  for (let bar = 0; bar < 12; bar += 1) {
    const openHatBar = bar % 4 === 3;
    const snareFillBar = bar === 5 || bar === 10;

    for (let beat = 0; beat < 4; beat += 1) {
      for (let partial = 0; partial < 3; partial += 1) {
        const position = beat + partial * third;
        if (openHatBar && beat === 3 && partial === 1) {
          add(bar, position, "hihat_open", "R", 0.76, true);
          continue;
        }
        if (openHatBar && beat === 3 && partial === 2) continue;
        const velocity = partial === 0 ? (beat === 0 ? 0.68 : 0.6) : partial === 1 ? 0.36 : 0.46;
        add(bar, position, "hihat_closed", "R", velocity, partial === 0 && beat === 0);
      }
    }

    add(bar, 0, "kick", "ANY", 0.94, true);
    add(bar, 1 + 2 * third, "kick", "ANY", 0.82);
    if (bar % 2 === 1) add(bar, 3 + third, "kick", "ANY", 0.78);

    add(bar, 2, "snare", "R", 0.96, true);
    add(bar, 2 * third, "snare", "L", 0.22);
    add(bar, 1 + third, "snare", "L", 0.26);
    add(bar, 2 + third, "snare", "L", 0.2);
    if (!snareFillBar) add(bar, 3 + 2 * third, "snare", "L", 0.3);

    if (bar === 0 || bar === 6) add(bar, 0, "crash_left", "ANY", 0.95, true);

    if (snareFillBar) {
      add(bar, 3, "snare", "L", 0.46);
      add(bar, 3 + third, "snare", "R", 0.52);
      add(bar, 3 + 2 * third, "snare", "L", 0.6, true);
    }
  }
}

export const STARTER_GROOVES: readonly VeloKitChart[] = [
  createGroove({
    id: "pocket-backbeat",
    title: "Pocket Backbeat",
    difficulty: "beginner",
    bpm: 92,
    bars: 8,
    trailingSec: 2.4,
    build: buildPocketBackbeat,
  }),
  createGroove({
    id: "ghost-note-funk",
    title: "Ghost-Note Funk",
    difficulty: "intermediate",
    bpm: 104,
    bars: 16,
    trailingSec: 2.6,
    build: buildGhostNoteFunk,
  }),
  createGroove({
    id: "linear-fill-study",
    title: "Linear Fill Study",
    difficulty: "advanced",
    bpm: 116,
    bars: 12,
    trailingSec: 2.8,
    build: buildLinearFillStudy,
  }),
  createGroove({
    id: "half-time-shuffle",
    title: "Half-Time Shuffle",
    difficulty: "intermediate",
    bpm: 84,
    bars: 12,
    trailingSec: 2.6,
    build: buildHalfTimeShuffle,
  }),
];

export const STARTER_GROOVE_BLURBS: Record<string, string> = {
  "pocket-backbeat":
    "Eighth-note hats, a rock-solid 2 and 4, and just enough kick movement to keep the pocket alive.",
  "ghost-note-funk":
    "Sixteenth-note hats with alternating sticking, syncopated kicks, and soft ghost notes between the backbeats.",
  "linear-fill-study":
    "No two limbs land together. Ride patterns open into sixteenth-note tom fills and a crashing final bar.",
  "half-time-shuffle":
    "Swung triplet grid, a lazy half-time backbeat, and ghost notes that teach the left hand to stay loose.",
};

export function getStarterGroove(id: string): VeloKitChart {
  const found = STARTER_GROOVES.find((groove) => groove.id === id);
  if (!found) {
    throw new Error(`Unknown starter groove '${id}'`);
  }
  return found;
}

export function cloneStarterGroove(id?: string): VeloKitChart {
  const source = id ? getStarterGroove(id) : (STARTER_GROOVES[0] as VeloKitChart);
  return normalizeChart(structuredClone(source));
}
