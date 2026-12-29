import { describe, expect, it } from "vitest";
import { getStarterGroove } from "@velokit/chart-schema";
import {
  buildCoachView,
  describeGroup,
  findActiveBlockIndex,
  findPartAt,
  formatPartChip,
} from "@/lib/coach";
import { buildSongParts, buildStrumGroups, STRUM_MERGE_SEC, STRUM_WINDOW_SEC } from "@/lib/songParts";

const chart = getStarterGroove("pocket-backbeat");
const groups = buildStrumGroups(chart.notes);
const parts = buildSongParts(chart);

function view(overrides: Partial<Parameters<typeof buildCoachView>[0]> = {}) {
  return buildCoachView({
    groups,
    parts,
    songTimeSec: 0,
    transportState: "stopped",
    countInActive: false,
    countInBeatsRemaining: 0,
    countInBeatsTotal: 4,
    countInEnabled: true,
    ...overrides,
  });
}

describe("describeGroup", () => {
  it("names every drum in a chord in order", () => {
    const chord = groups.find((group) => group.notes.length > 1);
    expect(chord).toBeDefined();
    expect(describeGroup(chord!)).toMatch(/Kick \+ /);
  });
});

describe("findActiveBlockIndex", () => {
  it("skips blocks older than the strum window and returns the next one", () => {
    expect(findActiveBlockIndex(groups, -1)).toBe(0);
    const firstTime = groups[0]?.timeSec ?? 0;
    expect(findActiveBlockIndex(groups, firstTime + STRUM_WINDOW_SEC + 0.01)).toBe(1);
    expect(findActiveBlockIndex(groups, 10_000)).toBe(-1);
    expect(findActiveBlockIndex([], 0)).toBe(-1);
  });
});

describe("part helpers", () => {
  it("finds the part covering a timestamp and formats its chip label", () => {
    const first = parts[0]!;
    expect(findPartAt(parts, 0)?.index).toBe(0);
    expect(findPartAt(parts, first.endSec - 0.01)?.index).toBe(0);
    expect(findPartAt(parts, first.endSec)?.index).toBe(1);
    expect(findPartAt(parts, 99_999)?.index).toBe(parts.length - 1);
    expect(findPartAt([], 0)).toBeNull();
    expect(formatPartChip(first)).toBe(`Part 1 · Bars 1–4 · ${first.role}`);
    expect(formatPartChip(null)).toBe("");
  });
});

describe("buildCoachView", () => {
  it("tells the player to press Play with the first block named", () => {
    const ready = view();
    expect(ready.tone).toBe("ready");
    expect(ready.headline).toBe("Press Space or Enter to start");
    expect(ready.detail).toContain(describeGroup(groups[0]!));
    expect(ready.detail).toMatch(/four count-in clicks/i);
    expect(ready.partLabel).toContain("Part 1");
    expect(view({ countInEnabled: false }).detail).toMatch(/as soon as you press Play/i);
  });

  it("counts in when playback is in the lead-in", () => {
    const counting = view({
      transportState: "playing",
      countInActive: true,
      countInBeatsRemaining: 3,
      countInBeatsTotal: 4,
    });
    expect(counting).toMatchObject({ tone: "countin", headline: "Count-in · 3 of 4" });
    expect(counting.detail).toMatch(/first block is/i);
  });

  it("coaches the upcoming block, then says STRUM NOW inside the window", () => {
    const target = groups[5]!;
    // After the previous block's strum window closes, the coach points at the next one.
    const waiting = view({ transportState: "playing", songTimeSec: target.timeSec - 0.2 });
    expect(waiting.tone).toBe("waiting");
    expect(waiting.headline).toBe(`Next: ${describeGroup(target)}`);
    expect(waiting.deltaSec).toBeCloseTo(0.2, 6);
    expect(waiting.groupIndex).toBe(5);

    const now = view({ transportState: "playing", songTimeSec: target.timeSec - 0.05 });
    expect(now.tone).toBe("now");
    expect(now.headline).toMatch(/STRUM NOW/);
    expect(now.detail).toContain(describeGroup(target));
    expect(now.deltaSec).toBeCloseTo(0.05, 6);
    // Inside the window after the hit line it still reads STRUM NOW briefly.
    expect(view({ transportState: "playing", songTimeSec: target.timeSec + 0.05 }).tone).toBe("now");
  });

  it("handles paused, finished and empty charts", () => {
    const paused = view({ transportState: "paused", songTimeSec: 3 });
    expect(paused.tone).toBe("paused");
    expect(paused.headline).toBe("Paused");

    const done = view({ transportState: "playing", songTimeSec: 99_999 });
    expect(done.tone).toBe("done");
    expect(done.headline).toMatch(/end of the song/i);

    const empty = view({ groups: [], parts: [], transportState: "playing" });
    expect(empty.tone).toBe("empty");
    expect(empty.detail).toMatch(/Studio/);
    expect(STRUM_MERGE_SEC).toBeGreaterThan(0);
  });
});
