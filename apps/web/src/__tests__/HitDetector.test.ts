import { describe, expect, it } from "vitest";
import {
  DEFAULT_KIT_MAPPING,
  DEFAULT_MIDI_MAPPING,
  parseChart,
  type ChartNote,
  type DrumPadId,
  type Hand,
  type VeloKitChart,
} from "@velokit/chart-schema";
import {
  HitDetector,
  TIMING_WINDOWS,
  createEmptySummary,
  effectivePressTime,
  gradeForDelta,
  timingDeltaMs,
  type DetectorEvent,
  type NoteJudgmentEvent,
} from "@/engine/HitDetector";

interface NoteSeed {
  timeSec: number;
  pad: DrumPadId;
  hand?: Hand;
  velocity?: number;
}

function makeChart(notes: NoteSeed[], durationSec = 10): VeloKitChart {
  const chartNotes: ChartNote[] = notes.map((seed, index) => ({
    id: `n${index + 1}`,
    timeSec: seed.timeSec,
    pad: seed.pad,
    hand: seed.hand ?? "ANY",
    velocity: seed.velocity ?? 0.9,
  }));
  return parseChart({
    schemaVersion: 1,
    id: "detector-test",
    title: "Detector Test",
    artist: "VeloKit Tests",
    license: "CC0-1.0",
    difficulty: "beginner",
    audio: { mode: "synth", durationSec, offsetMs: 0 },
    tempo: { bpm: 120, timeSignature: [4, 4], beats: [] },
    kitMapping: { ...DEFAULT_KIT_MAPPING },
    midiMapping: { ...DEFAULT_MIDI_MAPPING },
    notes: chartNotes,
  });
}

describe("timing grade math", () => {
  it("maps signed deltas onto the documented windows", () => {
    expect(TIMING_WINDOWS).toEqual({ perfectMs: 35, greatMs: 75, goodMs: 120 });
    expect(gradeForDelta(0)).toBe("perfect");
    expect(gradeForDelta(35)).toBe("perfect");
    expect(gradeForDelta(-35)).toBe("perfect");
    expect(gradeForDelta(35.01)).toBe("great");
    expect(gradeForDelta(-75)).toBe("great");
    expect(gradeForDelta(75.01)).toBe("good");
    expect(gradeForDelta(-120)).toBe("good");
    expect(gradeForDelta(120.01)).toBe("miss");
  });

  it("applies audio and input offsets to the press timestamp", () => {
    const offsets = { audioOffsetMs: 20, inputOffsetMs: 10 };
    expect(effectivePressTime(1.04, offsets)).toBeCloseTo(1.01, 10);
    expect(timingDeltaMs(1.04, 1.0, offsets)).toBeCloseTo(10, 8);
    expect(timingDeltaMs(0.99, 1.0, offsets)).toBeCloseTo(-40, 8);
  });
});

