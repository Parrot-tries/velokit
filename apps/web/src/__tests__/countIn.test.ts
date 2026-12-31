import { describe, expect, it } from "vitest";
import { buildCountInPlan } from "@/audio/countIn";

describe("buildCountInPlan", () => {
  it("runs four full beats before song start when the grid starts at zero", () => {
    const plan = buildCountInPlan({ bpm: 120 }, 4);
    expect(plan.beatSec).toBeCloseTo(0.5, 9);
    expect(plan.clickOffsetsSec).toEqual([0, 0.5, 1, 1.5]);
    expect(plan.durationSec).toBeCloseTo(2, 9);
  });

  it("places up to one bar of count-in before a shifted song grid", () => {
    const bpm = 115.35;
    const beat = 60 / bpm;
    const origin = 1.392;
    const plan = buildCountInPlan({ bpm, originSec: origin }, 4);
    const firstSongTime = origin - (Math.floor(origin / beat + 1e-9) + 4) * beat;
    expect(plan.durationSec).toBeCloseTo(-firstSongTime, 9);
    expect(plan.durationSec).toBeGreaterThan(3 * beat);
    expect(plan.durationSec).toBeLessThan(4 * beat);
    expect(plan.clickOffsetsSec).toHaveLength(4);
    expect(plan.clickOffsetsSec[3]).toBeCloseTo(3 * beat, 9);
    // The gap from the last click to song start equals the first pickup beat.
    const gapToSongStart = plan.durationSec - (plan.clickOffsetsSec[3] ?? 0);
    expect(gapToSongStart).toBeGreaterThan(0);
    expect(gapToSongStart).toBeLessThanOrEqual(beat + 1e-9);
  });

  it("keeps clicks on the lattice when the origin sits on an exact beat", () => {
    const bpm = 100;
    const beat = 60 / bpm;
    const onBeat = buildCountInPlan({ bpm, originSec: 2 * beat }, 4);
    expect(onBeat.durationSec).toBeCloseTo(4 * beat, 9);
    const onZero = buildCountInPlan({ bpm, originSec: 0 }, 4);
    expect(onBeat.durationSec).toBeCloseTo(onZero.durationSec, 9);
  });

  it("scales click spacing and lead time with practice speed", () => {
    const full = buildCountInPlan({ bpm: 120, originSec: 0.3 }, 4, 1);
    const slow = buildCountInPlan({ bpm: 120, originSec: 0.3 }, 4, 0.5);
    expect(slow.beatSec).toBeCloseTo(full.beatSec * 2, 9);
    expect(slow.durationSec).toBeCloseTo(full.durationSec * 2, 9);
  });

  it("returns an empty plan when the count-in is disabled", () => {
    expect(buildCountInPlan({ bpm: 120 }, 0)).toEqual({
      clickOffsetsSec: [],
      durationSec: 0,
      beatSec: 0.5,
    });
  });
});
