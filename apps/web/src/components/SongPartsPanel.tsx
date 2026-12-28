"use client";

import type { CSSProperties } from "react";
import { PAD_REGISTRY, type VeloKitChart } from "@velokit/chart-schema";
import { formatPartTime, type SongPart } from "@/lib/songParts";

export interface SongPartsPanelProps {
  chart: VeloKitChart;
  parts: readonly SongPart[];
  activePartIndex: number;
  onPlayPart: (part: SongPart) => void;
}

function cellLabel(char: string): string {
  return char === "." ? "rest" : char === "X" ? "accent hit" : "hit";
}

/**
 * Timestamped song map: every bar-aligned part lists its start/end time, role, and a
 * drum-by-drum step grid (16th notes) so a learner can see exactly what plays when.
 */
export function SongPartsPanel({ chart, parts, activePartIndex, onPlayPart }: SongPartsPanelProps) {
  return (
    <section className="song-parts" aria-label="Song map">
      <header className="song-parts-head">
        <div>
          <h2>Song map</h2>
          <p>
            Timestamped parts for “{chart.title}” — every drum row shows its hit count and a
            16th-note grid per bar (<span className="map-legend-hit">x</span> hit,{" "}
            <span className="map-legend-accent">X</span> accent, dot = rest). Press a part to
            loop it.
          </p>
        </div>
        <span className="song-parts-meta">
          {parts.length} parts · {chart.tempo.timeSignature[0]}/{chart.tempo.timeSignature[1]} ·{" "}
          {chart.tempo.bpm} BPM
        </span>
      </header>

      <ol className="parts-list">
        {parts.map((part) => {
          const active = part.index === activePartIndex;
          const bars = Math.max(1, part.barsInPart);
          return (
            <li
              key={part.index}
              className={`part-card${active ? " is-active" : ""}`}
              aria-current={active ? "true" : undefined}
            >
              <div className="part-head">
                <div className="part-title">
                  <span className="part-time">
                    {formatPartTime(part.startSec)} – {formatPartTime(part.endSec)}
                  </span>
                  <strong>{part.label}</strong>
                  <span className="part-bars">
                    Bars {part.startBar}–{part.endBar}
                  </span>
                  <span className="part-role">{part.role}</span>
                  <span className="part-notes">{part.notes.length} hits</span>
                </div>
                <button
                  type="button"
                  className="btn btn-chip part-play"
                  onClick={() => onPlayPart(part)}
                  aria-label={`Loop ${part.label}, bars ${part.startBar} to ${part.endBar}`}
                >
                  Loop this part
                </button>
              </div>

              {part.rows.length === 0 ? (
                <p className="part-empty">No drum hits in this part.</p>
              ) : (
                <div className="part-drums">
                  {part.rows.map((row) => {
                    const pad = PAD_REGISTRY[row.pad];
                    const rowStyle = { "--pad-color": pad.color } as CSSProperties;
                    return (
                      <div
                        key={row.pad}
                        className="part-row"
                        style={rowStyle}
                        aria-label={`${pad.label}: ${row.count} hits over ${part.barsInPart} bars`}
                      >
                        <span className="part-drum">
                          <i aria-hidden="true" />
                          <span>{pad.label}</span>
                          <b>×{row.count}</b>
                        </span>
                        <div
                          className="part-grid"
                          style={{ "--bars": bars, "--steps": part.stepsPerBar } as CSSProperties}
                          aria-hidden="true"
                          title={row.bars
                            .map((bar, barIndex) => `Bar ${part.startBar + barIndex}: ${bar}`)
                            .join("  ")}
                        >
                          {row.bars.map((bar, barIndex) => (
                            <span className="part-bar" key={barIndex}>
                              {Array.from(bar).map((char, step) => (
                                <span
                                  key={step}
                                  className={`part-cell ${char === "." ? "is-rest" : char === "X" ? "is-hit is-accent" : "is-hit"}`}
                                  title={`Bar ${part.startBar + barIndex}, step ${step + 1}: ${cellLabel(char)}`}
                                />
                              ))}
                            </span>
                          ))}
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </li>
          );
        })}
      </ol>
    </section>
  );
}
