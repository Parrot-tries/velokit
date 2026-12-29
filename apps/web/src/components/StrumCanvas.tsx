"use client";

import {
  forwardRef,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  type PointerEvent,
  type Ref,
} from "react";
import {
  PAD_DEFINITIONS,
  PAD_REGISTRY,
  buildBeatGrid,
  type DrumPadId,
  type VeloKitChart,
} from "@velokit/chart-schema";
import {
  buildStrumGroups,
  formatPartTime,
  type StrumGroup,
} from "@/lib/songParts";
import type { TimingGrade } from "@/engine/HitDetector";
import type { HighwayHandle } from "./HighwayCanvas";

export interface StrumCanvasProps {
  chart: VeloKitChart;
  getSongTime: () => number;
  isPlaying: boolean;
  speed: number;
  activePad: DrumPadId | null;
  keyHints?: Partial<Record<DrumPadId, string>>;
  onStrum?: () => void;
}

interface Pulse {
  pad: DrumPadId;
  grade: TimingGrade;
  deltaMs: number | null;
  startedAtMs: number;
}

const BASE_LOOKAHEAD_SEC = 2.6;
const PULSE_DURATION_MS = 520;
const RULER_WIDTH = 78;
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

function groupLabel(group: StrumGroup): string {
  return group.notes
    .map((note) => PAD_REGISTRY[note.pad].shortLabel)
    .join(" + ");
}

function groupLongLabel(group: StrumGroup): string {
  return group.notes
    .map((note) => PAD_REGISTRY[note.pad].label.toUpperCase())
    .join("  +  ");
}

/**
 * Single-lane "strum" highway: simultaneous notes merge into one wide block, each block
 * names its drums, and the timestamp ruler runs down the left edge. One press (Space, tap
 * or click on the lane) fires every drum in the nearest block.
 */
