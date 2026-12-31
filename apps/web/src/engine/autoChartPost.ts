import {
  MAX_BPM,
  MIN_BPM,
  MIN_SAME_PAD_GAP_SEC,
  createNoteId,
  validateChart,
  type DrumPadId,
  type VeloKitChart,
} from "@velokit/chart-schema";
import { estimateDownbeatOrigin } from "@/engine/drumModel";

/**
 * Pure post-processing for auto-chart results. Kept out of the worker so the
 * same logic can be unit-tested and applied to both the Rust WASM and the
 * TypeScript fallback detectors.
 */
export interface OnsetLike {
  timeSec: number;
  pad: string;
  velocity: number;
  strength: number;
}

export interface TypedOnsetLike extends OnsetLike {
  pad: DrumPadId;
}

/**
 * Weighted circular mean of onset positions inside one grid step. Returns an
 * offset in [0, stepSec) that describes where the beat grid actually sits in
 * the audio instead of assuming the first onset lands on t = 0.
 */
export function estimateGridPhase(
  onsets: readonly OnsetLike[],
  stepSec: number,
): number {
  if (!(stepSec > 0) || onsets.length === 0) return 0;
  let sumCos = 0;
  let sumSin = 0;
  for (const onset of onsets) {
    if (!Number.isFinite(onset.timeSec)) continue;
    const weight = Math.max(0.05, Math.min(2, onset.strength || onset.velocity || 0.5));
    const wrapped = ((onset.timeSec % stepSec) + stepSec) % stepSec;
    const angle = (2 * Math.PI * wrapped) / stepSec;
    sumCos += Math.cos(angle) * weight;
    sumSin += Math.sin(angle) * weight;
  }
  if (Math.abs(sumCos) < 1e-9 && Math.abs(sumSin) < 1e-9) return 0;
  let angle = Math.atan2(sumSin, sumCos);
  if (angle < 0) angle += 2 * Math.PI;
  const phase = (angle / (2 * Math.PI)) * stepSec;
  return phase >= stepSec ? 0 : phase;
}

/**
 * Snaps onsets to the nearest grid slot offset by the estimated phase. Slots
 * that collide on the same pad keep the strongest hit. Times never go below 0
 * or above maxTimeSec when supplied.
 */
export function phaseQuantizeOnsets<T extends OnsetLike>(
  onsets: readonly T[],
  bpm: number,
  stepsPerBeat: number,
  maxTimeSec?: number,
): T[] {
  const sorted = [...onsets].sort((a, b) => a.timeSec - b.timeSec);
  if (!(bpm > 0) || !(stepsPerBeat > 0)) return sorted;
  const stepSec = 60 / bpm / stepsPerBeat;
  if (!Number.isFinite(stepSec) || stepSec <= 0) return sorted;
  const phase = estimateGridPhase(sorted, stepSec);
  const slots = new Map<string, T>();
  for (const onset of sorted) {
    if (!Number.isFinite(onset.timeSec)) continue;
    const rawIndex = Math.round((onset.timeSec - phase) / stepSec);
    let snappedTime = phase + rawIndex * stepSec;
    if (snappedTime < 0) snappedTime = 0;
    if (maxTimeSec !== undefined && Number.isFinite(maxTimeSec)) {
      if (snappedTime > maxTimeSec) continue;
    }
    const gridIndex = Math.round((snappedTime - phase) / stepSec);
    const key = `${gridIndex}:${onset.pad}`;
    const snapped: T = {
      ...onset,
      timeSec: Math.round(snappedTime * 1_000_000) / 1_000_000,
    };
    const existing = slots.get(key);
    if (!existing || snapped.strength > existing.strength) slots.set(key, snapped);
  }
  return [...slots.values()].sort(
    (a, b) => a.timeSec - b.timeSec || a.pad.localeCompare(b.pad),
  );
}

const MODEL_MARKER_PREFIX = "velokit:auto-chart-model:";

/**
 * Records that a saved chart's notes came from the Dettato drum model. The
 * Studio import path checks this marker so charts saved by the old
 * spectral-flux detector are re-transcribed from the cached audio instead of
 * being reopened with stale, inaccurate notes.
 */
export function markModelAutoChart(
  storage: { setItem(key: string, value: string): void },
  chartId: string,
): void {
  try {
    storage.setItem(`${MODEL_MARKER_PREFIX}${chartId}`, "1");
  } catch {
    // Private browsing or a full quota must not break auto-chart application.
  }
}

