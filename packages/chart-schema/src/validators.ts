import { ChartSchema, formatChartIssues, parseChart } from "./schema";
import {
  MIN_SAME_PAD_GAP_SEC,
  PAD_REGISTRY,
  type ChartNote,
  type ChartTempo,
  type DrumPadId,
  type TempoChange,
  type VeloKitChart,
} from "./types";

export interface ValidationIssue {
  code: string;
  message: string;
  path: string;
}

export interface ValidationResult {
  valid: boolean;
  chart: VeloKitChart | null;
  errors: ValidationIssue[];
  normalized: boolean;
}

export interface NoteOverlap {
  firstId: string;
  secondId: string;
  pad: DrumPadId;
  gapSec: number;
  gapMs: number;
}

export interface BeatGridEntry {
  beatIndex: number;
  timeSec: number;
  barIndex: number;
  barNumber: number;
  beatInBar: number;
  isDownbeat: boolean;
  bpm: number;
}

export const SNAP_DIVISIONS = ["1/4", "1/8", "1/16", "1/32", "1/8T", "1/16T"] as const;
export type SnapDivision = (typeof SNAP_DIVISIONS)[number];

/** Beat length in quarter-note beats for each snap division. */
export const SNAP_BEAT_STEPS: Record<SnapDivision, number> = {
  "1/4": 1,
  "1/8": 0.5,
  "1/16": 0.25,
  "1/32": 0.125,
  "1/8T": 1 / 3,
  "1/16T": 1 / 6,
};

export function compareNotes(a: ChartNote, b: ChartNote): number {
  if (a.timeSec !== b.timeSec) return a.timeSec - b.timeSec;
  const laneDelta = PAD_REGISTRY[a.pad].laneIndex - PAD_REGISTRY[b.pad].laneIndex;
  if (laneDelta !== 0) return laneDelta;
  return a.id.localeCompare(b.id);
}

export function sortNotes(notes: readonly ChartNote[]): ChartNote[] {
  return [...notes].map((note) => ({ ...note })).sort(compareNotes);
}

export function findDuplicateNoteIds(notes: readonly Pick<ChartNote, "id">[]): string[] {
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  for (const note of notes) {
    if (seen.has(note.id)) duplicates.add(note.id);
    seen.add(note.id);
  }
  return [...duplicates].sort();
}

export function findOverlaps(
  notes: readonly ChartNote[],
  minGapSec: number = MIN_SAME_PAD_GAP_SEC,
): NoteOverlap[] {
  const sorted = [...notes].sort(compareNotes);
  const lastByPad = new Map<DrumPadId, ChartNote>();
  const overlaps: NoteOverlap[] = [];
  for (const note of sorted) {
    const previous = lastByPad.get(note.pad);
    if (previous) {
      const gapSec = note.timeSec - previous.timeSec;
      if (gapSec < minGapSec - 1e-9) {
        overlaps.push({
          firstId: previous.id,
          secondId: note.id,
          pad: note.pad,
          gapSec,
          gapMs: gapSec * 1000,
        });
      }
    }
    lastByPad.set(note.pad, note);
  }
  return overlaps;
}

/** Sort and deduplicate tempo changes, dropping no-op markers. */
export function normalizeBeatMap(tempo: ChartTempo): ChartTempo {
  const sorted = tempo.beats
    .map((beat) => ({ timeSec: Math.round(beat.timeSec * 1_000_000) / 1_000_000, bpm: beat.bpm }))
    .sort((a, b) => a.timeSec - b.timeSec);
  const deduped: TempoChange[] = [];
  for (const beat of sorted) {
    const last = deduped[deduped.length - 1];
    if (last && Math.abs(last.timeSec - beat.timeSec) < 1e-9) {
      deduped[deduped.length - 1] = beat;
    } else {
      deduped.push(beat);
    }
  }
  const beats: TempoChange[] = [];
  let effectiveBpm = tempo.bpm;
  for (const beat of deduped) {
    if (Math.abs(beat.bpm - effectiveBpm) < 1e-9) continue;
    beats.push(beat);
    effectiveBpm = beat.bpm;
  }
  return { ...tempo, beats };
}

/**
 * Parses, validates and canonicalizes a chart.
 * Throws a ZodError when the boundary payload is structurally invalid.
 */
export function normalizeChart(input: unknown): VeloKitChart {
  const parsed = parseChart(input);
  const canonical: VeloKitChart = {
    ...parsed,
    tempo: normalizeBeatMap(parsed.tempo),
    notes: sortNotes(parsed.notes),
  };
  return parseChart(canonical);
}