describe("HitDetector matching", () => {
  it("matches a note using audio-clock time plus both offsets", () => {
    const detector = new HitDetector(makeChart([{ timeSec: 1.0, pad: "kick" }]), {
      audioOffsetMs: 20,
      inputOffsetMs: 10,
    });
    const events: DetectorEvent[] = [];
    detector.subscribe((event) => events.push(event));

    // Press 10 ms late after compensating for the 30 ms combined offset.
    const result = detector.press("kick", 1.04, 1.03, 0.8);
    expect(result.matched).toBe(true);
    if (!result.event || result.event.kind !== "note") throw new Error("expected note event");
    expect(result.event.grade).toBe("perfect");
    expect(result.event.deltaMs).toBeCloseTo(10, 8);
    expect(result.event.noteId).toBe("n1");
    expect(result.event.velocity).toBe(0.8);
    expect(events).toHaveLength(1);

    const summary = detector.getSummary();
    expect(summary.counts).toEqual({ perfect: 1, great: 0, good: 0, miss: 0 });
    expect(summary.combo).toBe(1);
    expect(summary.maxCombo).toBe(1);
    expect(summary.score).toBe(1000);
    expect(summary.accuracyPct).toBe(100);
    expect(summary.averageDeltaMs).toBeCloseTo(10, 8);
    expect(summary.draggingMs).toBeCloseTo(10, 8);
    expect(summary.rushingMs).toBeNull();
    expect(summary.biasLabel).toBe("dragging");
  });

  it("grades great and good hits and counts stray presses", () => {
    const detector = new HitDetector(
      makeChart([
        { timeSec: 1.0, pad: "snare" },
        { timeSec: 2.0, pad: "snare" },
      ]),
    );
    const great = detector.press("snare", 1.06, 1.06);
    expect(great.event?.kind === "note" ? great.event.grade : null).toBe("great");
    const stray = detector.press("snare", 1.5, 1.5);
    expect(stray.matched).toBe(false);
    expect(stray.event?.kind).toBe("stray");
    const good = detector.press("snare", 2.1, 2.1);
    expect(good.event?.kind === "note" ? good.event.grade : null).toBe("good");
    const summary = detector.getSummary();
    expect(summary.counts).toEqual({ perfect: 0, great: 1, good: 1, miss: 0 });
    expect(summary.strayPresses).toBe(1);
    expect(summary.combo).toBe(2);
    expect(summary.maxCombo).toBe(2);
    expect(summary.score).toBe(1150);
  });

  it("matches the closest pending note on the same pad", () => {
    const detector = new HitDetector(
      makeChart([
        { timeSec: 1.0, pad: "kick" },
        { timeSec: 1.2, pad: "kick" },
      ]),
    );
    const result = detector.press("kick", 1.17, 1.17);
    if (!result.event || result.event.kind !== "note") throw new Error("expected note event");
    expect(result.event.noteId).toBe("n2");
    expect(result.event.deltaMs).toBeCloseTo(-30, 8);
    expect(result.event.grade).toBe("perfect");
    expect(detector.countPending()).toBe(1);
  });

  it("ignores presses for a different pad inside the window", () => {
    const detector = new HitDetector(makeChart([{ timeSec: 1.0, pad: "kick" }]));
    const result = detector.press("snare", 1.0, 1.0);
    expect(result.matched).toBe(false);
    expect(detector.countPending()).toBe(1);
  });

  it("auto-misses strictly after +120 ms and resets combo", () => {
    const detector = new HitDetector(
      makeChart([
        { timeSec: 0.5, pad: "kick" },
        { timeSec: 1.0, pad: "snare" },
        { timeSec: 1.5, pad: "hihat_closed" },
      ]),
    );
    detector.press("kick", 0.5, 0.5);
    detector.press("snare", 1.0, 1.0);
    expect(detector.advance(1.62)).toHaveLength(0);
    const misses = detector.advance(1.6201);
    expect(misses).toHaveLength(1);
    expect(misses[0]?.grade).toBe("miss");
    expect(misses[0]?.deltaMs).toBeNull();
    expect(misses[0]?.noteId).toBe("n3");
    const summary = detector.getSummary();
    expect(summary.combo).toBe(0);
    expect(summary.maxCombo).toBe(2);
    expect(summary.counts.miss).toBe(1);
  });

  it("computes cumulative accuracy, bias and per-pad/per-bar breakdowns", () => {
    const detector = new HitDetector(
      makeChart([
        { timeSec: 0.5, pad: "kick" },
        { timeSec: 1.0, pad: "snare" },
        { timeSec: 1.5, pad: "snare" },
        { timeSec: 2.5, pad: "hihat_closed" },
      ]),
    );
    detector.press("kick", 0.48, 0.48); // -20 ms, perfect, bar 0
    detector.press("snare", 1.06, 1.06); // +60 ms, great, bar 0
    detector.press("snare", 1.61, 1.61); // +110 ms, good, bar 0
    detector.advance(3.0); // hi-hat at 2.5 (bar 1) misses

    const summary = detector.getSummary();
    expect(summary.counts).toEqual({ perfect: 1, great: 1, good: 1, miss: 1 });
    expect(summary.accuracyPct).toBeCloseTo(53.75, 8);
    expect(summary.score).toBe(2150);
    expect(summary.judged).toBe(4);
    expect(summary.maxCombo).toBe(3);
    expect(summary.averageDeltaMs).toBeCloseTo((0 - 20 + 60 + 110) / 3, 8);
    expect(summary.rushingMs).toBeCloseTo(-20, 8);
    expect(summary.draggingMs).toBeCloseTo(85, 8);
    expect(summary.biasLabel).toBe("dragging");

    const snare = summary.perPad.find((pad) => pad.pad === "snare");
    expect(snare).toMatchObject({ hits: 2, misses: 0, great: 1, good: 1 });
    expect(snare?.averageDeltaMs).toBeCloseTo(85, 8);
    const hat = summary.perPad.find((pad) => pad.pad === "hihat_closed");
    expect(hat).toMatchObject({ hits: 0, misses: 1, averageDeltaMs: null });
    expect(summary.perPad).toHaveLength(10);

    expect(summary.perBar).toHaveLength(2);
    const bar0 = summary.perBar[0];
    expect(bar0).toMatchObject({ barNumber: 1, total: 3, perfect: 1, great: 1, good: 1, miss: 0 });
    expect(bar0?.accuracyPct).toBeCloseTo((1 + 0.75 + 0.4) / 3 * 100, 8);
    const bar1 = summary.perBar[1];
    expect(bar1).toMatchObject({ barNumber: 2, total: 1, miss: 1 });
    expect(bar1?.accuracyPct).toBe(0);
  });

  it("detects rushing bias with early hits", () => {
    const detector = new HitDetector(
      makeChart([
        { timeSec: 1.0, pad: "kick" },
        { timeSec: 2.0, pad: "kick" },
      ]),
    );
    detector.press("kick", 0.95, 0.95);
    detector.press("kick", 1.96, 1.96);
    const summary = detector.getSummary();
    expect(summary.rushingMs).toBeCloseTo(-45, 8);
    expect(summary.draggingMs).toBeNull();
    expect(summary.biasLabel).toBe("rushing");
  });
});

