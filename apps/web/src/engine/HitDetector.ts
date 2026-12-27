import {
  DRUM_PAD_IDS,
  PAD_REGISTRY,
  getBarIndexAtTime,
  type ChartNote,
  type DrumPadId,
  type VeloKitChart,
} from "@velokit/chart-schema";

export type TimingGrade = "perfect" | "great" | "good" | "miss";
export type HitGrade = Exclude<TimingGrade, "miss">;

export const TIMING_WINDOWS = {
  perfectMs: 35,
  greatMs: 75,
  goodMs: 120,
} as const;

export const JUDGMENT_WEIGHTS: Record<TimingGrade, number> = {
  perfect: 1,
  great: 0.75,
  good: 0.4,
  miss: 0,
};

export const JUDGMENT_POINTS: Record<TimingGrade, number> = {
  perfect: 1000,
  great: 750,
  good: 400,
  miss: 0,
};

export const TIMING_GRADES: readonly TimingGrade[] = ["perfect", "great", "good", "miss"];

export interface DetectorOffsets {
  audioOffsetMs: number;
  inputOffsetMs: number;
}

export interface NoteJudgmentEvent {
  kind: "note";
  noteId: string;
  pad: DrumPadId;
  hand: ChartNote["hand"];
  grade: TimingGrade;
  /** Positive means late/dragging, negative means early/rushing. Null for misses. */
  deltaMs: number | null;
  judgedAtSongTimeSec: number;
  barIndex: number;
  combo: number;
  maxCombo: number;
  velocity: number;
}

export interface StrayPressEvent {
  kind: "stray";
  pad: DrumPadId;
  judgedAtSongTimeSec: number;
}

export type DetectorEvent = NoteJudgmentEvent | StrayPressEvent;
export type DetectorListener = (event: DetectorEvent, summary: DetectorSummary) => void;

export interface PressResult {
  matched: boolean;
  event: DetectorEvent | null;
}

export interface PadStats {
  pad: DrumPadId;
  hits: number;
  misses: number;
  perfect: number;
  great: number;
  good: number;
  averageDeltaMs: number | null;
}

export interface BarStats {
  barIndex: number;
  barNumber: number;
  total: number;
  perfect: number;
  great: number;
  good: number;
  miss: number;
  accuracyPct: number;
  averageDeltaMs: number | null;
}

export interface DetectorSummary {
  score: number;
  accuracyPct: number;
  combo: number;
  maxCombo: number;
  counts: Record<TimingGrade, number>;
  judged: number;
  weightedPoints: number;
  totalNotes: number;
  averageDeltaMs: number | null;
  rushingMs: number | null;
  draggingMs: number | null;
  biasLabel: "rushing" | "dragging" | "on-time" | "no-hits";
  strayPresses: number;
  perPad: PadStats[];
  perBar: BarStats[];
}

type NoteStatus = "pending" | "hit" | "missed" | "skipped";

interface RuntimeNote {
  note: ChartNote;
  barIndex: number;
  status: NoteStatus;
  grade: TimingGrade | null;
  deltaMs: number | null;
}

interface MutableCounts {
  perfect: number;
  great: number;
  good: number;
  miss: number;
}

interface MutablePadStats {
  hits: number;
  misses: number;
  perfect: number;
  great: number;
  good: number;
  deltaSum: number;
  deltaCount: number;
}

interface MutableBarStats {
  total: number;
  perfect: number;
  great: number;
  good: number;
  miss: number;
  deltaSum: number;
  deltaCount: number;
}

/**
 * Deterministic, clock-injected hit matcher. The detector never reads wall clocks: callers
 * supply audio-context timestamps and the current song position, which keeps scoring
 * reproducible in tests and on the audio thread's timeline.
 */
export class HitDetector {
  private chart: VeloKitChart;
  private states: RuntimeNote[] = [];
  private cursor = 0;
  private offsets: DetectorOffsets;
  private listeners = new Set<DetectorListener>();

