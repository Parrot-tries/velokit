"use client";

import {
  forwardRef,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  type Ref,
} from "react";
import {
  DRUM_PAD_IDS,
  PAD_DEFINITIONS,
  PAD_REGISTRY,
  buildBeatGrid,
  type DrumPadId,
  type VeloKitChart,
} from "@velokit/chart-schema";
import type { TimingGrade } from "@/engine/HitDetector";
import { formatPartTime } from "@/lib/songParts";

export interface HighwayHandle {
  /** Triggers lane flash, shockwave, floating delta or miss marker. */
  pulse(pad: DrumPadId, grade: TimingGrade, deltaMs: number | null): void;
  /** Clears transient hit effects (for example on seek or stop). */
  clearPulses(): void;
}

export interface HighwayCanvasProps {
  chart: VeloKitChart;
  getSongTime: () => number;
  isPlaying: boolean;
  speed: number;
  activePad: DrumPadId | null;
  keyHints?: Partial<Record<DrumPadId, string>>;
}

interface Pulse {
  lane: number;
  grade: TimingGrade;
  deltaMs: number | null;
  startedAtMs: number;
}

const BASE_LOOKAHEAD_SEC = 2.5;
const PULSE_DURATION_MS = 460;
const GRADE_COLORS: Record<TimingGrade, string> = {
  perfect: "#64f5c8",
  great: "#ffd166",
  good: "#ff9d5c",
  miss: "#ff5d73",
};

function clamp(value: number, minimum: number, maximum: number): number {
  return Math.min(maximum, Math.max(minimum, value));
}

function roundedRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  width: number,
  height: number,
  radius: number,
): void {
  const r = Math.min(radius, width / 2, height / 2);
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.lineTo(x + width - r, y);
  ctx.quadraticCurveTo(x + width, y, x + width, y + r);
  ctx.lineTo(x + width, y + height - r);
  ctx.quadraticCurveTo(x + width, y + height, x + width - r, y + height);
  ctx.lineTo(x + r, y + height);
  ctx.quadraticCurveTo(x, y + height, x, y + height - r);
  ctx.lineTo(x, y + r);
  ctx.quadraticCurveTo(x, y, x + r, y);
  ctx.closePath();
}

function lowerBoundByTime<T extends { timeSec: number }>(items: readonly T[], timeSec: number): number {
  let low = 0;
  let high = items.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    const item = items[mid];
    if (item && item.timeSec < timeSec) low = mid + 1;
    else high = mid;
  }
  return low;
}

function fitText(ctx: CanvasRenderingContext2D, text: string, maxWidth: number): string {
  if (ctx.measureText(text).width <= maxWidth || text.length <= 2) return text;
  for (let length = text.length - 1; length >= 2; length -= 1) {
    const candidate = `${text.slice(0, length)}…`;
    if (ctx.measureText(candidate).width <= maxWidth) return candidate;
  }
  return text.slice(0, 2);
}

/**
 * Canvas falling-note highway. Rendering runs in its own requestAnimationFrame loop and
 * reads time through a ref, so neither this component nor the React tree re-renders per
 * frame. Hit/miss effects arrive imperatively through `HighwayHandle.pulse`.
 */
