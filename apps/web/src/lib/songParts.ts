import {
  DRUM_PAD_IDS,
  type ChartNote,
  type DrumPadId,
  type VeloKitChart,
} from "@velokit/chart-schema";

/** Notes closer than this belong to the same strummed chord. */
export const STRUM_MERGE_SEC = 0.048;
/** How far from the strum line a press still snaps to the closest chord block. */
export const STRUM_WINDOW_SEC = 0.12;
const STEPS_PER_BEAT = 4;
const MAX_PART_BARS = 64;

export interface StrumGroup {
  /** Time of the first note in the chord. */
  timeSec: number;
  notes: ChartNote[];
  accent: boolean;
  /** Highest-velocity pad, used for pulse colour when the group is struck. */
  leadPad: DrumPadId;
}

export interface PartDrumRow {
  pad: DrumPadId;
  count: number;
  /** One string per bar in the part, `.` rest, `x` hit, `X` accent. */
  bars: string[];
}

export interface SongPart {
  index: number;
  label: string;
  role: string;
  startBar: number;
  endBar: number;
  startSec: number;
  endSec: number;
  notes: ChartNote[];
  rows: PartDrumRow[];
  stepsPerBar: number;
  barsInPart: number;
}

function clamp(value: number, minimum: number, maximum: number): number {
  return Math.min(maximum, Math.max(minimum, value));
}

export function formatPartTime(seconds: number): string {
  const safe = Number.isFinite(seconds) ? Math.max(0, seconds) : 0;
  const minutes = Math.floor(safe / 60);
  const rest = Math.floor(safe - minutes * 60);
  return `${minutes}:${String(rest).padStart(2, "0")}`;
}

/** Merges simultaneous notes (within 48 ms) into one strummable chord block. */
export function buildStrumGroups(
  notes: readonly ChartNote[],
  mergeSec: number = STRUM_MERGE_SEC,
): StrumGroup[] {
  const sorted = [...notes].sort((a, b) => a.timeSec - b.timeSec);
  const groups: StrumGroup[] = [];
  const windowSec = Math.max(0, mergeSec);
  for (const note of sorted) {
    const current = groups[groups.length - 1];
    if (current && note.timeSec - current.timeSec <= windowSec) {
      const previousLead = current.notes.find((item) => item.pad === current.leadPad);
      current.notes.push(note);
      if (note.accent || note.velocity >= 0.9) current.accent = true;
      if (!previousLead || note.velocity > previousLead.velocity) current.leadPad = note.pad;
      continue;
    }
    groups.push({
      timeSec: note.timeSec,
      notes: [note],
      accent: note.accent === true || note.velocity >= 0.9,
      leadPad: note.pad,
    });
  }
  return groups;
}

/** Index of the group closest to `songTime`, or -1 when none sits inside the window. */
export function findStrumGroup(
  groups: readonly StrumGroup[],
  songTime: number,
  windowSec: number = STRUM_WINDOW_SEC,
): number {
  if (groups.length === 0 || !Number.isFinite(songTime)) return -1;
  let low = 0;
  let high = groups.length - 1;
  while (low < high) {
    const mid = (low + high) >>> 1;
    const group = groups[mid];
    if (group && group.timeSec < songTime) low = mid + 1;
    else high = mid;
  }
  const candidates = [low - 1, low, low + 1].filter(
    (index) => index >= 0 && index < groups.length,
  );
  let bestIndex = -1;
  let bestDistance = Number.POSITIVE_INFINITY;
  for (const index of candidates) {
    const group = groups[index];
    if (!group) continue;
    const distance = Math.abs(group.timeSec - songTime);
    if (distance < bestDistance) {
      bestDistance = distance;
      bestIndex = index;
    }
  }
  return bestDistance <= windowSec ? bestIndex : -1;
}

function chooseBarsPerPart(totalBars: number): number {
  if (totalBars <= 16) return 4;
  if (totalBars <= 48) return 8;
  return Math.min(MAX_PART_BARS, Math.ceil(totalBars / 12 / 4) * 4);
}

function describeRole(
  rows: readonly PartDrumRow[],
  totalNotes: number,
  partIndex: number,
  partCount: number,
  previousRows: readonly PartDrumRow[] | undefined,
): string {
  const counts = new Map(rows.map((row) => [row.pad, row.count]));
  const tomHits =
    (counts.get("tom_high") ?? 0) + (counts.get("tom_mid") ?? 0) + (counts.get("tom_floor") ?? 0);
  if (totalNotes > 0 && tomHits / totalNotes >= 0.2) return "Tom fill";
  if (partIndex === 0) return "Opening groove";
  if (partIndex === partCount - 1) return "Ending";
  if (previousRows) {
    const hatsOf = (list: readonly PartDrumRow[]): number =>
      (list.find((row) => row.pad === "hihat_closed")?.count ?? 0) +
      (list.find((row) => row.pad === "hihat_open")?.count ?? 0) +
      (list.find((row) => row.pad === "ride")?.count ?? 0);
    const before = hatsOf(previousRows);
    const now = hatsOf(rows);
    if (before > 0 && Math.abs(now - before) / before > 0.22) return "Variation";
  }
  return "Main groove";
}

