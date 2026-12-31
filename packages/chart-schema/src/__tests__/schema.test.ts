import { describe, expect, it } from "vitest";
import {
  DEFAULT_KEYBINDS,
  DEFAULT_MIDI_MAPPING,
  DRUM_PAD_IDS,
  PAD_REGISTRY,
  ChartSchema,
  STARTER_GROOVES,
  beatToSeconds,
  buildBeatGrid,
  buildTimelineGrid,
  chartToJson,
  createNoteId,
  filterChartByPad,
  findOverlaps,
  getStarterGroove,
  normalizeBeatMap,
  normalizeChart,
  parseChart,
  secondsToBeat,
  snapTimeToGrid,
  validateChart,
  type VeloKitChart,
} from "../index";

function chartWith(overrides: Partial<VeloKitChart>): VeloKitChart {
  const base = structuredClone(getStarterGroove("pocket-backbeat"));
  return { ...base, ...overrides };
}

describe("canonical registry", () => {
  it("exposes the ten canonical kit pads in order", () => {
    expect(DRUM_PAD_IDS).toEqual([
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
    expect(DRUM_PAD_IDS.map((id) => PAD_REGISTRY[id].laneIndex)).toEqual([
      0, 1, 2, 3, 4, 5, 6, 7, 8, 9,
    ]);
  });

  it("ships the documented General MIDI percussion map", () => {
    expect(DEFAULT_MIDI_MAPPING[36]).toBe("kick");
    expect(DEFAULT_MIDI_MAPPING[38]).toBe("snare");
    expect(DEFAULT_MIDI_MAPPING[42]).toBe("hihat_closed");
    expect(DEFAULT_MIDI_MAPPING[46]).toBe("hihat_open");
    expect(DEFAULT_MIDI_MAPPING[48]).toBe("tom_high");
    expect(DEFAULT_MIDI_MAPPING[50]).toBe("tom_high");
    expect(DEFAULT_MIDI_MAPPING[45]).toBe("tom_mid");
    expect(DEFAULT_MIDI_MAPPING[47]).toBe("tom_mid");
    expect(DEFAULT_MIDI_MAPPING[41]).toBe("tom_floor");
    expect(DEFAULT_MIDI_MAPPING[43]).toBe("tom_floor");
    expect(DEFAULT_MIDI_MAPPING[49]).toBe("crash_left");
    expect(DEFAULT_MIDI_MAPPING[57]).toBe("crash_right");
    expect(DEFAULT_MIDI_MAPPING[51]).toBe("ride");
  });

  it("assigns every canonical pad at least one unique default key", () => {
    const allKeys = DRUM_PAD_IDS.flatMap((pad) => DEFAULT_KEYBINDS[pad]);
    expect(new Set(allKeys).size).toBe(allKeys.length);
    for (const pad of DRUM_PAD_IDS) {
      expect(DEFAULT_KEYBINDS[pad].length).toBeGreaterThan(0);
    }
  });
});

describe("starter grooves", () => {
  it("contains four playable grooves that pass validation", () => {
    expect(STARTER_GROOVES.length).toBeGreaterThanOrEqual(4);
    for (const groove of STARTER_GROOVES) {
      const result = validateChart(groove);
      expect(result.valid, groove.id).toBe(true);
      expect(groove.schemaVersion).toBe(1);
      expect(groove.audio.mode).toBe("synth");
      expect(groove.notes.length).toBeGreaterThan(60);
      expect(groove.notes.some((note) => note.hand === "L")).toBe(true);
      expect(groove.notes.some((note) => note.hand === "R")).toBe(true);
      for (let i = 1; i < groove.notes.length; i += 1) {
        const previous = groove.notes[i - 1];
        const current = groove.notes[i];
        expect(previous && current && current.timeSec >= previous.timeSec).toBe(true);
      }
    }
  });

  it("covers every canonical pad across the bundled grooves", () => {
    const pads = new Set(STARTER_GROOVES.flatMap((groove) => groove.notes.map((note) => note.pad)));
    for (const pad of DRUM_PAD_IDS) {
      expect(pads.has(pad), pad).toBe(true);
    }
  });

  it("round-trips through canonical JSON", () => {
    const groove = getStarterGroove("linear-fill-study");
    const json = chartToJson(groove);
    const parsed = parseChart(JSON.parse(json) as unknown);
    expect(parsed).toEqual(groove);
  });
});

describe("schema validation", () => {
  it("rejects duplicate note ids with a structured issue", () => {
    const chart = structuredClone(getStarterGroove("pocket-backbeat"));
    const first = chart.notes[0];
    const second = chart.notes[1];
    if (!first || !second) throw new Error("fixture missing notes");
    second.id = first.id;
    const result = ChartSchema.safeParse(chart);
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues.some((issue) => issue.message.includes("Duplicate note id"))).toBe(
        true,
      );
    }
  });

  it("rejects overlapping notes on the same pad", () => {
    const chart = structuredClone(getStarterGroove("pocket-backbeat"));
    chart.notes.push({
      id: "overlap-a",
      timeSec: 1,
      pad: "snare",
      hand: "L",
      velocity: 0.5,
    });
    chart.notes.push({
      id: "overlap-b",
      timeSec: 1.004,
      pad: "snare",
      hand: "L",
      velocity: 0.5,
    });
    const overlaps = findOverlaps(chart.notes);
    expect(overlaps.length).toBeGreaterThan(0);
    const result = validateChart(chart);
    expect(result.valid).toBe(false);
  });

  it("allows the same onset on different pads", () => {
    const chart = structuredClone(getStarterGroove("pocket-backbeat"));
    const time = chart.notes[0]?.timeSec ?? 0;
    chart.notes.push({ id: "stack-a", timeSec: time, pad: "tom_high", hand: "L", velocity: 0.6 });
    chart.notes.push({ id: "stack-b", timeSec: time, pad: "tom_mid", hand: "R", velocity: 0.6 });
    expect(validateChart(chart).valid).toBe(true);
  });

  it("requires a URL for url-mode audio", () => {
    const durationSec = getStarterGroove("pocket-backbeat").audio.durationSec;
    const chart = chartWith({ audio: { mode: "url", durationSec, offsetMs: 0 } });
    expect(validateChart(chart).valid).toBe(false);
    const fixed = chartWith({
      audio: {
        mode: "url",
        url: "https://example.com/groove.ogg",
        durationSec,
        offsetMs: 0,
      },
    });
    expect(validateChart(fixed).valid).toBe(true);
  });

  it("rejects malformed MIDI mapping keys", () => {
    const bad = {
      ...getStarterGroove("pocket-backbeat"),
      midiMapping: { "200": "kick" },
    };
    expect(ChartSchema.safeParse(bad).success).toBe(false);
  });

  it("rejects notes beyond the chart duration", () => {
    const chart = structuredClone(getStarterGroove("pocket-backbeat"));
    chart.notes.push({
      id: "too-late",
      timeSec: chart.audio.durationSec + 1,
      pad: "kick",
      hand: "ANY",
      velocity: 0.5,
    });
    expect(ChartSchema.safeParse(chart).success).toBe(false);
  });
});