/** Boundary validator returning structured errors instead of throwing. */
export function validateChart(input: unknown): ValidationResult {
  const parsed = ChartSchema.safeParse(input);
  if (!parsed.success) {
    return {
      valid: false,
      chart: null,
      errors: formatChartIssues(parsed.error).map((issue) => ({
        code: issue.code.toUpperCase(),
        message: issue.message,
        path: issue.path,
      })),
      normalized: false,
    };
  }

  const errors: ValidationIssue[] = [];
  const chart = parsed.data;

  for (const id of findDuplicateNoteIds(chart.notes)) {
    errors.push({
      code: "DUPLICATE_NOTE_ID",
      message: `Duplicate note id '${id}'`,
      path: "notes",
    });
  }

  for (const overlap of findOverlaps(chart.notes)) {
    errors.push({
      code: "NOTE_OVERLAP",
      message:
        `Notes '${overlap.firstId}' and '${overlap.secondId}' on '${overlap.pad}' are ` +
        `${overlap.gapMs.toFixed(1)} ms apart`,
      path: "notes",
    });
  }

  if (errors.length > 0) {
    return { valid: false, chart: null, errors, normalized: false };
  }

  const canonical: VeloKitChart = {
    ...chart,
    tempo: normalizeBeatMap(chart.tempo),
    notes: sortNotes(chart.notes),
  };
  const canonicalParsed = ChartSchema.safeParse(canonical);
  if (!canonicalParsed.success) {
    return {
      valid: false,
      chart: null,
      errors: formatChartIssues(canonicalParsed.error).map((issue) => ({
        code: issue.code.toUpperCase(),
        message: issue.message,
        path: issue.path,
      })),
      normalized: false,
    };
  }

  const wasNormalized =
    JSON.stringify(canonical.notes) !== JSON.stringify(chart.notes) ||
    JSON.stringify(canonical.tempo) !== JSON.stringify(chart.tempo);

  return { valid: true, chart: canonicalParsed.data, errors: [], normalized: wasNormalized };
}

export function chartToJson(input: unknown): string {
  return `${JSON.stringify(normalizeChart(input), null, 2)}\n`;
}

/** BPM in effect at a chart-timeline position. */
export function getBpmAtTime(tempo: ChartTempo, timeSec: number): number {
  let bpm = tempo.bpm;
  for (const beat of tempo.beats) {
    if (beat.timeSec <= timeSec + 1e-9) bpm = beat.bpm;
    else break;
  }
  return bpm;
}

/** Converts a chart-timeline position (seconds) to quarter-note beats. */
export function secondsToBeat(tempo: ChartTempo, timeSec: number): number {
  const origin = Math.max(0, tempo.originSec ?? 0);
  const initialBpm = getBpmAtTime(tempo, origin);
  if (timeSec <= origin) return ((timeSec - origin) * initialBpm) / 60;

  let segmentTime = origin;
  let segmentBeat = 0;
  let segmentBpm = initialBpm;
  for (const beat of tempo.beats) {
    if (beat.timeSec <= origin + 1e-9) continue;
    if (beat.timeSec > timeSec) break;
    segmentBeat += ((beat.timeSec - segmentTime) * segmentBpm) / 60;
    segmentTime = beat.timeSec;
    segmentBpm = beat.bpm;
  }
  return segmentBeat + ((timeSec - segmentTime) * segmentBpm) / 60;
}

/** Converts quarter-note beats to chart-timeline seconds across tempo changes. */
export function beatToSeconds(tempo: ChartTempo, beatPosition: number): number {
  const origin = Math.max(0, tempo.originSec ?? 0);
  const initialBpm = getBpmAtTime(tempo, origin);
  if (beatPosition <= 0) return origin + (beatPosition * 60) / initialBpm;

  let segmentTime = origin;
  let segmentBeat = 0;
  let segmentBpm = initialBpm;
  for (const beat of tempo.beats) {
    if (beat.timeSec <= origin + 1e-9) continue;
    const markerBeat = segmentBeat + ((beat.timeSec - segmentTime) * segmentBpm) / 60;
    if (beatPosition <= markerBeat + 1e-12) {
      return segmentTime + ((beatPosition - segmentBeat) * 60) / segmentBpm;
    }
    segmentTime = beat.timeSec;
    segmentBeat = markerBeat;
    segmentBpm = beat.bpm;
  }
  return segmentTime + ((beatPosition - segmentBeat) * 60) / segmentBpm;
}

/** Beat/bar grid entries (quarter-note beats) covering [0, endSec). */
export function buildBeatGrid(tempo: ChartTempo, endSec: number): BeatGridEntry[] {
  if (!(endSec > 0)) return [];
  const endBeat = secondsToBeat(tempo, endSec);
  const beatCount = Math.max(0, Math.ceil(endBeat - 1e-9));
  const capped = Math.min(beatCount, 500_000);
  const numerator = Math.max(1, Math.floor(tempo.timeSignature[0]));
  const grid: BeatGridEntry[] = [];
  for (let beatIndex = 0; beatIndex < capped; beatIndex += 1) {
    const timeSec = beatToSeconds(tempo, beatIndex);
    if (timeSec > endSec + 1e-9) break;
    const barIndex = Math.floor(beatIndex / numerator);
    grid.push({
      beatIndex,
      timeSec,
      barIndex,
      barNumber: barIndex + 1,
      beatInBar: beatIndex % numerator,
      isDownbeat: beatIndex % numerator === 0,
      bpm: getBpmAtTime(tempo, timeSec),
    });
  }
  return grid;
}

export function subdivisionBeatStep(division: SnapDivision): number {
  return SNAP_BEAT_STEPS[division];
}