/**
 * Splits a chart into bar-aligned, timestamped parts and lays each drum across a
 * 16th-note (or time-signature equivalent) grid so every part shows exactly which drums
 * play, how often, and where.
 */
export function buildSongParts(chart: VeloKitChart, barsPerPartOverride?: number): SongPart[] {
  const bpm = clamp(chart.tempo.bpm, 20, 400);
  const beatsPerBar = Math.max(1, Math.round(chart.tempo.timeSignature[0] || 4));
  const stepsPerBar = beatsPerBar * STEPS_PER_BEAT;
  const secondsPerBeat = 60 / bpm;
  const secondsPerStep = secondsPerBeat / STEPS_PER_BEAT;
  const barDur = beatsPerBar * secondsPerBeat;
  const notes = [...chart.notes].sort((a, b) => a.timeSec - b.timeSec);
  const lastNoteTime = notes.length > 0 ? (notes[notes.length - 1]?.timeSec ?? 0) : 0;
  const totalBars = Math.max(
    1,
    Math.floor(lastNoteTime / barDur + 1e-6) + 1,
    Math.min(4, Math.ceil(chart.audio.durationSec / barDur)),
  );
  const barsPerPart = Math.max(
    1,
    Math.round(barsPerPartOverride ?? chooseBarsPerPart(totalBars)),
  );

  const parts: SongPart[] = [];
  let nextBar = 0;
  let noteCursor = 0;
  let partIndex = 0;
  let previousRows: PartDrumRow[] | undefined;

  while (nextBar < totalBars && partIndex < 64) {
    const startBar = nextBar;
    const endBar = Math.min(totalBars, startBar + barsPerPart);
    const barsInPart = endBar - startBar;
    const startSec = startBar * barDur;
    const endSec = Math.min(chart.audio.durationSec, endBar * barDur);
    const partNotes: ChartNote[] = [];
    // Part boundaries align with the end of each bar block, not the (possibly clamped) endSec.
    // A 1 µs tolerance sends boundary notes (bar 5 beat 1, etc.) to the part that starts there
    // even when float rounding puts them a few ulps before the bar line.
    const boundarySec = endBar * barDur;
    const boundaryTolerance = 1e-6;
    while (
      noteCursor < notes.length &&
      (notes[noteCursor]?.timeSec ?? Infinity) < boundarySec - boundaryTolerance
    ) {
      const note = notes[noteCursor];
      if (note && note.timeSec >= startSec - boundaryTolerance) partNotes.push(note);
      noteCursor += 1;
    }

    const grids = new Map<DrumPadId, string[][]>();
    const counts = new Map<DrumPadId, number>();
    const totalSteps = stepsPerBar * barsInPart;
    for (const note of partNotes) {
      const step = clamp(Math.round((note.timeSec - startSec) / secondsPerStep), 0, totalSteps - 1);
      if (totalSteps <= 0) continue;
      const bar = Math.floor(step / stepsPerBar);
      const cell = step - bar * stepsPerBar;
      let rows = grids.get(note.pad);
      if (!rows) {
        rows = Array.from({ length: barsInPart }, () =>
          Array.from({ length: stepsPerBar }, () => "."),
        );
        grids.set(note.pad, rows);
      }
      const row = rows[bar];
      if (row) {
        const strong = note.accent === true || note.velocity >= 0.9;
        if (strong) row[cell] = "X";
        else if (row[cell] !== "X") row[cell] = "x";
      }
      counts.set(note.pad, (counts.get(note.pad) ?? 0) + 1);
    }

    const rows: PartDrumRow[] = [];
    for (const pad of DRUM_PAD_IDS) {
      const raw = grids.get(pad);
      if (!raw) continue;
      rows.push({
        pad,
        count: counts.get(pad) ?? 0,
        bars: raw.map((bar) => bar.join("")),
      });
    }
    rows.sort((a, b) => {
      const countDiff = b.count - a.count;
      return countDiff !== 0 ? countDiff : DRUM_PAD_IDS.indexOf(a.pad) - DRUM_PAD_IDS.indexOf(b.pad);
    });

    const totalNotes = partNotes.length;
    const role = describeRole(rows, totalNotes, partIndex, Math.ceil(totalBars / barsPerPart), previousRows);
    parts.push({
      index: partIndex,
      label: `Part ${partIndex + 1}`,
      role,
      startBar: startBar + 1,
      endBar,
      startSec,
      endSec,
      notes: partNotes,
      rows,
      stepsPerBar,
      barsInPart,
    });
    previousRows = rows;
    nextBar = endBar;
    partIndex += 1;
  }
  return parts;
}
