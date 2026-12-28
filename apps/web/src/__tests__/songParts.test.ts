import { describe, expect, it } from "vitest";
import { STARTER_GROOVES, getStarterGroove, type ChartNote } from "@velokit/chart-schema";
import {
  buildSongParts,
  buildStrumGroups,
  findStrumGroup,
  formatPartTime,
} from "@/lib/songParts";

function note(id: string, timeSec: number, pad: ChartNote["pad"], velocity = 0.8): ChartNote {
  return { id, timeSec, pad, hand: "ANY", velocity, accent: velocity >= 0.9 };
}

describe("formatPartTime", () => {
  it("formats whole-second timestamps as m:ss and clamps bad input", () => {
    expect(formatPartTime(0)).toBe("0:00");
    expect(formatPartTime(10.43)).toBe("0:10");
    expect(formatPartTime(125.9)).toBe("2:05");
    expect(formatPartTime(Number.NaN)).toBe("0:00");
    expect(formatPartTime(-4)).toBe("0:00");
  });
});

describe("buildStrumGroups", () => {
  it("merges simultaneous notes into one block and keeps sequential hits separate", () => {
    const groups = buildStrumGroups([
      note("a", 0, "kick", 0.94),
      note("b", 0.01, "hihat_closed", 0.5),
      note("c", 0.5, "hihat_closed", 0.4),
      note("d", 1.0, "kick", 0.8),
      note("e", 1.02, "snare", 0.95),
    ]);
    expect(groups).toHaveLength(3);
    expect(groups[0]?.timeSec).toBe(0);
    expect(groups[0]?.notes.map((item) => item.pad)).toEqual(["kick", "hihat_closed"]);
    expect(groups[0]?.leadPad).toBe("kick");
    expect(groups[0]?.accent).toBe(true);
    expect(groups[1]?.notes).toHaveLength(1);
    expect(groups[1]?.accent).toBe(false);
    expect(groups[2]?.notes.map((item) => item.pad)).toEqual(["kick", "snare"]);
    expect(groups[2]?.leadPad).toBe("snare");
  });

  it("sorts unsorted notes before grouping", () => {
    const groups = buildStrumGroups([
      note("late", 1, "snare"),
      note("early", 0, "kick"),
    ]);
    expect(groups.map((group) => group.timeSec)).toEqual([0, 1]);
  });
});

describe("findStrumGroup", () => {
  const groups = buildStrumGroups([
    note("a", 0, "kick"),
    note("b", 0.5, "snare"),
    note("c", 1.0, "kick"),
  ]);

  it("returns the closest group inside the snap window", () => {
    expect(findStrumGroup(groups, 0.52)).toBe(1);
    expect(findStrumGroup(groups, 0.1)).toBe(0);
    expect(findStrumGroup(groups, 0.98, 0.1)).toBe(2);
  });

  it("returns -1 when no block is near, so a stray press makes no drum noise", () => {
    expect(findStrumGroup(groups, 0.25, 0.1)).toBe(-1);
    expect(findStrumGroup([], 0)).toBe(-1);
  });
});

describe("buildSongParts", () => {
  it("splits Pocket Backbeat into two timestamped four-bar parts with per-drum grids", () => {
    const chart = getStarterGroove("pocket-backbeat");
    const parts = buildSongParts(chart);
    expect(parts).toHaveLength(2);
    expect(parts[0]?.label).toBe("Part 1");
    expect(parts[0]?.startBar).toBe(1);
    expect(parts[0]?.endBar).toBe(4);
    expect(parts[1]?.startBar).toBe(5);
    expect(parts[1]?.endBar).toBe(8);
    const barSec = (4 * 60) / 92;
    expect(parts[0]?.startSec).toBeCloseTo(0, 6);
    expect(parts[0]?.endSec).toBeCloseTo(4 * barSec, 6);
    expect(parts[1]?.startSec).toBeCloseTo(4 * barSec, 6);
    expect(parts[0]?.role).toBe("Opening groove");

    const first = parts[0];
    expect(first).toBeDefined();
    if (!first) return;
    const byPad = new Map(first.rows.map((row) => [row.pad, row]));
    expect(byPad.get("hihat_closed")?.count).toBe(32);
    expect(byPad.get("kick")?.count).toBe(11);
    expect(byPad.get("snare")?.count).toBe(14);
    expect(byPad.get("crash_left")?.count).toBe(1);

    const hat = byPad.get("hihat_closed");
    expect(hat?.bars).toHaveLength(4);
    for (const bar of hat?.bars ?? []) {
      expect(bar).toHaveLength(16);
      expect(bar).toBe("X.x.x.x.x.x.x.x.");
    }
    const kick = byPad.get("kick");
    expect(kick?.bars[0]).toBe("X.......X.......");
    expect(kick?.bars[1]).toBe("X.......X.x.....");
    expect(kick?.bars[3]).toBe("X.......X.x...x.");
    const snare = byPad.get("snare");
    expect(snare?.bars[0]).toBe("....X.......X...");
    expect(snare?.bars[1]).toBe("....X..x....X..x");
    expect(first.notes).toHaveLength(first.rows.reduce((sum, row) => sum + row.count, 0));
  });

  it("covers every note across all parts of every starter groove", () => {
    for (const groove of STARTER_GROOVES) {
      const parts = buildSongParts(groove);
      expect(parts.length, groove.id).toBeGreaterThanOrEqual(2);
      expect(parts[0]?.startSec, groove.id).toBe(0);
      const counted = parts.reduce(
        (sum, part) => sum + part.rows.reduce((rowSum, row) => rowSum + row.count, 0),
        0,
      );
      // Notes landing exactly on a part boundary stay with the later part; none are lost.
      expect(counted, groove.id).toBe(groove.notes.length);
      for (const part of parts) {
        expect(part.endSec, groove.id).toBeGreaterThan(part.startSec);
        expect(part.rows.length, groove.id).toBeGreaterThan(0);
        for (const row of part.rows) {
          expect(row.bars, groove.id).toHaveLength(part.barsInPart);
          for (const bar of row.bars) expect(bar, groove.id).toHaveLength(part.stepsPerBar);
        }
      }
    }
  });

  it("labels tom fills in the Linear Fill Study and uses the 12-step song boundary cap", () => {
    const chart = getStarterGroove("linear-fill-study");
    const parts = buildSongParts(chart);
    expect(parts.map((part) => part.role)).toContain("Tom fill");
    // 12 bars plus the final crash bar, split two bars at a time.
    expect(buildSongParts(chart, 2)).toHaveLength(7);
  });
});
