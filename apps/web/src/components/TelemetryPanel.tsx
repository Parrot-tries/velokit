"use client";

import { useEffect, useRef, useState } from "react";
import { PAD_DEFINITIONS, PAD_REGISTRY, countBars } from "@velokit/chart-schema";
import type { EngineTelemetry } from "@/audio/AudioEngine";
import type { DetectorSummary, TimingGrade } from "@/engine/HitDetector";

export interface TelemetryPanelProps {
  open: boolean;
  summary: DetectorSummary;
  chartDurationSec: number;
  chartTempo: { bpm: number; timeSignature: [number, number]; beats: Array<{ timeSec: number; bpm: number }> };
  getTelemetry: () => EngineTelemetry | null;
  onClose: () => void;
}

const GRADE_META: Array<{ grade: TimingGrade; label: string }> = [
  { grade: "perfect", label: "Perfect" },
  { grade: "great", label: "Great" },
  { grade: "good", label: "Good" },
  { grade: "miss", label: "Miss" },
];

const integerFormatter = new Intl.NumberFormat("en-US");

function signedMs(value: number | null, digits = 1): string {
  if (value === null) return "—";
  const rounded = Math.abs(value) < 0.05 ? 0 : value;
  return `${rounded > 0 ? "+" : rounded < 0 ? "−" : ""}${Math.abs(rounded).toFixed(digits)} ms`;
}

function accuracyColor(accuracyPct: number, total: number): string {
  if (total <= 0) return "rgba(148, 163, 184, 0.08)";
  const clamped = Math.max(0, Math.min(100, accuracyPct));
  const hue = Math.round(clamped * 1.42);
  const alpha = 0.18 + (clamped / 100) * 0.48;
  return `hsla(${hue}, 72%, 46%, ${alpha.toFixed(3)})`;
}

/**
 * Telemetry drawer. Judgment data arrives as discrete props from HitDetector events; the
 * engine telemetry section polls its own snapshot at 4 Hz while open, keeping per-frame
 * canvas/transport work out of React.
 */