export const HighwayCanvas = forwardRef(function HighwayCanvas(
  { chart, getSongTime, isPlaying, speed, activePad, keyHints = {} }: HighwayCanvasProps,
  ref: Ref<HighwayHandle>,
) {
  const wrapperRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const getSongTimeRef = useRef(getSongTime);
  const isPlayingRef = useRef(isPlaying);
  const speedRef = useRef(speed);
  const activePadRef = useRef(activePad);
  const chartRef = useRef(chart);
  const keyHintsRef = useRef(keyHints);
  const pulsesRef = useRef<Pulse[]>([]);
  const reducedMotionRef = useRef(false);
  const sizeRef = useRef({ width: 0, height: 0 });

  getSongTimeRef.current = getSongTime;
  isPlayingRef.current = isPlaying;
  speedRef.current = speed;
  activePadRef.current = activePad;
  chartRef.current = chart;
  keyHintsRef.current = keyHints;

  const beatGrid = useMemo(() => buildBeatGrid(chart.tempo, chart.audio.durationSec), [chart]);
  const beatGridRef = useRef(beatGrid);
  beatGridRef.current = beatGrid;

  useImperativeHandle(
    ref,
    () => ({
      pulse(pad, grade, deltaMs) {
        const lane = PAD_REGISTRY[pad].laneIndex;
        pulsesRef.current.push({ lane, grade, deltaMs, startedAtMs: performance.now() });
        if (pulsesRef.current.length > 40) {
          pulsesRef.current.splice(0, pulsesRef.current.length - 40);
        }
      },
      clearPulses() {
        pulsesRef.current = [];
      },
    }),
    [],
  );

  useEffect(() => {
    const media = window.matchMedia("(prefers-reduced-motion: reduce)");
    const update = (): void => {
      reducedMotionRef.current = media.matches;
    };
    update();
    media.addEventListener("change", update);
    return () => media.removeEventListener("change", update);
  }, []);

  useEffect(() => {
    const wrapper = wrapperRef.current;
    const canvas = canvasRef.current;
    if (!wrapper || !canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const resize = (): void => {
      const rect = wrapper.getBoundingClientRect();
      const width = Math.max(280, Math.floor(rect.width));
      const height = Math.max(320, Math.floor(rect.height));
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      sizeRef.current = { width, height };
      canvas.width = Math.round(width * dpr);
      canvas.height = Math.round(height * dpr);
      canvas.style.width = `${width}px`;
      canvas.style.height = `${height}px`;
    };

    resize();
    const observer = new ResizeObserver(resize);
    observer.observe(wrapper);

    let frameId = 0;
    const render = (): void => {
      frameId = window.requestAnimationFrame(render);
      const { width, height } = sizeRef.current;
      if (width <= 0 || height <= 0) return;
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

      const nowSec = getSongTimeRef.current();
      const chartNow = chartRef.current;
      const active = activePadRef.current;
      const speedNow = clamp(speedRef.current || 1, 0.5, 1.25);
      const lookaheadSec = clamp(BASE_LOOKAHEAD_SEC * speedNow, 1.25, 3.2);
      const reducedMotion = reducedMotionRef.current;
      const laneCount = DRUM_PAD_IDS.length;
      const laneWidth = width / laneCount;
      const hitLineY = height - 86;
      const fontMono = "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace";
      const fontSans = "Inter, ui-sans-serif, system-ui, -apple-system, sans-serif";
      const compact = laneWidth < 58;

      // Clear + backdrop.
      ctx.clearRect(0, 0, width, height);
      const backdrop = ctx.createLinearGradient(0, 0, 0, height);
      backdrop.addColorStop(0, "#06090f");
      backdrop.addColorStop(0.55, "#090d16");
      backdrop.addColorStop(1, "#0d121d");
      ctx.fillStyle = backdrop;
      ctx.fillRect(0, 0, width, height);

      // Subtle top fade so notes emerge from darkness.
      const topFade = ctx.createLinearGradient(0, 0, 0, 78);
      topFade.addColorStop(0, "rgba(5, 8, 13, 0.96)");
      topFade.addColorStop(1, "rgba(5, 8, 13, 0)");
      ctx.fillStyle = topFade;
      ctx.fillRect(0, 0, width, 78);

      // Lane backgrounds and highlights.
      for (const pad of PAD_DEFINITIONS) {
        const x = pad.laneIndex * laneWidth;
        const laneGradient = ctx.createLinearGradient(0, 0, 0, hitLineY);
        laneGradient.addColorStop(0, "rgba(255,255,255,0.008)");
        laneGradient.addColorStop(1, "rgba(255,255,255,0.032)");
        ctx.fillStyle = laneGradient;
        ctx.fillRect(x, 0, laneWidth, hitLineY);
        ctx.fillStyle = active === pad.id ? "rgba(255,255,255,0.035)" : pad.color;
        ctx.globalAlpha = active === pad.id ? 1 : active ? 0.025 : 0.045;
        ctx.fillRect(x + 1, 0, laneWidth - 2, hitLineY);
        ctx.globalAlpha = 1;
        if (pad.laneIndex > 0) {
          ctx.strokeStyle = "rgba(255,255,255,0.07)";
          ctx.lineWidth = 1;
          ctx.beginPath();
          ctx.moveTo(x + 0.5, 0);
          ctx.lineTo(x + 0.5, height);
          ctx.stroke();
        }
        if (active === pad.id) {
          ctx.strokeStyle = pad.color;
          ctx.globalAlpha = 0.55;
          ctx.lineWidth = 1.5;
          ctx.strokeRect(x + 1.5, 0, laneWidth - 3, hitLineY);
          ctx.globalAlpha = 1;
        } else if (active) {
          ctx.fillStyle = "rgba(3, 6, 11, 0.42)";
          ctx.fillRect(x, 0, laneWidth, hitLineY);
        }
      }

      // Beat and bar gridlines projected through the same falling-note transform.
      const grid = beatGridRef.current;
      const gridStart = lowerBoundByTime(grid, nowSec - 0.02);
      for (let index = gridStart; index < grid.length; index += 1) {
        const beat = grid[index];
        if (!beat) continue;
        if (beat.timeSec > nowSec + lookaheadSec + 0.05) break;
        const progress = (beat.timeSec - nowSec) / lookaheadSec;
        if (progress < 0) continue;
        const y = progress * hitLineY;
        ctx.beginPath();
        if (beat.isDownbeat) {
          ctx.strokeStyle = "rgba(255, 205, 130, 0.3)";
          ctx.lineWidth = 1.5;
          ctx.moveTo(0, y + 0.5);
          ctx.lineTo(width, y + 0.5);
          ctx.stroke();
          ctx.font = `600 10px ${fontMono}`;
          ctx.fillStyle = "rgba(255, 214, 155, 0.66)";
          ctx.textAlign = "right";
          ctx.textBaseline = "bottom";
          ctx.fillText(
            `BAR ${beat.barNumber} · ${formatPartTime(beat.timeSec)} · ${Math.round(beat.bpm)} BPM`,
            width - 10,
            y - 4,
          );
        } else {
          ctx.strokeStyle = "rgba(148, 163, 184, 0.11)";
          ctx.lineWidth = 1;
          ctx.moveTo(0, y + 0.5);
          ctx.lineTo(width, y + 0.5);
          ctx.stroke();
        }
      }
      ctx.textAlign = "left";
      ctx.textBaseline = "alphabetic";

      // Notes in the visible time window (chart notes are sorted).
      const notes = chartRef.current.notes;
      const noteStart = lowerBoundByTime(notes, nowSec - 0.05);
      const windowEnd = nowSec + lookaheadSec + 0.08;
      for (let index = noteStart; index < notes.length; index += 1) {
        const note = notes[index];
        if (!note) continue;
        if (note.timeSec > windowEnd) break;
        const timeToNote = note.timeSec - nowSec;
        if (timeToNote < -0.02) continue;
        const progress = timeToNote / lookaheadSec;
        if (progress > 1.03) continue;
        const lane = PAD_REGISTRY[note.pad];
        const isDimmed = active !== null && active !== note.pad;
        const laneLeft = lane.laneIndex * laneWidth;
        const noteWidth = Math.max(14, laneWidth - (compact ? 8 : 14));
        const noteHeight = compact ? 18 : note.accent ? 30 : 26;
        const x = laneLeft + (laneWidth - noteWidth) / 2;
        const y = progress * hitLineY - noteHeight / 2;

        ctx.save();
        ctx.globalAlpha = isDimmed ? 0.16 : clamp(0.68 + note.velocity * 0.32, 0.68, 1);
        ctx.shadowColor = isDimmed ? "transparent" : lane.glow;
        ctx.shadowBlur = note.accent && !reducedMotion ? 18 : 8;
        roundedRect(ctx, x, y, noteWidth, noteHeight, compact ? 5 : 8);
        const noteGradient = ctx.createLinearGradient(x, y, x + noteWidth, y + noteHeight);
        noteGradient.addColorStop(0, lane.color);
        noteGradient.addColorStop(1, "#1b2230");
        ctx.fillStyle = noteGradient;
        ctx.fill();
        ctx.shadowBlur = 0;
        ctx.lineWidth = note.accent ? 2 : 1;
        ctx.strokeStyle = note.accent ? "rgba(255,255,255,0.92)" : "rgba(255,255,255,0.28)";
        ctx.stroke();
        ctx.restore();

        if (!compact && !isDimmed) {
          ctx.save();
          ctx.font = `700 10px ${fontMono}`;
          ctx.fillStyle = "#070b12";
          ctx.textBaseline = "middle";
          const label = fitText(ctx, lane.shortLabel, noteWidth - 28);
          ctx.fillText(label, x + 8, y + noteHeight / 2 + 0.5);

          if (note.hand !== "ANY") {
            const pillWidth = 16;
            const pillHeight = 14;
            const pillX = x + noteWidth - pillWidth - 5;
            const pillY = y + (noteHeight - pillHeight) / 2;
            roundedRect(ctx, pillX, pillY, pillWidth, pillHeight, 4);
            ctx.fillStyle = "rgba(5, 8, 13, 0.82)";
            ctx.fill();
            ctx.fillStyle = "#fff7e8";
            ctx.font = `800 9px ${fontMono}`;
            ctx.textAlign = "center";
            ctx.fillText(note.hand, pillX + pillWidth / 2, pillY + pillHeight / 2 + 0.5);
            ctx.textAlign = "left";
          }
          ctx.restore();
        } else if (compact && !isDimmed && note.hand !== "ANY") {
          ctx.save();
          ctx.fillStyle = "rgba(5, 8, 13, 0.9)";
          ctx.font = `800 8px ${fontMono}`;
          ctx.textAlign = "center";
          ctx.textBaseline = "middle";
          ctx.fillText(note.hand, x + noteWidth / 2, y + noteHeight / 2 + 0.5);
          ctx.restore();
        }
      }

      // Hit line and per-lane receptors.
      const hitGlow = ctx.createLinearGradient(0, hitLineY - 28, 0, hitLineY + 16);
      hitGlow.addColorStop(0, "rgba(246, 161, 58, 0)");
      hitGlow.addColorStop(0.7, "rgba(246, 161, 58, 0.13)");
      hitGlow.addColorStop(1, "rgba(246, 161, 58, 0)");
      ctx.fillStyle = hitGlow;
      ctx.fillRect(0, hitLineY - 28, width, 44);
      ctx.strokeStyle = "rgba(255, 193, 107, 0.8)";
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(0, hitLineY + 0.5);
      ctx.lineTo(width, hitLineY + 0.5);
      ctx.stroke();

      for (const pad of PAD_DEFINITIONS) {
        const centerX = (pad.laneIndex + 0.5) * laneWidth;
        const receptorWidth = Math.max(16, laneWidth - 18);
        roundedRect(ctx, centerX - receptorWidth / 2, hitLineY - 4, receptorWidth, 8, 4);
        ctx.fillStyle = "rgba(7, 10, 17, 0.9)";
        ctx.fill();
        ctx.strokeStyle = pad.color;
        ctx.globalAlpha = active === null || active === pad.id ? 0.7 : 0.2;
        ctx.lineWidth = 1.25;
        ctx.stroke();
        ctx.globalAlpha = 1;
      }

      // Transient hit/miss effects.
      const nowMs = performance.now();
      const pulses = pulsesRef.current;
      for (let index = pulses.length - 1; index >= 0; index -= 1) {
        const pulse = pulses[index];
        if (!pulse) continue;
        const ageMs = nowMs - pulse.startedAtMs;
        if (ageMs > PULSE_DURATION_MS) {
          pulses.splice(index, 1);
          continue;
        }
        const age = ageMs / PULSE_DURATION_MS;
        const padDef = PAD_DEFINITIONS[pulse.lane];
        if (!padDef) continue;
        const centerX = (pulse.lane + 0.5) * laneWidth;
        const color = GRADE_COLORS[pulse.grade];
        const fade = 1 - age;

        ctx.save();
        // Lane hit flash rising from the hit line.
        const flash = ctx.createLinearGradient(0, hitLineY - 96, 0, hitLineY);
        flash.addColorStop(0, "rgba(0,0,0,0)");
        flash.addColorStop(1, color);
        ctx.globalAlpha = (pulse.grade === "miss" ? 0.2 : 0.36) * fade;
        ctx.fillStyle = flash;
        ctx.fillRect(pulse.lane * laneWidth + 2, hitLineY - 96, laneWidth - 4, 96);
        ctx.globalAlpha = 1;

        if (pulse.grade === "miss") {
          const size = compact ? 7 : 10;
          ctx.strokeStyle = color;
          ctx.globalAlpha = fade;
          ctx.lineWidth = 3;
          ctx.lineCap = "round";
          ctx.beginPath();
          ctx.moveTo(centerX - size, hitLineY - size);
          ctx.lineTo(centerX + size, hitLineY + size);
          ctx.moveTo(centerX + size, hitLineY - size);
          ctx.lineTo(centerX - size, hitLineY + size);
          ctx.stroke();
          ctx.lineCap = "butt";
        } else {
          if (!reducedMotion) {
            ctx.strokeStyle = color;
            ctx.globalAlpha = fade * 0.85;
            ctx.lineWidth = 2;
            ctx.beginPath();
            ctx.arc(centerX, hitLineY, 12 + age * (compact ? 22 : 36), 0, Math.PI * 2);
            ctx.stroke();
          } else {
            ctx.strokeStyle = color;
            ctx.globalAlpha = fade;
            ctx.lineWidth = 3;
            ctx.beginPath();
            ctx.moveTo(centerX - laneWidth * 0.3, hitLineY);
            ctx.lineTo(centerX + laneWidth * 0.3, hitLineY);
            ctx.stroke();
          }

          if (!reducedMotion) {
            const label =
              pulse.grade === "perfect"
                ? "PERFECT"
                : pulse.grade === "great"
                  ? "GREAT"
                  : "GOOD";
            const deltaText =
              pulse.deltaMs === null
                ? ""
                : `${pulse.deltaMs >= 0 ? "+" : "−"}${Math.abs(pulse.deltaMs).toFixed(0)}ms`;
            ctx.globalAlpha = fade;
            ctx.textAlign = "center";
            ctx.textBaseline = "middle";
            ctx.font = `800 ${compact ? 9 : 11}px ${fontSans}`;
            ctx.fillStyle = color;
            const rise = age * 34;
            ctx.fillText(label, centerX, hitLineY - 52 - rise);
            if (deltaText && !compact) {
              ctx.font = `600 9px ${fontMono}`;
              ctx.fillStyle = "rgba(255,255,255,0.82)";
              ctx.fillText(deltaText, centerX, hitLineY - 38 - rise);
            }
          }
        }
        ctx.restore();
      }

      // Bottom lane legend.
      ctx.fillStyle = "rgba(6, 9, 15, 0.94)";
      ctx.fillRect(0, hitLineY + 12, width, height - hitLineY - 12);
      for (const pad of PAD_DEFINITIONS) {
        const centerX = (pad.laneIndex + 0.5) * laneWidth;
        const dimmed = active !== null && active !== pad.id;
        ctx.save();
        ctx.globalAlpha = dimmed ? 0.35 : 1;
        ctx.fillStyle = pad.color;
        ctx.beginPath();
        ctx.arc(centerX, height - 52, compact ? 3 : 4, 0, Math.PI * 2);
        ctx.fill();
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillStyle = "#e7edf7";
        ctx.font = `700 ${compact ? 8 : 10}px ${fontMono}`;
        ctx.fillText(compact ? pad.shortLabel.slice(0, 3) : pad.shortLabel, centerX, height - 35);
        const hint = keyHintsRef.current[pad.id];
        if (hint) {
          ctx.fillStyle = "rgba(160, 176, 199, 0.86)";
          ctx.font = `600 ${compact ? 8 : 10}px ${fontMono}`;
          const keyLabel = compact ? hint.slice(0, 3) : hint;
          ctx.fillText(keyLabel, centerX, height - 17);
        }
        ctx.restore();
      }

      if (!isPlayingRef.current && nowSec <= 0.001) {
        ctx.save();
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.font = `700 12px ${fontMono}`;
        ctx.fillStyle = "rgba(215, 226, 242, 0.58)";
        ctx.fillText("PRESS PLAY OR ENTER · FIRST BAR LEADS IN", width / 2, 26);
        ctx.restore();
      }
    };

    frameId = window.requestAnimationFrame(render);
    return () => {
      window.cancelAnimationFrame(frameId);
      observer.disconnect();
    };
  }, []);

  const accessibleSummary = useMemo(() => {
    const counts = new Map<DrumPadId, number>();
    for (const pad of DRUM_PAD_IDS) counts.set(pad, 0);
    for (const note of chart.notes) counts.set(note.pad, (counts.get(note.pad) ?? 0) + 1);
    return PAD_DEFINITIONS.map((pad) => `${pad.label} ${counts.get(pad.id) ?? 0}`).join(", ");
  }, [chart]);

  return (
    <div className="highway-wrapper" ref={wrapperRef}>
      <canvas
        ref={canvasRef}
        className="highway-canvas"
        role="img"
        aria-label={`Falling-note drum highway for ${chart.title}. ${chart.notes.length} notes. Lane counts: ${accessibleSummary}.`}
      />
    </div>
  );
});