  private counts: MutableCounts = { perfect: 0, great: 0, good: 0, miss: 0 };
  private combo = 0;
  private maxCombo = 0;
  private strayPresses = 0;
  private deltaSum = 0;
  private deltaCount = 0;
  private rushSum = 0;
  private rushCount = 0;
  private dragSum = 0;
  private dragCount = 0;
  private padStats = new Map<DrumPadId, MutablePadStats>();
  private barStats = new Map<number, MutableBarStats>();

  constructor(chart: VeloKitChart, offsets: Partial<DetectorOffsets> = {}) {
    this.chart = chart;
    this.offsets = {
      audioOffsetMs: offsets.audioOffsetMs ?? 0,
      inputOffsetMs: offsets.inputOffsetMs ?? 0,
    };
    this.initializeChartState();
  }

  getChart(): VeloKitChart {
    return this.chart;
  }

  getOffsets(): DetectorOffsets {
    return { ...this.offsets };
  }

  setOffsets(offsets: Partial<DetectorOffsets>): void {
    this.offsets = { ...this.offsets, ...offsets };
  }

  /** Loads a chart (for example after changing the pad-focus filter) and resets all stats. */
  loadChart(chart: VeloKitChart, songTimeSec = 0): void {
    this.chart = chart;
    this.initializeChartState();
    this.resetAt(songTimeSec);
  }