describe("normalization helpers", () => {
  it("sorts unordered notes", () => {
    const chart = structuredClone(getStarterGroove("pocket-backbeat"));
    const reversed = [...chart.notes].reverse();
    const normalized = normalizeChart({ ...chart, notes: reversed });
    expect(normalized.notes.map((note) => note.timeSec)).toEqual(
      [...normalized.notes].map((note) => note.timeSec).sort((a, b) => a - b),
    );
    expect(normalized.notes[0]?.id).toBe(chart.notes[0]?.id);
  });

  it("normalizes tempo markers by deduplicating and dropping no-ops", () => {
    const normalized = normalizeBeatMap({
      bpm: 100,
      timeSignature: [4, 4],
      beats: [
        { timeSec: 4, bpm: 120 },
        { timeSec: 0, bpm: 100 },
        { timeSec: 8, bpm: 120 },
        { timeSec: 8, bpm: 130 },
      ],
    });
    expect(normalized.beats).toEqual([
      { timeSec: 4, bpm: 120 },
      { timeSec: 8, bpm: 130 },
    ]);
  });

  it("filters by pad without mutating the source chart", () => {
    const chart = getStarterGroove("pocket-backbeat");
    const filtered = filterChartByPad(chart, "snare");
    expect(filtered.notes.length).toBeGreaterThan(0);
    expect(filtered.notes.every((note) => note.pad === "snare")).toBe(true);
    expect(chart.notes.length).toBeGreaterThan(filtered.notes.length);
  });

  it("creates unique note ids", () => {
    const id = createNoteId([{ id: "kick-1000" }], 1, "kick");
    expect(id).not.toBe("kick-1000");
  });
});

