import type { ChartTempo } from "@velokit/chart-schema";

export interface CountInPlan {
  /** Click start times in seconds from the lead-in start, spaced one beat apart. */
  clickOffsetsSec: number[];
  /** Time from the first click until song time zero (audio and chart start). */
  durationSec: number;
  /** Practice-speed beat length in seconds. */
  beatSec: number;
}

/**
 * Places the count-in clicks on the chart's real beat lattice. The clicks are
 * the last `beats` lattice positions before song time zero, so the count-in
 * flows straight into the in-song metronome (including pickup beats before bar
 * 1 when tempo.originSec is later than the start of the audio).
 */
export function buildCountInPlan(
  tempo: Pick<ChartTempo, "bpm" | "originSec">,
  beats: number,
  playbackRate = 1,
): CountInPlan {
  const bpm = Math.min(400, Math.max(20, Number.isFinite(tempo.bpm) ? tempo.bpm : 100));
  const rate = Number.isFinite(playbackRate) && playbackRate > 0 ? playbackRate : 1;
  const total = Math.max(0, Math.round(Number.isFinite(beats) ? beats : 0));
  const songBeatSec = 60 / bpm;
  const beatSec = songBeatSec / rate;
  if (total === 0) return { clickOffsetsSec: [], durationSec: 0, beatSec };

  const originSec = Math.max(0, Number.isFinite(tempo.originSec) ? (tempo.originSec ?? 0) : 0);
  const lastPreZeroBeat = -Math.floor(originSec / songBeatSec + 1e-9) - 1;
  const firstBeatIndex = lastPreZeroBeat - total + 1;
  const firstSongTime = originSec + firstBeatIndex * songBeatSec;
  const durationSec = Math.max(0, -firstSongTime / rate);
  const clickOffsetsSec: number[] = [];
  for (let index = 0; index < total; index += 1) {
    clickOffsetsSec.push(index * beatSec);
  }
  return { clickOffsetsSec, durationSec, beatSec };
}
