import { PAD_REGISTRY } from "@velokit/chart-schema";
import {
  STRUM_WINDOW_SEC,
  formatPartTime,
  type SongPart,
  type StrumGroup,
} from "./songParts";

export type CoachTone = "ready" | "countin" | "waiting" | "now" | "paused" | "done" | "empty";

export interface CoachInput {
  groups: readonly StrumGroup[];
  parts: readonly SongPart[];
  songTimeSec: number;
  transportState: "stopped" | "playing" | "paused";
  countInActive: boolean;
  countInBeatsRemaining: number;
  countInBeatsTotal: number;
  countInEnabled: boolean;
}

export interface CoachView {
  tone: CoachTone;
  headline: string;
  detail: string;
  /** Seconds until the next block (negative once it has reached the line), when relevant. */
  deltaSec: number | null;
  groupIndex: number | null;
  partLabel: string | null;
}

/** Human names for the drums in one chord block, e.g. "Kick + Closed Hi-Hat". */
export function describeGroup(group: StrumGroup): string {
  return group.notes.map((note) => PAD_REGISTRY[note.pad].label).join(" + ");
}

/** Index of the first block that has not been passed by the ±120 ms strum window. */
export function findActiveBlockIndex(groups: readonly StrumGroup[], songTimeSec: number): number {
  const floor = songTimeSec - STRUM_WINDOW_SEC;
  let low = 0;
  let high = groups.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    const group = groups[mid];
    if (group && group.timeSec < floor) low = mid + 1;
    else high = mid;
  }
  return low < groups.length ? low : -1;
}

export function findPartAt(parts: readonly SongPart[], timeSec: number): SongPart | null {
  for (const part of parts) {
    if (timeSec >= part.startSec && timeSec < part.endSec) return part;
  }
  return parts.length > 0 ? (parts[parts.length - 1] ?? null) : null;
}

export function formatPartChip(part: SongPart | null): string {
  if (!part) return "";
  return `${part.label} · Bars ${part.startBar}–${part.endBar} · ${part.role}`;
}

/**
 * Turns transport state and the upcoming strum blocks into one plain-language instruction.
 * Pure so the same wording is unit-tested and the UI can paint it every frame without
 * re-rendering React.
 */
export function buildCoachView(input: CoachInput): CoachView {
  const groups = input.groups;
  const time = Number.isFinite(input.songTimeSec) ? Math.max(0, input.songTimeSec) : 0;
  const first = groups[0];
  const part = findPartAt(input.parts, time);
  const partLabel = part ? formatPartChip(part) : null;

  if (!first) {
    return {
      tone: "empty",
      headline: "No drum hits in this chart yet",
      detail: "Open Studio to add hits, or pick a different song above.",
      deltaSec: null,
      groupIndex: null,
      partLabel,
    };
  }

  if (input.transportState === "playing" && input.countInActive) {
    const beats = Math.max(0, Math.round(input.countInBeatsRemaining));
    const total = Math.max(0, Math.round(input.countInBeatsTotal));
    return {
      tone: "countin",
      headline: `Count-in · ${beats} of ${total}`,
      detail: `Get your hands ready. The first block is ${describeGroup(first)}.`,
      deltaSec: null,
      groupIndex: 0,
      partLabel,
    };
  }

  if (input.transportState === "paused") {
    const index = Math.max(0, findActiveBlockIndex(groups, time));
    const upcoming = groups[index] ?? first;
    return {
      tone: "paused",
      headline: "Paused",
      detail: `Press Enter or Play to keep going. Next block: ${describeGroup(upcoming)} at ${formatPartTime(upcoming.timeSec)}.`,
      deltaSec: null,
      groupIndex: groups[index] ? index : null,
      partLabel,
    };
  }

  if (input.transportState !== "playing") {
    const countCopy = input.countInEnabled
      ? "You'll hear four count-in clicks, then the first block arrives."
      : "The first block arrives as soon as you press Play.";
    return {
      tone: "ready",
      headline: "Press Space or Enter to start",
      detail: `Then press Space when a block reaches the amber line. First up: ${describeGroup(first)} at ${formatPartTime(first.timeSec)}. ${countCopy}`,
      deltaSec: null,
      groupIndex: 0,
      partLabel,
    };
  }

  const index = findActiveBlockIndex(groups, time);
  const group = index >= 0 ? groups[index] : undefined;
  if (!group) {
    return {
      tone: "done",
      headline: "That's the end of the song",
      detail: "Nice run. Press Play to go again, or loop one part in the Song map below.",
      deltaSec: null,
      groupIndex: null,
      partLabel,
    };
  }

  const deltaSec = group.timeSec - time;
  if (deltaSec <= STRUM_WINDOW_SEC) {
    return {
      tone: "now",
      headline: "STRUM NOW — press Space or tap the lane",
      detail: `${describeGroup(group)} · ${formatPartTime(group.timeSec)}`,
      deltaSec,
      groupIndex: index,
      partLabel,
    };
  }

  return {
    tone: "waiting",
    headline: `Next: ${describeGroup(group)}`,
    detail: `Press Space (or tap the lane) when the block reaches the amber line at ${formatPartTime(group.timeSec)}.`,
    deltaSec,
    groupIndex: index,
    partLabel,
  };
}
