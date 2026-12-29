"use client";

import { useEffect, useRef } from "react";
import type { SongPart, StrumGroup } from "@/lib/songParts";
import { buildCoachView } from "@/lib/coach";

export interface CoachBarProps {
  groups: readonly StrumGroup[];
  parts: readonly SongPart[];
  getSongTime: () => number;
  transportState: "stopped" | "playing" | "paused";
  countInActive: boolean;
  countInBeatsRemaining: number;
  countInBeatsTotal: number;
  countInEnabled: boolean;
}

/**
 * Big, plain-language instruction bar: tells a beginner exactly what to do right now
 * ("Press Play", "Next: Kick + Closed Hi-Hat", "STRUM NOW"). Updates text through refs
 * on its own animation frame, so it never re-renders the Play page.
 */
export function CoachBar({
  groups,
  parts,
  getSongTime,
  transportState,
  countInActive,
  countInBeatsRemaining,
  countInBeatsTotal,
  countInEnabled,
}: CoachBarProps) {
  const rootRef = useRef<HTMLDivElement | null>(null);
  const headlineRef = useRef<HTMLElement | null>(null);
  const detailRef = useRef<HTMLSpanElement | null>(null);
  const countRef = useRef<HTMLSpanElement | null>(null);
  const partRef = useRef<HTMLSpanElement | null>(null);

  const liveRef = useRef({
    groups,
    parts,
    getSongTime,
    transportState,
    countInActive,
    countInBeatsRemaining,
    countInBeatsTotal,
    countInEnabled,
  });
  liveRef.current = {
    groups,
    parts,
    getSongTime,
    transportState,
    countInActive,
    countInBeatsRemaining,
    countInBeatsTotal,
    countInEnabled,
  };

  useEffect(() => {
    let frameId = 0;
    let lastKey = "";
    const render = (): void => {
      frameId = window.requestAnimationFrame(render);
      const live = liveRef.current;
      const view = buildCoachView({
        groups: live.groups,
        parts: live.parts,
        songTimeSec: live.getSongTime(),
        transportState: live.transportState,
        countInActive: live.countInActive,
        countInBeatsRemaining: live.countInBeatsRemaining,
        countInBeatsTotal: live.countInBeatsTotal,
        countInEnabled: live.countInEnabled,
      });
      const root = rootRef.current;
      const headline = headlineRef.current;
      const detail = detailRef.current;
      const count = countRef.current;
      const part = partRef.current;
      if (!root || !headline || !detail || !count || !part) return;

      const key = `${view.tone}|${view.headline}|${view.detail}|${view.partLabel ?? ""}|${view.groupIndex ?? ""}`;
      if (key !== lastKey) {
        lastKey = key;
        root.dataset.tone = view.tone;
        if (headline.textContent !== view.headline) headline.textContent = view.headline;
        detail.textContent = view.detail;
        part.textContent = view.partLabel ?? "";
        part.hidden = !view.partLabel;
      }

      let countdown = "";
      if (view.tone === "waiting" && view.deltaSec !== null) {
        countdown =
          view.deltaSec >= 10
            ? `at ${Math.floor(view.deltaSec / 60)}:${String(Math.floor(view.deltaSec % 60)).padStart(2, "0")}`
            : `in ${Math.max(0, view.deltaSec).toFixed(1)}s`;
      } else if (view.tone === "now") {
        countdown = "NOW";
      } else if (view.tone === "countin" && live.countInBeatsRemaining > 0) {
        countdown = `${live.countInBeatsRemaining}`;
      }
      if (count.textContent !== countdown) count.textContent = countdown;
    };
    frameId = window.requestAnimationFrame(render);
    return () => window.cancelAnimationFrame(frameId);
  }, []);

  return (
    <div
      ref={rootRef}
      className="coach-bar"
      data-tone="ready"
      aria-label="What to do next"
    >
      <div className="coach-main">
        <span className="coach-eyebrow" aria-hidden="true">
          Coach
        </span>
        <strong ref={headlineRef} className="coach-headline" aria-live="polite">
          Press Space or Enter to start
        </strong>
        <span ref={detailRef} className="coach-detail">
          Then press Space when a block reaches the amber line.
        </span>
      </div>
      <div className="coach-side">
        <span ref={countRef} className="coach-count" aria-hidden="true" />
        <span ref={partRef} className="coach-part" hidden />
      </div>
    </div>
  );
}