  subscribe(listener: DetectorListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /**
   * Full reset starting at `songTimeSec`. Notes that are already more than one good-window
   * in the past are marked skipped instead of counted as misses, so mid-chart starts are
   * clean.
   */
  resetAt(songTimeSec: number): void {
    this.resetCounters();
    const graceSec = TIMING_WINDOWS.goodMs / 1000;
    for (const state of this.states) {
      state.status = state.note.timeSec < songTimeSec - graceSec ? "skipped" : "pending";
      state.grade = null;
      state.deltaMs = null;
    }
    this.recomputeCursorFrom(songTimeSec - graceSec);
  }

  /** Resets every note and counter from the beginning of the chart. */
  reset(): void {
    this.resetAt(0);
  }

  /**
   * Re-arms notes inside an A-B loop range after a wrap. Cumulative counters are kept,
   * the active combo breaks, and the cursor moves to the first note in the range.
   */
  resetRange(startSec: number, endSec: number): void {
    const lower = Math.min(startSec, endSec);
    const upper = Math.max(startSec, endSec);
    for (const state of this.states) {
      if (state.note.timeSec >= lower - 1e-6 && state.note.timeSec <= upper + 1e-6) {
        state.status = "pending";
        state.grade = null;
        state.deltaMs = null;
      } else if (state.note.timeSec < lower - 1e-6 && state.status === "pending") {
        state.status = "skipped";
      }
    }
    this.combo = 0;
    this.recomputeCursorFrom(lower - 1e-6);
  }

  /** Finds the best pending note for a press, or records a stray press. */
  press(
    pad: DrumPadId,
    pressCtxTimeSec: number,
    currentSongTimeSec: number,
    velocity = 0.85,
  ): PressResult {
    const effectivePressSec = effectivePressTime(pressCtxTimeSec, this.offsets);
    const goodSec = TIMING_WINDOWS.goodMs / 1000;
    let bestIndex = -1;
    let bestAbsDelta = Number.POSITIVE_INFINITY;
    let bestDelta = 0;

    for (let index = this.cursor; index < this.states.length; index += 1) {
      const state = this.states[index];
      if (!state) continue;
      if (state.note.timeSec > effectivePressSec + goodSec + 1e-9) break;
      if (state.status !== "pending" || state.note.pad !== pad) continue;
      const deltaMs = (effectivePressSec - state.note.timeSec) * 1000;
      const absDelta = Math.abs(deltaMs);
      if (absDelta > TIMING_WINDOWS.goodMs + 1e-9) continue;
      if (absDelta < bestAbsDelta - 1e-9) {
        bestAbsDelta = absDelta;
        bestIndex = index;
        bestDelta = deltaMs;
      } else if (Math.abs(absDelta - bestAbsDelta) <= 1e-9 && bestIndex >= 0) {
        const best = this.states[bestIndex];
        if (best && state.note.timeSec < best.note.timeSec) {
          bestIndex = index;
          bestDelta = deltaMs;
        }
      }
    }

    if (bestIndex < 0) {
      this.strayPresses += 1;
      const event: StrayPressEvent = {
        kind: "stray",
        pad,
        judgedAtSongTimeSec: currentSongTimeSec,
      };
      this.emit(event);
      return { matched: false, event };
    }

    const state = this.states[bestIndex];
    const graded = gradeForDelta(bestDelta);
    if (!state || graded === "miss") {
      return { matched: false, event: null };
    }
    const grade: HitGrade = graded;
    state.status = "hit";
    state.grade = grade;
    state.deltaMs = bestDelta;
    this.recordJudgment(state, grade, bestDelta);
    this.advanceCursor();
    const event = this.buildNoteEvent(state, grade, bestDelta, currentSongTimeSec, velocity);
    this.emit(event);
    return { matched: true, event };
  }

  /**
   * Auto-misses pending notes that are more than 120 ms past due. Returns the emitted miss
   * events and notifies subscribers.
   */
  advance(songTimeSec: number): NoteJudgmentEvent[] {
    const emitted: NoteJudgmentEvent[] = [];
    const goodSec = TIMING_WINDOWS.goodMs / 1000;
    this.advanceCursor();
    while (this.cursor < this.states.length) {
      const state = this.states[this.cursor];
      if (!state) break;
      if (state.status !== "pending") {
        this.cursor += 1;
        continue;
      }
      if (songTimeSec - state.note.timeSec <= goodSec + 1e-9) break;
      state.status = "missed";
      state.grade = "miss";
      state.deltaMs = null;
      this.recordMiss(state);
      const event = this.buildNoteEvent(state, "miss", null, songTimeSec, 0);
      emitted.push(event);
      this.emit(event);
      this.cursor += 1;
    }
    return emitted;
  }

  getSummary(): DetectorSummary {
    const judged = this.counts.perfect + this.counts.great + this.counts.good + this.counts.miss;
    const weightedPoints =
      this.counts.perfect * JUDGMENT_WEIGHTS.perfect +
      this.counts.great * JUDGMENT_WEIGHTS.great +
      this.counts.good * JUDGMENT_WEIGHTS.good;
    const accuracyPct = judged > 0 ? (weightedPoints / judged) * 100 : 0;
    const averageDeltaMs = this.deltaCount > 0 ? this.deltaSum / this.deltaCount : null;
    const rushingMs = this.rushCount > 0 ? this.rushSum / this.rushCount : null;
    const draggingMs = this.dragCount > 0 ? this.dragSum / this.dragCount : null;
    let biasLabel: DetectorSummary["biasLabel"] = "no-hits";
    if (averageDeltaMs !== null) {
      if (averageDeltaMs < -8) biasLabel = "rushing";
      else if (averageDeltaMs > 8) biasLabel = "dragging";
      else biasLabel = "on-time";
    }

    const perPad: PadStats[] = DRUM_PAD_IDS.map((pad) => {
      const stats = this.padStats.get(pad);
      return {
        pad,
        hits: stats?.hits ?? 0,
        misses: stats?.misses ?? 0,
        perfect: stats?.perfect ?? 0,
        great: stats?.great ?? 0,
        good: stats?.good ?? 0,
        averageDeltaMs: stats && stats.deltaCount > 0 ? stats.deltaSum / stats.deltaCount : null,
      };
    });

    const perBar: BarStats[] = [...this.barStats.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([barIndex, stats]) => {
        const weighted = stats.perfect + stats.great * 0.75 + stats.good * 0.4;
        const barJudged = stats.perfect + stats.great + stats.good + stats.miss;
        return {
          barIndex,
          barNumber: barIndex + 1,
          total: stats.total,
          perfect: stats.perfect,
          great: stats.great,
          good: stats.good,
          miss: stats.miss,
          accuracyPct: barJudged > 0 ? (weighted / barJudged) * 100 : 0,
          averageDeltaMs: stats.deltaCount > 0 ? stats.deltaSum / stats.deltaCount : null,
        };
      });

    return {
      score: Math.round(
        this.counts.perfect * JUDGMENT_POINTS.perfect +
          this.counts.great * JUDGMENT_POINTS.great +
          this.counts.good * JUDGMENT_POINTS.good,
      ),
      accuracyPct,
      combo: this.combo,
      maxCombo: this.maxCombo,
      counts: { ...this.counts },
      judged,
      weightedPoints,
      totalNotes: this.states.length,
      averageDeltaMs,
      rushingMs,
      draggingMs,
      biasLabel,
      strayPresses: this.strayPresses,
      perPad,
      perBar,
    };
  }

  /** Number of notes currently armed (pending), useful for progress tests and UI. */
  countPending(): number {
    return this.states.reduce((total, state) => total + (state.status === "pending" ? 1 : 0), 0);
  }

  private initializeChartState(): void {
    const sorted = [...this.chart.notes].sort((a, b) => {
      if (a.timeSec !== b.timeSec) return a.timeSec - b.timeSec;
      return PAD_REGISTRY[a.pad].laneIndex - PAD_REGISTRY[b.pad].laneIndex;
    });
    this.states = sorted.map((note) => ({
      note,
      barIndex: getBarIndexAtTime(this.chart.tempo, note.timeSec),
      status: "pending" as NoteStatus,
      grade: null,
      deltaMs: null,
    }));

    this.padStats = new Map();
    for (const pad of DRUM_PAD_IDS) {
      this.padStats.set(pad, {
        hits: 0,
        misses: 0,
        perfect: 0,
        great: 0,
        good: 0,
        deltaSum: 0,
        deltaCount: 0,
      });
    }

    this.barStats = new Map();
    for (const state of this.states) {
      if (!this.barStats.has(state.barIndex)) {
        this.barStats.set(state.barIndex, {
          total: 0,
          perfect: 0,
          great: 0,
          good: 0,
          miss: 0,
          deltaSum: 0,
          deltaCount: 0,
        });
      }
      const bar = this.barStats.get(state.barIndex);
      if (bar) bar.total += 1;
    }
  }

  private resetCounters(): void {
    this.counts = { perfect: 0, great: 0, good: 0, miss: 0 };
    this.combo = 0;
    this.maxCombo = 0;
    this.strayPresses = 0;
    this.deltaSum = 0;
    this.deltaCount = 0;
    this.rushSum = 0;
    this.rushCount = 0;
    this.dragSum = 0;
    this.dragCount = 0;
    for (const stats of this.padStats.values()) {
      stats.hits = 0;
      stats.misses = 0;
      stats.perfect = 0;
      stats.great = 0;
      stats.good = 0;
      stats.deltaSum = 0;
      stats.deltaCount = 0;
    }
    for (const stats of this.barStats.values()) {
      stats.perfect = 0;
      stats.great = 0;
      stats.good = 0;
      stats.miss = 0;
      stats.deltaSum = 0;
      stats.deltaCount = 0;
    }
  }

  private recordJudgment(state: RuntimeNote, grade: HitGrade, deltaMs: number): void {
    this.counts[grade] += 1;
    this.combo += 1;
    this.maxCombo = Math.max(this.maxCombo, this.combo);

    this.deltaSum += deltaMs;
    this.deltaCount += 1;
    if (deltaMs < 0) {
      this.rushSum += deltaMs;
      this.rushCount += 1;
    } else if (deltaMs > 0) {
      this.dragSum += deltaMs;
      this.dragCount += 1;
    }

    const pad = this.padStats.get(state.note.pad);
    if (pad) {
      pad.hits += 1;
      pad[grade] += 1;
      pad.deltaSum += deltaMs;
      pad.deltaCount += 1;
    }
    const bar = this.barStats.get(state.barIndex);
    if (bar) {
      bar[grade] += 1;
      bar.deltaSum += deltaMs;
      bar.deltaCount += 1;
    }
  }

  private recordMiss(state: RuntimeNote): void {
    this.counts.miss += 1;
    this.combo = 0;
    const pad = this.padStats.get(state.note.pad);
    if (pad) pad.misses += 1;
    const bar = this.barStats.get(state.barIndex);
    if (bar) bar.miss += 1;
  }

  private buildNoteEvent(
    state: RuntimeNote,
    grade: TimingGrade,
    deltaMs: number | null,
    judgedAtSongTimeSec: number,
    velocity: number,
  ): NoteJudgmentEvent {
    return {
      kind: "note",
      noteId: state.note.id,
      pad: state.note.pad,
      hand: state.note.hand,
      grade,
      deltaMs,
      judgedAtSongTimeSec,
      barIndex: state.barIndex,
      combo: this.combo,
      maxCombo: this.maxCombo,
      velocity,
    };
  }

  private emit(event: DetectorEvent): void {
    if (this.listeners.size === 0) return;
    const summary = this.getSummary();
    for (const listener of this.listeners) {
      listener(event, summary);
    }
  }

  private advanceCursor(): void {
    while (this.cursor < this.states.length) {
      const state = this.states[this.cursor];
      if (!state || state.status === "pending") break;
      this.cursor += 1;
    }
  }

  private recomputeCursorFrom(minTimeSec: number): void {
    let index = 0;
    while (index < this.states.length) {
      const state = this.states[index];
      if (!state) break;
      if (state.status === "pending" && state.note.timeSec >= minTimeSec - 1e-6) break;
      if (state.status === "pending") {
        state.status = "skipped";
      }
      index += 1;
    }
    this.cursor = index;
    this.advanceCursor();
  }
}

/** Maps a signed delta in ms to a timing grade using the VeloKit windows. */
export function gradeForDelta(deltaMs: number): TimingGrade {
  const absolute = Math.abs(deltaMs);
  if (absolute <= TIMING_WINDOWS.perfectMs) return "perfect";
  if (absolute <= TIMING_WINDOWS.greatMs) return "great";
  if (absolute <= TIMING_WINDOWS.goodMs) return "good";
  return "miss";
}

/**
 * Effective press time on the chart timeline:
 * `pressCtxTime - (inputOffsetMs + audioOffsetMs) / 1000`.
 */
export function effectivePressTime(
  pressCtxTimeSec: number,
  offsets: Partial<DetectorOffsets>,
): number {
  return (
    pressCtxTimeSec -
    ((offsets.inputOffsetMs ?? 0) + (offsets.audioOffsetMs ?? 0)) / 1000
  );
}

/** Signed timing delta in milliseconds for a press aimed at a note. */
export function timingDeltaMs(
  pressCtxTimeSec: number,
  noteTimeSec: number,
  offsets: Partial<DetectorOffsets>,
): number {
  return (effectivePressTime(pressCtxTimeSec, offsets) - noteTimeSec) * 1000;
}

export function createEmptySummary(totalNotes = 0): DetectorSummary {
  const perPad: PadStats[] = DRUM_PAD_IDS.map((pad) => ({
    pad,
    hits: 0,
    misses: 0,
    perfect: 0,
    great: 0,
    good: 0,
    averageDeltaMs: null,
  }));
  return {
    score: 0,
    accuracyPct: 0,
    combo: 0,
    maxCombo: 0,
    counts: { perfect: 0, great: 0, good: 0, miss: 0 },
    judged: 0,
    weightedPoints: 0,
    totalNotes,
    averageDeltaMs: null,
    rushingMs: null,
    draggingMs: null,
    biasLabel: "no-hits",
    strayPresses: 0,
    perPad,
    perBar: [],
  };
}