describe("tempo math", () => {
  const constant = { bpm: 120, timeSignature: [4, 4] as [number, number], beats: [] };
  const changing = {
    bpm: 120,
    timeSignature: [4, 4] as [number, number],
    beats: [{ timeSec: 4, bpm: 60 }],
  };

  it("converts constant tempo beats and seconds", () => {
    expect(beatToSeconds(constant, 4)).toBeCloseTo(2, 9);
    expect(secondsToBeat(constant, 3)).toBeCloseTo(6, 9);
    expect(secondsToBeat(constant, -0.5)).toBeCloseTo(-1, 9);
  });

  it("integrates across a tempo change", () => {
    // 120 BPM for 4 s = 8 beats, then 60 BPM = 1 s per beat.
    expect(beatToSeconds(changing, 8)).toBeCloseTo(4, 9);
    expect(beatToSeconds(changing, 12)).toBeCloseTo(8, 9);
    expect(secondsToBeat(changing, 4)).toBeCloseTo(8, 9);
    expect(secondsToBeat(changing, 8)).toBeCloseTo(12, 9);
    const t = 7.25;
    expect(beatToSeconds(changing, secondsToBeat(changing, t))).toBeCloseTo(t, 9);
  });

  it("builds a beat grid with downbeats and bar numbers", () => {
    const grid = buildBeatGrid(constant, 4.1);
    expect(grid.length).toBe(9);
    expect(grid[0]).toMatchObject({ beatIndex: 0, barNumber: 1, isDownbeat: true });
    expect(grid[4]).toMatchObject({ beatIndex: 4, barNumber: 2, isDownbeat: true });
  });

  it("snaps straight and triplet grids correctly", () => {
    expect(snapTimeToGrid(constant, 0.74, "1/16")).toBeCloseTo(0.75, 9);
    expect(snapTimeToGrid(constant, 0.5, "1/8")).toBeCloseTo(0.5, 9);
    expect(snapTimeToGrid(constant, 0.22, "1/8T")).toBeCloseTo(0.166_666_7, 5);
    expect(snapTimeToGrid(constant, 1.01, "1/32")).toBeCloseTo(1, 9);
  });

  it("builds timeline grid lines with bar and subdivision kinds", () => {
    const lines = buildTimelineGrid(constant, 0, 4, "1/8");
    expect(lines.filter((line) => line.kind === "bar").length).toBe(3);
    expect(lines.some((line) => line.kind === "sub")).toBe(true);
    expect(lines.some((line) => line.kind === "beat")).toBe(true);
  });

  it("anchors the beat grid to tempo.originSec when a song starts later", () => {
    const shifted = { ...constant, originSec: 1.25 };
    expect(beatToSeconds(shifted, 0)).toBeCloseTo(1.25, 9);
    expect(beatToSeconds(shifted, 4)).toBeCloseTo(3.25, 9);
    expect(secondsToBeat(shifted, 1.25)).toBeCloseTo(0, 9);
    expect(secondsToBeat(shifted, 0)).toBeCloseTo(-2.5, 9);
    expect(beatToSeconds(shifted, secondsToBeat(shifted, 2.37))).toBeCloseTo(2.37, 9);

    const grid = buildBeatGrid(shifted, 5);
    expect(grid[0]).toMatchObject({ beatIndex: 0, timeSec: 1.25, barNumber: 1, isDownbeat: true });
    expect(grid[4]).toMatchObject({ beatIndex: 4, barNumber: 2, isDownbeat: true });
    expect(grid[4]?.timeSec).toBeCloseTo(3.25, 9);
    expect(grid[grid.length - 1]?.timeSec).toBeLessThanOrEqual(5);

    const lines = buildTimelineGrid(shifted, 0, 5, "1/4");
    expect(lines[0]?.timeSec).toBeCloseTo(1.25, 9);
    expect(lines[0]).toMatchObject({ kind: "bar", barNumber: 1 });
    expect(snapTimeToGrid(shifted, 1.9, "1/8")).toBeCloseTo(2, 9);
    expect(snapTimeToGrid(shifted, 0.2, "1/8")).toBeCloseTo(1.25, 9);
  });

  it("keeps beat integration continuous across a tempo change after the origin", () => {
    const shiftedChange = {
      bpm: 120,
      timeSignature: [4, 4] as [number, number],
      beats: [{ timeSec: 5, bpm: 60 }],
      originSec: 1,
    };
    // 1 s to 5 s at 120 BPM = 8 beats, then 60 BPM = 1 s per beat.
    expect(beatToSeconds(shiftedChange, 8)).toBeCloseTo(5, 9);
    expect(beatToSeconds(shiftedChange, 10)).toBeCloseTo(7, 9);
    expect(secondsToBeat(shiftedChange, 7)).toBeCloseTo(10, 9);
    expect(beatToSeconds(shiftedChange, secondsToBeat(shiftedChange, 6.3))).toBeCloseTo(6.3, 9);
  });

  it("accepts a non-negative originSec in the chart schema and rejects negative values", () => {
    const base = getStarterGroove("pocket-backbeat");
    const withOrigin = {
      ...structuredClone(base),
      tempo: { ...structuredClone(base.tempo), originSec: 0.75 },
    };
    const parsed = validateChart(withOrigin);
    expect(parsed.valid).toBe(true);
    expect(parsed.chart?.tempo.originSec).toBe(0.75);
    const negative = {
      ...structuredClone(base),
      tempo: { ...structuredClone(base.tempo), originSec: -0.1 },
    };
    expect(validateChart(negative).valid).toBe(false);
  });
});