export function TelemetryPanel({
  open,
  summary,
  chartDurationSec,
  chartTempo,
  getTelemetry,
  onClose,
}: TelemetryPanelProps) {
  const [telemetry, setTelemetry] = useState<EngineTelemetry | null>(null);
  const closeButtonRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    if (!open) return;
    closeButtonRef.current?.focus();
    const update = (): void => setTelemetry(getTelemetry());
    update();
    const timer = window.setInterval(update, 250);
    return () => window.clearInterval(timer);
  }, [open, getTelemetry]);

  if (!open) return null;

  const judged = summary.judged;
  const accuracyText = judged > 0 ? `${summary.accuracyPct.toFixed(1)}%` : "—";
  const biasCopy =
    summary.biasLabel === "no-hits"
      ? "Play a few notes to measure timing bias."
      : summary.biasLabel === "on-time"
        ? "Centered inside ±8 ms."
        : summary.biasLabel === "dragging"
          ? "Hits trend late (dragging)."
          : "Hits trend early (rushing).";

  const totalBars = countBars(chartTempo, chartDurationSec);
  const barsByIndex = new Map(summary.perBar.map((bar) => [bar.barIndex, bar]));

  return (
    <aside className="telemetry-drawer" aria-label="Practice telemetry" role="complementary">
      <header className="telemetry-head">
        <div>
          <span className="eyebrow">Live analysis</span>
          <h2>Telemetry</h2>
        </div>
        <button
          ref={closeButtonRef}
          type="button"
          className="btn btn-icon"
          onClick={onClose}
          aria-label="Close telemetry"
        >
          <svg viewBox="0 0 20 20" width="16" height="16" aria-hidden="true">
            <path
              d="M5 5l10 10M15 5 5 15"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.8"
              strokeLinecap="round"
            />
          </svg>
        </button>
      </header>

      <div className="telemetry-scroll">
        <section className="telemetry-score-grid" aria-label="Score summary">
          <div className="metric-card metric-card-wide">
            <span className="metric-label">Score</span>
            <strong className="metric-value">{integerFormatter.format(summary.score)}</strong>
            <span className="metric-sub">
              {summary.judged} / {summary.totalNotes} notes judged
            </span>
          </div>
          <div className="metric-card">
            <span className="metric-label">Accuracy</span>
            <strong className="metric-value">{accuracyText}</strong>
            <span className="metric-sub">weighted · P 100 · G 75 · OK 40</span>
          </div>
          <div className="metric-card">
            <span className="metric-label">Combo</span>
            <strong className="metric-value">
              {summary.combo}
              <span className="metric-value-small"> / {summary.maxCombo} max</span>
            </strong>
            <span className="metric-sub">{summary.strayPresses} stray presses</span>
          </div>
        </section>

        <section aria-label="Judgment counts">
          <div className="judgment-strip">
            {GRADE_META.map(({ grade, label }) => (
              <div key={grade} className={`judgment-cell grade-${grade}`}>
                <span>{label}</span>
                <strong>{summary.counts[grade]}</strong>
              </div>
            ))}
          </div>
        </section>

        <section className="telemetry-section" aria-label="Timing bias">
          <div className="section-heading">
            <h3>Timing bias</h3>
            <span className={`bias-pill bias-${summary.biasLabel}`}>{summary.biasLabel}</span>
          </div>
          <div className="bias-grid">
            <div>
              <span className="metric-label">Average delta</span>
              <strong>{signedMs(summary.averageDeltaMs)}</strong>
            </div>
            <div>
              <span className="metric-label">Rushing avg</span>
              <strong>{signedMs(summary.rushingMs)}</strong>
            </div>
            <div>
              <span className="metric-label">Dragging avg</span>
              <strong>{signedMs(summary.draggingMs)}</strong>
            </div>
          </div>
          <p className="telemetry-note">{biasCopy} Positive deltas mean late; negative mean early.</p>
        </section>

        <section className="telemetry-section" aria-label="Per-pad breakdown">
          <div className="section-heading">
            <h3>Per-pad breakdown</h3>
            <span className="section-meta">hits / misses / avg</span>
          </div>
          <div className="table-scroll">
            <table className="telemetry-table">
              <thead>
                <tr>
                  <th scope="col">Pad</th>
                  <th scope="col">Hit</th>
                  <th scope="col">Miss</th>
                  <th scope="col">P / G / OK</th>
                  <th scope="col">Avg Δ</th>
                </tr>
              </thead>
              <tbody>
                {summary.perPad.map((row) => {
                  const definition = PAD_REGISTRY[row.pad];
                  return (
                    <tr key={row.pad} className={row.hits + row.misses === 0 ? "is-idle-pad" : ""}>
                      <th scope="row">
                        <span
                          className="pad-dot"
                          style={{ backgroundColor: definition.color }}
                          aria-hidden="true"
                        />
                        {definition.shortLabel}
                      </th>
                      <td>{row.hits}</td>
                      <td>{row.misses}</td>
                      <td>
                        {row.perfect} / {row.great} / {row.good}
                      </td>
                      <td>{signedMs(row.averageDeltaMs, 0)}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </section>

        <section className="telemetry-section" aria-label="Per-bar accuracy heatmap">
          <div className="section-heading">
            <h3>Per-bar accuracy</h3>
            <span className="section-meta">
              {totalBars} bars · {chartTempo.timeSignature[0]}/{chartTempo.timeSignature[1]}
            </span>
          </div>
          <div className="bar-heatmap" role="list">
            {Array.from({ length: totalBars }, (_, barIndex) => {
              const bar = barsByIndex.get(barIndex);
              const judgedInBar = bar ? bar.perfect + bar.great + bar.good + bar.miss : 0;
              const pct = bar && judgedInBar > 0 ? bar.accuracyPct : 0;
              const label = bar
                ? `Bar ${bar.barNumber}: ${
                    judgedInBar > 0 ? `${pct.toFixed(0)}% accuracy, ` : "not judged, "
                  }${bar.perfect} perfect, ${bar.great} great, ${bar.good} good, ${bar.miss} miss`
                : `Bar ${barIndex + 1}: no notes`;
              return (
                <div
                  key={barIndex}
                  role="listitem"
                  className={`bar-cell${judgedInBar === 0 ? " is-pending" : ""}`}
                  style={{
                    backgroundColor: bar ? accuracyColor(pct, judgedInBar) : "rgba(148,163,184,0.05)",
                  }}
                  title={label}
                  aria-label={label}
                >
                  <span>{barIndex + 1}</span>
                  <strong>{judgedInBar > 0 && bar ? `${Math.round(pct)}` : "·"}</strong>
                </div>
              );
            })}
          </div>
          <p className="telemetry-note">
            Cells accumulate across loop passes. Larger, greener cells are closer to 100%.
          </p>
        </section>

        <section className="telemetry-section" aria-label="Clock and audio pipeline">
          <div className="section-heading">
            <h3>Clock &amp; audio pipeline</h3>
            <span className={`status-dot${telemetry?.workletActive ? " is-online" : ""}`}>
              {telemetry?.workletActive ? "worklet online" : "worklet idle"}
            </span>
          </div>
          <dl className="telemetry-kv">
            <div>
              <dt>Clock source</dt>
              <dd>
                {telemetry?.clockSource === "sab"
                  ? "SharedArrayBuffer ring telemetry"
                  : telemetry?.clockSource === "message"
                    ? "MessagePort telemetry fallback"
                    : "Not initialized"}
              </dd>
            </div>
            <div>
              <dt>Sample rate</dt>
              <dd>{telemetry && telemetry.sampleRate > 0 ? `${telemetry.sampleRate} Hz` : "—"}</dd>
            </div>
            <div>
              <dt>Sample quantum</dt>
              <dd>
                {telemetry && telemetry.sampleQuantumUs > 0
                  ? `${telemetry.sampleQuantumUs.toFixed(3)} µs`
                  : "—"}
              </dd>
            </div>
            <div>
              <dt>Rendered frames</dt>
              <dd>
                {telemetry && telemetry.framesProcessed > 0
                  ? integerFormatter.format(telemetry.framesProcessed)
                  : "—"}
              </dd>
            </div>
            <div>
              <dt>Clock drift estimate</dt>
              <dd>{telemetry ? `${telemetry.estimatedClockDriftPpm.toFixed(2)} ppm` : "—"}</dd>
            </div>
            <div>
              <dt>Audio offset</dt>
              <dd>{telemetry ? `${telemetry.audioOffsetMs.toFixed(0)} ms` : "—"}</dd>
            </div>
            <div>
              <dt>Input offset</dt>
              <dd>{telemetry ? `${telemetry.inputOffsetMs.toFixed(0)} ms` : "—"}</dd>
            </div>
            <div>
              <dt>MIDI delivery jitter</dt>
              <dd>
                {telemetry && telemetry.midiJitterMs !== null
                  ? `${telemetry.midiJitterMs.toFixed(2)} ms`
                  : "No MIDI samples yet"}
              </dd>
            </div>
            <div>
              <dt>Output peak / RMS</dt>
              <dd>
                {telemetry && telemetry.workletActive
                  ? `${telemetry.peak.toFixed(3)} / ${telemetry.rms.toFixed(3)}`
                  : "—"}
              </dd>
            </div>
            <div>
              <dt>Context state</dt>
              <dd>{telemetry?.contextState ?? "uninitialized"}</dd>
            </div>
          </dl>
          <p className="telemetry-note">
            Drift is measured from <code>AudioContext.currentTime</code> against{" "}
            <code>performance.now()</code> over up to four seconds while playing. Sample quantum
            is <code>1 / sampleRate</code>. Browsers do not expose hardware femtosecond clock
            readouts, so VeloKit reports only values it actually measures.
          </p>
        </section>

        <div className="telemetry-legend" aria-hidden="true">
          {PAD_DEFINITIONS.map((pad) => (
            <span key={pad.id}>
              <i style={{ backgroundColor: pad.color }} />
              {pad.shortLabel}
            </span>
          ))}
        </div>
      </div>
    </aside>
  );
}