export function hasModelAutoChart(
  storage: { getItem(key: string): string | null },
  chartId: string,
): boolean {
  try {
    return storage.getItem(`${MODEL_MARKER_PREFIX}${chartId}`) === "1";
  } catch {
    return false;
  }
}

export interface MergeOnsetsResult {
  chart: VeloKitChart | null;
  added: number;
  skipped: number;
  error: string | null;
}

/**
 * Applies detector hits to a chart, either replacing the note list or appending
 * to it. Hits are clamped to the chart duration and hits that would violate
 * the same-pad minimum gap are skipped.
 */
export function mergeOnsetsIntoChart(
  chart: VeloKitChart,
  onsets: readonly TypedOnsetLike[],
  mode: "replace" | "append",
): MergeOnsetsResult {
  const maxTime = Math.max(0, chart.audio.durationSec - 0.001);
  const notes = mode === "replace" ? [] : [...chart.notes];
  let added = 0;
  let skipped = 0;
  for (const onset of onsets) {
    if (!Number.isFinite(onset.timeSec)) continue;
    const timeSec =
      Math.round(Math.min(maxTime, Math.max(0, onset.timeSec)) * 1_000_000) / 1_000_000;
    const conflict = notes.some(
      (note) =>
        note.pad === onset.pad &&
        Math.abs(note.timeSec - timeSec) < MIN_SAME_PAD_GAP_SEC + 1e-9,
    );
    if (conflict) {
      skipped += 1;
      continue;
    }
    const velocity = Math.round(Math.min(1, Math.max(0.05, onset.velocity)) * 1000) / 1000;
    notes.push({
      id: createNoteId(notes, timeSec, onset.pad),
      timeSec,
      pad: onset.pad,
      hand: "ANY",
      velocity,
      ...(velocity >= 0.9 ? { accent: true } : {}),
    });
    added += 1;
  }
  const validated = validateChart({ ...chart, notes });
  if (!validated.valid || !validated.chart) {
    return {
      chart: null,
      added: 0,
      skipped,
      error: validated.errors[0]?.message ?? "The auto-chart hits could not be applied.",
    };
  }
  return { chart: validated.chart, added, skipped, error: null };
}

/**
 * Adopts the auto-chart tempo estimate when the operator left the BPM field at
 * 0 ("estimate from the detected hits") and, when supplied, anchors the beat
 * grid to the first downbeat of the recording. Without this the imported chart
 * kept the blank template's 100 BPM and a beat grid starting at t = 0, so
 * Play's bar lines, count-in and metronome ran at the wrong tempo and phase
 * for every song. Returns the same chart when nothing changes.
 */
export function withEstimatedTempo(
  chart: VeloKitChart,
  estimatedBpm: number | null | undefined,
  gridOriginSec?: number | null,
): VeloKitChart {
  let bpm = chart.tempo.bpm;
  if (typeof estimatedBpm === "number" && Number.isFinite(estimatedBpm)) {
    bpm = Math.round(Math.min(MAX_BPM, Math.max(MIN_BPM, estimatedBpm)) * 100) / 100;
  }
  let originSec = chart.tempo.originSec;
  if (typeof gridOriginSec === "number" && Number.isFinite(gridOriginSec) && gridOriginSec >= 0) {
    originSec = Math.round(gridOriginSec * 1000) / 1000;
  }
  const bpmChanged = Math.abs(bpm - chart.tempo.bpm) >= 1e-9;
  const originChanged = originSec !== chart.tempo.originSec;
  if (!bpmChanged && !originChanged) return chart;
  const validated = validateChart({
    ...chart,
    tempo: {
      ...chart.tempo,
      bpm,
      ...(originSec !== undefined ? { originSec } : {}),
    },
  });
  return validated.valid && validated.chart ? validated.chart : chart;
}

/**
 * Aligns an already-saved model chart's beat grid to its own notes when it
 * predates `tempo.originSec`. The BPM and notes are left untouched; returns
 * the same chart when an origin exists or there are too few notes to fit one.
 */
export function withGridOriginFromNotes(chart: VeloKitChart): VeloKitChart {
  if (chart.tempo.originSec !== undefined || chart.notes.length < 8) return chart;
  const raw = estimateDownbeatOrigin(chart.notes, chart.tempo.bpm);
  if (!Number.isFinite(raw)) return chart;
  const originSec = Math.round(raw * 1000) / 1000;
  const validated = validateChart({ ...chart, tempo: { ...chart.tempo, originSec } });
  return validated.valid && validated.chart ? validated.chart : chart;
}