export const StrumCanvas = forwardRef(function StrumCanvas(
  { chart, getSongTime, isPlaying, speed, activePad, keyHints = {}, onStrum }: StrumCanvasProps,
  ref: Ref<HighwayHandle>,
) {
  const wrapperRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const getSongTimeRef = useRef(getSongTime);
  const isPlayingRef = useRef(isPlaying);
  const speedRef = useRef(speed);
  const activePadRef = useRef(activePad);
  const keyHintsRef = useRef(keyHints);
  const groupsRef = useRef<StrumGroup[]>([]);
  const pulsesRef = useRef<Pulse[]>([]);
  const reducedMotionRef = useRef(false);
  const sizeRef = useRef({ width: 0, height: 0 });

  getSongTimeRef.current = getSongTime;
  isPlayingRef.current = isPlaying;
  speedRef.current = speed;
  activePadRef.current = activePad;
  keyHintsRef.current = keyHints;

  const groups = useMemo(() => buildStrumGroups(chart.notes), [chart]);
  groupsRef.current = groups;
  const beatGrid = useMemo(() => buildBeatGrid(chart.tempo, chart.audio.durationSec), [chart]);
  const beatGridRef = useRef(beatGrid);
  beatGridRef.current = beatGrid;

  useImperativeHandle(
    ref,
    () => ({
      pulse(pad, grade, deltaMs) {
        pulsesRef.current.push({ pad, grade, deltaMs, startedAtMs: performance.now() });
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
      const active = activePadRef.current;
      const speedNow = clamp(speedRef.current || 1, 0.5, 1.25);
      const lookaheadSec = clamp(BASE_LOOKAHEAD_SEC * speedNow, 1.3, 3.3);
      const reducedMotion = reducedMotionRef.current;
      const rulerWidth = Math.min(RULER_WIDTH, width * 0.2);
      const laneLeft = rulerWidth + 12;
      const laneRight = width - 14;
      const laneWidth = Math.max(80, laneRight - laneLeft);
      const hitLineY = height - 86;
      const fontMono = "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace";
      const fontSans = "Inter, ui-sans-serif, system-ui, -apple-system, sans-serif";
      const allGroups = groupsRef.current;
      const hints = keyHintsRef.current;

      // Backdrop.
      ctx.clearRect(0, 0, width, height);
      const backdrop = ctx.createLinearGradient(0, 0, 0, height);
      backdrop.addColorStop(0, "#06090f");
      backdrop.addColorStop(0.55, "#090d16");
      backdrop.addColorStop(1, "#0d121d");
      ctx.fillStyle = backdrop;
      ctx.fillRect(0, 0, width, height);

      const topFade = ctx.createLinearGradient(0, 0, 0, 80);
      topFade.addColorStop(0, "rgba(5, 8, 13, 0.96)");
      topFade.addColorStop(1, "rgba(5, 8, 13, 0)");
      ctx.fillStyle = topFade;
      ctx.fillRect(0, 0, width, 80);

      // Lane chamber.
      const chamber = ctx.createLinearGradient(0, 0, 0, hitLineY);
      chamber.addColorStop(0, "rgba(255,255,255,0.012)");
      chamber.addColorStop(1, "rgba(255,255,255,0.045)");
      ctx.fillStyle = chamber;
      ctx.fillRect(laneLeft, 0, laneWidth, hitLineY);

      // Ruler backdrop.
      ctx.fillStyle = "rgba(4, 7, 12, 0.92)";
      ctx.fillRect(0, 0, rulerWidth, height);
      ctx.strokeStyle = "rgba(255,255,255,0.09)";
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(rulerWidth + 0.5, 0);
      ctx.lineTo(rulerWidth + 0.5, height);
      ctx.stroke();

      // Beat/bar grid + timestamp ruler.
      const grid = beatGridRef.current;
      const gridStart = lowerBoundByTime(grid, nowSec - 0.02);
      for (let index = gridStart; index < grid.length; index += 1) {
        const beat = grid[index];
        if (!beat) continue;
        if (beat.timeSec > nowSec + lookaheadSec + 0.05) break;
        const progress = (beat.timeSec - nowSec) / lookaheadSec;
        if (progress < 0) continue;
        const y = progress * hitLineY;
        ctx.save();
        if (beat.isDownbeat) {
          ctx.strokeStyle = "rgba(255, 205, 130, 0.26)";
          ctx.lineWidth = 1.5;
          ctx.beginPath();
          ctx.moveTo(rulerWidth, y + 0.5);
          ctx.lineTo(laneRight, y + 0.5);
          ctx.stroke();
          ctx.font = `700 11px ${fontMono}`;
          ctx.fillStyle = "rgba(255, 214, 155, 0.92)";
          ctx.textAlign = "left";
          ctx.textBaseline = "bottom";
          ctx.fillText(formatPartTime(beat.timeSec), 8, y - 3);
          ctx.font = `600 9px ${fontMono}`;
          ctx.fillStyle = "rgba(255, 214, 155, 0.62)";
          ctx.textBaseline = "top";
          ctx.fillText(`BAR ${beat.barNumber}`, 8, y + 3);
        } else {
          ctx.strokeStyle = "rgba(148, 163, 184, 0.12)";
          ctx.lineWidth = 1;
          ctx.beginPath();
          ctx.moveTo(rulerWidth, y + 0.5);
          ctx.lineTo(laneRight, y + 0.5);
          ctx.stroke();
          ctx.fillStyle = "rgba(203, 216, 236, 0.62)";
          ctx.beginPath();
          ctx.arc(rulerWidth - 10, y, 2, 0, Math.PI * 2);
          ctx.fill();
          ctx.font = `500 10px ${fontMono}`;
          ctx.textAlign = "left";
          ctx.textBaseline = "middle";
          ctx.fillText(formatPartTime(beat.timeSec), 20, y);
        }
        ctx.restore();
      }

      // Upcoming blocks.
      const firstVisible = lowerBoundByTime(allGroups, nowSec - 0.05);
      let nextGroup: StrumGroup | null = null;
      for (let index = firstVisible; index < allGroups.length; index += 1) {
        const group = allGroups[index];
        if (!group) continue;
        if (group.timeSec >= nowSec - 0.05) {
          nextGroup = group;
          break;
        }
      }

      const blockX = laneLeft + 18;
      const blockWidth = laneWidth - 36;
      const pxPerSec = hitLineY / lookaheadSec;
      ctx.textAlign = "left";
      ctx.textBaseline = "alphabetic";
      for (let index = firstVisible; index < allGroups.length; index += 1) {
        const group = allGroups[index];
        if (!group) continue;
        const timeToNote = group.timeSec - nowSec;
        if (timeToNote > lookaheadSec + 0.1) break;
        if (timeToNote < -0.02) continue;
        const progress = timeToNote / lookaheadSec;
        if (progress > 1.04) continue;
        const chord = group.notes.length > 1;
        const lead = PAD_REGISTRY[group.leadPad];
        const dimmed = active !== null && !group.notes.some((note) => note.pad === active);
        const isNext = group === nextGroup && timeToNote < lookaheadSec * 0.55;
        const alpha = dimmed ? 0.2 : clamp(0.72 + (group.accent ? 0.28 : 0.12), 0.72, 1);

        // Dense passages (16th-note runs, tom fills) would stack full blocks on top of each
        // other, so they collapse into slim colour-coded bars and stay readable.
        const prev = allGroups[index - 1];
        const next = allGroups[index + 1];
        const gapBelowPx = prev ? (group.timeSec - prev.timeSec) * pxPerSec : Infinity;
        const gapAbovePx = next ? (next.timeSec - group.timeSec) * pxPerSec : Infinity;
        const minGapPx = Math.min(gapBelowPx, gapAbovePx);
        const dense = minGapPx < (chord ? 46 : 38);
        if (dense) {
          const stripHeight = clamp(minGapPx * 0.52, 7, 24);
          const stripY = progress * hitLineY - stripHeight / 2;
          ctx.save();
          ctx.globalAlpha = alpha;
          roundedRect(ctx, blockX, stripY, blockWidth, stripHeight, stripHeight / 2);
          const stripGradient = ctx.createLinearGradient(blockX, 0, blockX + blockWidth, 0);
          stripGradient.addColorStop(0, dimmed ? "#263043" : lead.color);
          stripGradient.addColorStop(0.5, dimmed ? "#1c2637" : "#182334");
          stripGradient.addColorStop(1, dimmed ? "#151d2b" : "#0d1320");
          ctx.fillStyle = stripGradient;
          ctx.fill();
          ctx.lineWidth = group.accent ? 1.6 : 1;
          ctx.strokeStyle = group.accent
            ? "rgba(255,255,255,0.9)"
            : isNext
              ? "rgba(255, 225, 176, 0.85)"
              : "rgba(255,255,255,0.22)";
          ctx.stroke();
          // One dot per drum in the chord, so a slim bar still says what plays.
          const dotR = Math.min(4, stripHeight * 0.28);
          const dotsWidth = group.notes.length * (dotR * 2 + 4);
          let dotX = blockX + blockWidth - dotsWidth - 8 + dotR;
          for (const note of group.notes) {
            ctx.beginPath();
            ctx.arc(dotX, stripY + stripHeight / 2, dotR, 0, Math.PI * 2);
            ctx.fillStyle = dimmed ? "#4b5b73" : PAD_REGISTRY[note.pad].color;
            ctx.fill();
            dotX += dotR * 2 + 4;
          }
          ctx.restore();
          continue;
        }

        const blockHeight = chord ? 48 : 40;
        const y = progress * hitLineY - blockHeight / 2;

        ctx.save();
        ctx.globalAlpha = alpha;
        ctx.shadowColor = dimmed ? "transparent" : lead.glow;
        ctx.shadowBlur = isNext && !reducedMotion ? 26 : 12;
        roundedRect(ctx, blockX, y, blockWidth, blockHeight, 10);
        const blockGradient = ctx.createLinearGradient(blockX, y, blockX + blockWidth, y + blockHeight);
        blockGradient.addColorStop(0, dimmed ? "#1a2230" : lead.color);
        blockGradient.addColorStop(0.55, "#141c2a");
        blockGradient.addColorStop(1, "#0d1320");
        ctx.fillStyle = blockGradient;
        ctx.fill();
        ctx.shadowBlur = 0;
        ctx.save();
        roundedRect(ctx, blockX, y, blockWidth, blockHeight, 10);
        ctx.clip();
        // Coloured top strip split between the drums in this chord.
        let stripX = blockX;
        const stripWidth = blockWidth / group.notes.length;
        for (const note of group.notes) {
          ctx.fillStyle = PAD_REGISTRY[note.pad].color;
          ctx.fillRect(stripX, y, stripWidth + 0.5, 4);
          stripX += stripWidth;
        }
        ctx.restore();
        ctx.lineWidth = group.accent ? 2 : 1;
        ctx.strokeStyle = group.accent
          ? "rgba(255,255,255,0.92)"
          : isNext
            ? "rgba(255, 225, 176, 0.8)"
            : "rgba(255,255,255,0.24)";
        ctx.stroke();

        // Drum names on the block, key hints in a pill on the right.
        const single = group.notes[0];
        const hint =
          !chord && single ? hints[single.pad] : chord ? "SPACE / TAP" : undefined;
        const compact = blockWidth < 300;
        let hintWidth = 0;
        ctx.font = `700 ${compact ? 9 : 10}px ${fontMono}`;
        if (hint) {
          const hintLabel = compact ? hint.split(" / ")[0] ?? hint : hint;
          hintWidth = Math.min(blockWidth * 0.36, ctx.measureText(hintLabel).width + 16);
          const pillX = blockX + blockWidth - hintWidth - 8;
          const pillY = y + (blockHeight - 20) / 2 + 2;
          roundedRect(ctx, pillX, pillY, hintWidth, 20, 6);
          ctx.fillStyle = "rgba(5, 8, 13, 0.78)";
          ctx.fill();
          ctx.fillStyle = "#fff7e8";
          ctx.textAlign = "center";
          ctx.textBaseline = "middle";
          ctx.fillText(fitText(ctx, hintLabel, hintWidth - 10), pillX + hintWidth / 2, pillY + 10.5);
        }
        ctx.textAlign = "left";
        ctx.textBaseline = "middle";
        ctx.font = `800 ${compact ? 11 : 13}px ${fontSans}`;
        ctx.fillStyle = dimmed ? "rgba(231,237,247,0.55)" : "#ffffff";
        const textX = blockX + 12;
        const textRoom = blockWidth - 24 - hintWidth;
        ctx.fillText(
          fitText(ctx, chord ? groupLongLabel(group).replace(/\s+/g, " ") : lead.label.toUpperCase(), textRoom),
          textX,
          y + blockHeight / 2 + 3,
        );
        if (chord && !compact) {
          ctx.font = `600 9px ${fontMono}`;
          ctx.fillStyle = "rgba(215, 226, 242, 0.7)";
          ctx.fillText(
            fitText(ctx, group.notes.map((note) => hints[note.pad] ?? "").filter(Boolean).join(" / "), textRoom),
            textX,
            y + blockHeight - 9,
          );
        }
        ctx.restore();
      }

      // Strum rail at the hit line.
      const railGlow = ctx.createLinearGradient(0, hitLineY - 34, 0, hitLineY + 22);
      railGlow.addColorStop(0, "rgba(246, 161, 58, 0)");
      railGlow.addColorStop(0.62, "rgba(246, 161, 58, 0.18)");
      railGlow.addColorStop(1, "rgba(246, 161, 58, 0)");
      ctx.fillStyle = railGlow;
      ctx.fillRect(0, hitLineY - 34, width, 56);
      ctx.save();
      ctx.shadowColor = "rgba(255, 176, 72, 0.8)";
      ctx.shadowBlur = reducedMotion ? 0 : 18;
      roundedRect(ctx, laneLeft + 8, hitLineY - 5, laneWidth - 16, 10, 5);
      const railGradient = ctx.createLinearGradient(laneLeft, 0, laneRight, 0);
      railGradient.addColorStop(0, "rgba(255, 193, 107, 0.92)");
      railGradient.addColorStop(0.5, "#ffd89a");
      railGradient.addColorStop(1, "rgba(255, 193, 107, 0.92)");
      ctx.fillStyle = railGradient;
      ctx.fill();
      ctx.restore();
      ctx.font = `800 10px ${fontMono}`;
      ctx.fillStyle = "rgba(255, 224, 178, 0.9)";
      ctx.textAlign = "center";
      ctx.textBaseline = "top";
      ctx.fillText("STRUM LINE", laneLeft + laneWidth / 2, hitLineY + 9);

      // Next-block readout, top of lane.
      if (nextGroup) {
        const upcoming = nextGroup;
        const delta = upcoming.timeSec - nowSec;
        const text = `NEXT · ${groupLabel(upcoming)} · ${formatPartTime(upcoming.timeSec)} · in ${Math.max(0, delta).toFixed(1)}s`;
        ctx.font = `700 10px ${fontMono}`;
        const chipWidth = Math.min(laneWidth - 24, ctx.measureText(text).width + 20);
        roundedRect(ctx, laneLeft + 12, 12, chipWidth, 24, 8);
        ctx.fillStyle = "rgba(7, 11, 18, 0.86)";
        ctx.fill();
        ctx.strokeStyle = "rgba(255,255,255,0.14)";
        ctx.lineWidth = 1;
        ctx.stroke();
        ctx.fillStyle = "rgba(255, 220, 167, 0.94)";
        ctx.textAlign = "left";
        ctx.textBaseline = "middle";
        ctx.fillText(fitText(ctx, text, chipWidth - 16), laneLeft + 22, 24.5);
      }

      // Hit / miss pulses.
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
        const fade = 1 - age;
        const color = GRADE_COLORS[pulse.grade];
        const centerX = laneLeft + laneWidth / 2;
        ctx.save();
        const flash = ctx.createLinearGradient(0, hitLineY - 120, 0, hitLineY);
        flash.addColorStop(0, "rgba(0,0,0,0)");
        flash.addColorStop(1, color);
        ctx.globalAlpha = (pulse.grade === "miss" ? 0.18 : 0.32) * fade;
        ctx.fillStyle = flash;
        ctx.fillRect(laneLeft, hitLineY - 120, laneWidth, 120);
        ctx.globalAlpha = 1;

        if (pulse.grade === "miss") {
          ctx.strokeStyle = color;
          ctx.globalAlpha = fade;
          ctx.lineWidth = 3;
          ctx.lineCap = "round";
          ctx.beginPath();
          ctx.moveTo(centerX - 11, hitLineY - 38);
          ctx.lineTo(centerX + 11, hitLineY - 16);
          ctx.moveTo(centerX + 11, hitLineY - 38);
          ctx.lineTo(centerX - 11, hitLineY - 16);
          ctx.stroke();
          ctx.lineCap = "butt";
        } else if (!reducedMotion) {
          const label =
            pulse.grade === "perfect" ? "PERFECT" : pulse.grade === "great" ? "GREAT" : "GOOD";
          const deltaText =
            pulse.deltaMs === null
              ? ""
              : ` · ${pulse.deltaMs >= 0 ? "+" : "−"}${Math.abs(pulse.deltaMs).toFixed(0)}ms`;
          ctx.globalAlpha = fade;
          ctx.textAlign = "center";
          ctx.textBaseline = "middle";
          ctx.font = `800 15px ${fontSans}`;
          ctx.fillStyle = color;
          ctx.fillText(`${label}${deltaText}`, centerX, hitLineY - 58 - age * 38);
        }
        ctx.restore();
      }

      // Bottom legend.
      ctx.fillStyle = "rgba(6, 9, 15, 0.94)";
      ctx.fillRect(0, hitLineY + 30, width, height - hitLineY - 30);
      ctx.textAlign = "left";
      ctx.textBaseline = "middle";
      ctx.font = `800 11px ${fontSans}`;
      ctx.fillStyle = "#f6a13a";
      ctx.fillText("STRUM MODE", 14, height - 36);
      ctx.font = `600 10px ${fontMono}`;
      ctx.fillStyle = "rgba(226, 234, 247, 0.86)";
      ctx.fillText(
        fitText(
          ctx,
          "SPACE or tap the lane on each block — every drum in the block plays together.",
          width - 28,
        ),
        14,
        height - 19,
      );

      if (!isPlayingRef.current && nowSec <= 0.001) {
        ctx.save();
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.font = `700 12px ${fontMono}`;
        ctx.fillStyle = "rgba(215, 226, 242, 0.62)";
        ctx.fillText("PRESS SPACE OR ENTER TO START", laneLeft + laneWidth / 2, 56);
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
    for (const pad of PAD_DEFINITIONS) counts.set(pad.id, 0);
    for (const note of chart.notes) counts.set(note.pad, (counts.get(note.pad) ?? 0) + 1);
    return PAD_DEFINITIONS.map((pad) => `${pad.label} ${counts.get(pad.id) ?? 0}`).join(", ");
  }, [chart]);

  const handlePointerDown = (event: PointerEvent<HTMLCanvasElement>): void => {
    if (event.button !== 0) return;
    event.preventDefault();
    onStrum?.();
  };

  return (
    <div className="highway-wrapper" ref={wrapperRef}>
      <canvas
        ref={canvasRef}
        className="highway-canvas"
        role="img"
        aria-label={`Falling-note drum highway for ${chart.title} in strum view. ${chart.notes.length} notes grouped into ${groups.length} strum blocks. Lane counts: ${accessibleSummary}.`}
        onPointerDown={handlePointerDown}
      />
    </div>
  );
});