describe("loop and seek resets", () => {
  it("re-arms notes inside an A-B loop while keeping cumulative stats", () => {
    const detector = new HitDetector(
      makeChart([
        { timeSec: 0.5, pad: "kick" },
        { timeSec: 1.0, pad: "snare" },
        { timeSec: 1.5, pad: "hihat_closed" },
        { timeSec: 2.5, pad: "ride" },
      ]),
    );
    detector.press("kick", 0.5, 0.5);
    detector.advance(1.13);
    expect(detector.getSummary().counts.miss).toBe(1);
    expect(detector.countPending()).toBe(2);

    detector.resetRange(0.4, 1.6);
    expect(detector.getSummary().combo).toBe(0);
    expect(detector.getSummary().maxCombo).toBe(1);
    expect(detector.getSummary().counts.miss).toBe(1);
    // 0.5, 1.0 and 1.5 re-arm; 2.5 was already pending outside the loop range.
    expect(detector.countPending()).toBe(4);
    expect(detector.press("kick", 0.5, 0.5).matched).toBe(true);
    expect(detector.countPending()).toBe(3);
  });

  it("skips notes before a mid-chart start but keeps notes in the grace window", () => {
    const detector = new HitDetector(
      makeChart([
        { timeSec: 0.2, pad: "kick" },
        { timeSec: 1.0, pad: "snare" },
        { timeSec: 2.0, pad: "crash_left" },
      ]),
    );
    detector.resetAt(1.0);
    expect(detector.countPending()).toBe(2);
    expect(detector.advance(1.0)).toHaveLength(0);
    expect(detector.advance(1.121)).toHaveLength(1);
    expect(detector.getSummary().counts.miss).toBe(1);
    expect(detector.getSummary().perBar[0]?.miss).toBe(1);

    detector.resetAt(0.95);
    expect(detector.countPending()).toBe(2);
    expect(detector.getSummary().judged).toBe(0);
  });

  it("emits note events only for discrete judgments and supports empty summaries", () => {
    const events: DetectorEvent[] = [];
    const detector = new HitDetector(makeChart([{ timeSec: 1.0, pad: "tom_mid" }]));
    detector.subscribe((event) => events.push(event));
    detector.press("tom_mid", 1.0, 1.0);
    detector.advance(1.0);
    expect(events.filter((event): event is NoteJudgmentEvent => event.kind === "note")).toHaveLength(1);

    const empty = createEmptySummary(4);
    expect(empty.totalNotes).toBe(4);
    expect(empty.perPad).toHaveLength(10);
    expect(empty.biasLabel).toBe("no-hits");
  });
});