export function snapBeatToGrid(beatPosition: number, division: SnapDivision): number {
  const step = SNAP_BEAT_STEPS[division];
  return Math.round(beatPosition / step) * step;
}

export function snapTimeToGrid(
  tempo: ChartTempo,
  timeSec: number,
  division: SnapDivision,
): number {
  const beat = secondsToBeat(tempo, timeSec);
  return beatToSeconds(tempo, Math.max(0, snapBeatToGrid(beat, division)));
}

export function stepTimeByGrid(
  tempo: ChartTempo,
  timeSec: number,
  division: SnapDivision,
  direction: -1 | 1,
  multiplier = 1,
): number {
  const beat = secondsToBeat(tempo, timeSec);
  const step = SNAP_BEAT_STEPS[division] * multiplier * direction;
  return Math.max(0, beatToSeconds(tempo, beat + step));
}

export interface TimelineGridLine {
  timeSec: number;
  kind: "bar" | "beat" | "sub";
  barNumber: number | null;
  beat: number;
}

/**
 * Subdivision-aware grid lines for timeline rendering. Bar lines include bar numbers;
 * grid density stays bounded for very long charts.
 */
export function buildTimelineGrid(
  tempo: ChartTempo,
  startSec: number,
  endSec: number,
  division: SnapDivision,
  maxLines = 20_000,
): TimelineGridLine[] {
  if (!(endSec > startSec)) return [];
  const step = SNAP_BEAT_STEPS[division];
  const startBeat = secondsToBeat(tempo, Math.max(0, startSec));
  const endBeat = secondsToBeat(tempo, Math.max(0, endSec));
  const firstIndex = Math.max(0, Math.floor(startBeat / step + 1e-9));
  const lastIndex = Math.ceil(endBeat / step - 1e-9);
  const numerator = Math.max(1, Math.floor(tempo.timeSignature[0]));
  const stride = Math.max(1, Math.ceil((lastIndex - firstIndex + 1) / maxLines));
  const lines: TimelineGridLine[] = [];
  for (let index = firstIndex; index <= lastIndex; index += stride) {
    const beat = index * step;
    const timeSec = beatToSeconds(tempo, beat);
    if (timeSec < startSec - 1e-6 || timeSec > endSec + 1e-6) continue;
    const roundedBeat = Math.round(beat);
    const isWholeBeat = Math.abs(beat - roundedBeat) < 1e-6;
    const isBar = isWholeBeat && roundedBeat % numerator === 0;
    const barIndex = isBar ? Math.floor(roundedBeat / numerator) : null;
    lines.push({
      timeSec,
      kind: isBar ? "bar" : isWholeBeat ? "beat" : "sub",
      barNumber: barIndex === null ? null : barIndex + 1,
      beat,
    });
  }
  return lines;
}

/** Zero-based bar index containing timeSec. Time before beat 0 stays in bar 0. */
export function getBarIndexAtTime(tempo: ChartTempo, timeSec: number): number {
  const numerator = Math.max(1, Math.floor(tempo.timeSignature[0]));
  return Math.max(0, Math.floor(secondsToBeat(tempo, Math.max(0, timeSec)) / numerator));
}

export function getBarBounds(
  tempo: ChartTempo,
  barIndex: number,
): { startSec: number; endSec: number } {
  const numerator = Math.max(1, Math.floor(tempo.timeSignature[0]));
  return {
    startSec: beatToSeconds(tempo, barIndex * numerator),
    endSec: beatToSeconds(tempo, (barIndex + 1) * numerator),
  };
}

export function countBars(tempo: ChartTempo, durationSec: number): number {
  const numerator = Math.max(1, Math.floor(tempo.timeSignature[0]));
  return Math.max(1, Math.ceil(secondsToBeat(tempo, Math.max(0, durationSec)) / numerator));
}

export function filterChartByPad(chart: VeloKitChart, pad: DrumPadId | null): VeloKitChart {
  if (!pad) return chart;
  return { ...chart, notes: chart.notes.filter((note) => note.pad === pad) };
}

export function estimateChartDuration(
  notes: readonly Pick<ChartNote, "timeSec">[],
  bpm: number,
  trailingBars = 2,
): number {
  const lastNote = notes.reduce((max, note) => Math.max(max, note.timeSec), 0);
  return Math.max(2, lastNote + trailingBars * 4 * (60 / Math.max(1, bpm)));
}

export function isValidChart(input: unknown): input is VeloKitChart {
  return ChartSchema.safeParse(input).success;
}

/** Creates a collision-free note id for editor-created notes. */
export function createNoteId(
  existing: readonly Pick<ChartNote, "id">[],
  timeSec: number,
  pad: DrumPadId,
  seed = 0,
): string {
  const taken = new Set(existing.map((note) => note.id));
  const base = `${pad.replace(/_/g, "-")}-${Math.round(timeSec * 1000)}`;
  let id = seed > 0 ? `${base}-${seed}` : base;
  let suffix = 1;
  while (taken.has(id)) {
    id = `${base}-${seed + suffix}`;
    suffix += 1;
  }
  return id;
}
