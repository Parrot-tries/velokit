import { describe, expect, it } from "vitest";
import { cloneStarterGroove, type VeloKitChart } from "@velokit/chart-schema";
import {
  estimateGridPhase,
  hasModelAutoChart,
  markModelAutoChart,
  mergeOnsetsIntoChart,
  phaseQuantizeOnsets,
  withEstimatedTempo,
  type TypedOnsetLike,
} from "@/engine/autoChartPost";

function onset(timeSec: number, pad: TypedOnsetLike["pad"], patch: Partial<TypedOnsetLike> = {}): TypedOnsetLike {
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

describe("estimateGridPhase", () => {
  it("returns zero when onsets already sit on the grid", () => {
    const stepSec = 0.125;
    const onsets = [0, 0.125, 0.25, 0.5, 1.0].map((t) => onset(t, "kick"));
    expect(estimateGridPhase(onsets, stepSec)).toBeCloseTo(0, 6);
  });

  it("recovers a constant offset wrapped into one step", () => {
    const stepSec = 0.125;
    const onsets = [0.02, 0.145, 0.27, 0.52, 1.02].map((t) => onset(t, "snare"));
    expect(estimateGridPhase(onsets, stepSec)).toBeCloseTo(0.02, 6);
  });

  it("ignores empty input and invalid step sizes", () => {
    expect(estimateGridPhase([], 0.125)).toBe(0);
    expect(estimateGridPhase([onset(1, "kick")], 0)).toBe(0);
  });
});

describe("phaseQuantizeOnsets", () => {
  it("snaps to a phase-shifted 16th grid instead of t = 0", () => {
    const bpm = 120; // 16th step = 0.125 s
    const onsets = [0.02, 0.145, 0.27, 0.52].map((t) => onset(t, "kick"));
    const snapped = phaseQuantizeOnsets(onsets, bpm, 4);
    expect(snapped.map((item) => item.timeSec)).toEqual([0.02, 0.145, 0.27, 0.52]);
  });

  it("keeps the strongest hit per grid slot and pad", () => {
    const onsets = [
      onset(0.12, "snare", { strength: 0.3 }),
      onset(0.13, "snare", { strength: 0.9 }),
      onset(0.13, "kick", { strength: 0.4 }),
    ];
    const snapped = phaseQuantizeOnsets(onsets, 120, 4);
    expect(snapped).toHaveLength(2);
    const snare = snapped.find((item) => item.pad === "snare");
    expect(snare?.strength).toBe(0.9);
    expect(snare?.timeSec).toBeGreaterThan(0.12);
    expect(snare?.timeSec).toBeLessThan(0.135);
    expect(snapped.find((item) => item.pad === "kick")?.timeSec).toBeCloseTo(
      snare?.timeSec ?? 0,
      9,
    );
  });

  it("drops onsets past the supplied maximum time", () => {
    const onsets = [onset(0.0, "kick"), onset(0.5, "snare"), onset(9.5, "hihat_closed")];
    const snapped = phaseQuantizeOnsets(onsets, 120, 4, 1.0);
    expect(snapped.map((item) => item.pad)).toEqual(["kick", "snare"]);
  });

  it("leaves onsets sorted when snapping is disabled", () => {
    const onsets = [onset(0.5, "kick"), onset(0.1, "snare")];
    const result = phaseQuantizeOnsets(onsets, 0, 4);
    expect(result.map((item) => item.pad)).toEqual(["snare", "kick"]);
  });
});

describe("mergeOnsetsIntoChart", () => {
  it("replaces notes and marks loud hits as accents", () => {
    const chart = localChart(10);
    const result = mergeOnsetsIntoChart(
      chart,
      [
        onset(0.5, "kick", { velocity: 0.95 }),
        onset(1.0, "snare", { velocity: 0.6 }),
      ],
      "replace",
    );
    expect(result.error).toBeNull();
    expect(result.added).toBe(2);
    expect(result.chart?.notes).toHaveLength(2);
    expect(result.chart?.notes.find((note) => note.pad === "kick")?.accent).toBe(true);
    expect(result.chart?.notes.find((note) => note.pad === "snare")?.accent).toBeUndefined();
  });

  it("appends and skips hits that collide on the same pad", () => {
    const chart = localChart(10);
    const first = mergeOnsetsIntoChart(chart, [onset(1.0, "kick")], "replace").chart;
    expect(first).not.toBeNull();
    const second = mergeOnsetsIntoChart(
      first as VeloKitChart,
      [onset(1.01, "kick"), onset(1.01, "snare")],
      "append",
    );
    expect(second.added).toBe(1);
    expect(second.skipped).toBe(1);
    expect(second.chart?.notes).toHaveLength(2);
  });

  it("clamps hits to the chart duration and keeps ids unique", () => {
    const chart = localChart(2);
    const result = mergeOnsetsIntoChart(
      chart,
      [onset(1.5, "kick"), onset(5.0, "snare"), onset(1.6, "kick")],
      "replace",
    );
    expect(result.error).toBeNull();
    expect(result.chart?.notes.every((note) => note.timeSec <= 1.999)).toBe(true);
    const ids = new Set(result.chart?.notes.map((note) => note.id));
    expect(ids.size).toBe(result.chart?.notes.length);
  });

  it("returns an error instead of an invalid chart when onsets are not usable", () => {
    const chart = localChart(10);
    const result = mergeOnsetsIntoChart(chart, [onset(Number.NaN, "kick")], "replace");
    expect(result.error).toBeNull();
    expect(result.added).toBe(0);
    expect(result.chart?.notes).toHaveLength(0);
  });
});

describe("withEstimatedTempo", () => {
  it("adopts the estimate on a template chart and rounds to one decimal", () => {
    const chart = { ...localChart(30), tempo: { bpm: 100, timeSignature: [4, 4] as [number, number], beats: [] } };
    const updated = withEstimatedTempo(chart, 115.348);
    expect(updated.tempo.bpm).toBe(115.3);
    expect(updated.tempo.timeSignature).toEqual([4, 4]);
    expect(updated.notes).toEqual(chart.notes);
    expect(chart.tempo.bpm).toBe(100);
  });

  it("returns the same chart for missing or non-finite estimates", () => {
    const chart = localChart(30);
    expect(withEstimatedTempo(chart, null)).toBe(chart);
    expect(withEstimatedTempo(chart, Number.NaN)).toBe(chart);
  });

  it("returns the same chart when the estimate already matches", () => {
    const chart = { ...localChart(30), tempo: { bpm: 115.3, timeSignature: [4, 4] as [number, number], beats: [] } };
    expect(withEstimatedTempo(chart, 115.3)).toBe(chart);
  });

  it("clamps estimates into the schema tempo range", () => {
    const chart = localChart(30);
    expect(withEstimatedTempo(chart, 5).tempo.bpm).toBe(20);
    expect(withEstimatedTempo(chart, 900).tempo.bpm).toBe(400);
  });
});

describe("model auto-chart markers", () => {
  it("marks model-transcribed charts per chart id and treats legacy charts as unmarked", () => {
    const store = new Map<string, string>();
    const storage = {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => void store.set(key, value),
    };
    expect(hasModelAutoChart(storage, "yt-hTWKbfoikeg")).toBe(false);
    markModelAutoChart(storage, "yt-hTWKbfoikeg");
    expect(hasModelAutoChart(storage, "yt-hTWKbfoikeg")).toBe(true);
    expect(hasModelAutoChart(storage, "yt-other")).toBe(false);
  });

  it("survives storage failures without throwing", () => {
    const broken = {
      getItem: () => {
        throw new Error("blocked");
      },
      setItem: () => {
        throw new Error("quota");
      },
    };
    expect(() => markModelAutoChart(broken, "yt-x")).not.toThrow();
    expect(hasModelAutoChart(broken, "yt-x")).toBe(false);
  });
});
