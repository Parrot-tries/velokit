"use client";

import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import { CalibrationModal, type CalibrationResult } from "@/components/CalibrationModal";
import { ErrorBoundary } from "@/components/ErrorBoundary";
import { VeloKitStorage, type CalibrationState } from "@/engine/Storage";

function formatOffset(value: number): string {
  return `${value > 0 ? "+" : ""}${value.toFixed(0)} ms`;
}

function CalibrateView() {
  const storageRef = useRef<VeloKitStorage | null>(null);
  if (!storageRef.current) storageRef.current = new VeloKitStorage();
  const storage = storageRef.current;

  const [ready, setReady] = useState(false);
  const [audioOffsetMs, setAudioOffsetMs] = useState(0);
  const [inputOffsetMs, setInputOffsetMs] = useState(0);
  const [calibration, setCalibration] = useState<CalibrationState | null>(null);
  const [saveMessage, setSaveMessage] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);

  useEffect(() => {
    try {
      const stored = storage.getCalibration();
      setAudioOffsetMs(stored.audioOffsetMs);
      setInputOffsetMs(stored.inputOffsetMs);
      setCalibration(stored);
    } catch (error) {
      setSaveError(
        error instanceof Error
          ? `Saved calibration could not be read: ${error.message}`
          : "Saved calibration could not be read.",
      );
    }
    setReady(true);
  }, [storage]);

  const handleApply = useCallback(
    (result: CalibrationResult) => {
      try {
        const saved = storage.saveCalibration({
          audioOffsetMs: result.audioOffsetMs,
          inputOffsetMs: result.inputOffsetMs,
          samples: result.samples,
        });
        setAudioOffsetMs(saved.audioOffsetMs);
        setInputOffsetMs(saved.inputOffsetMs);
        setCalibration(saved);
        setSaveError(null);
        setSaveMessage(
          `Saved ${saved.audioOffsetMs > 0 ? "+" : ""}${saved.audioOffsetMs} ms audio and ${
            saved.inputOffsetMs > 0 ? "+" : ""
          }${saved.inputOffsetMs} ms input offset with ${saved.samples.length} tap sample${
            saved.samples.length === 1 ? "" : "s"
          }. The Play page uses these values immediately.`,
        );
      } catch (error) {
        setSaveMessage(null);
        setSaveError(
          error instanceof Error ? `Calibration could not be saved: ${error.message}` : "Calibration could not be saved.",
        );
      }
    },
    [storage],
  );

  const updatedLabel = calibration?.updatedAt
    ? new Date(calibration.updatedAt).toLocaleString()
    : "Never saved on this browser";

  return (
    <div>
      <section className="calibrate-aside" aria-label="Current calibration">
        <div
          className="studio-panel"
          style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", gap: 14 }}
        >
          <div>
            <span className="eyebrow">Stored calibration</span>
            <p style={{ marginTop: 4, color: "var(--text)", fontSize: "0.92rem" }}>
              Audio offset{" "}
              <strong style={{ fontFamily: "var(--font-mono)" }}>{formatOffset(audioOffsetMs)}</strong>{" "}
              · Input offset{" "}
              <strong style={{ fontFamily: "var(--font-mono)" }}>{formatOffset(inputOffsetMs)}</strong>{" "}
              · Total judging compensation{" "}
              <strong style={{ fontFamily: "var(--font-mono)" }}>
                {formatOffset(audioOffsetMs + inputOffsetMs)}
              </strong>
            </p>
            <p style={{ marginTop: 4, color: "var(--faint)", fontSize: "0.8rem" }}>
              {updatedLabel}
              {calibration && calibration.samples.length > 0
                ? ` · ${calibration.samples.length} stored tap sample${calibration.samples.length === 1 ? "" : "s"}`
                : ""}
            </p>
          </div>
          <Link href="/play" className="btn btn-chip">
            Back to Play
          </Link>
        </div>

        {saveMessage ? (
          <p className="inline-success" role="status">
            {saveMessage}
          </p>
        ) : null}
        {saveError ? (
          <p className="inline-alert" role="alert">
            {saveError}
          </p>
        ) : null}
      </section>

      {ready ? (
        <CalibrationModal
          open
          onClose={() => undefined}
          currentAudioOffsetMs={audioOffsetMs}
          currentInputOffsetMs={inputOffsetMs}
          onApply={handleApply}
          variant="page"
        />
      ) : (
        <div className="calibration-page-shell">
          <p className="inline-info" role="status">
            Reading saved calibration…
          </p>
        </div>
      )}

      <aside className="calibrate-aside">
        <article className="studio-panel" style={{ marginTop: 18 }}>
          <div className="studio-panel-head">
            <div>
              <span className="eyebrow">How judging uses these numbers</span>
              <h2 style={{ fontSize: "1.05rem", marginTop: 4 }}>
                effectivePressSec = pressCtxTime − (inputOffsetMs + audioOffsetMs) / 1000
              </h2>
            </div>
          </div>
          <p className="calibration-copy">
            The wizard schedules clicks on this browser&apos;s own AudioContext and compares each
            tap timestamp against the nearest click. Your audio offset is the trimmed mean tap lag
            minus your input offset, so the combined total lines your physical tap up with the
            note on the chart timeline. Both values persist in this browser&apos;s versioned local
            storage, and the Play page loads them directly into the audio engine, the hit detector
            and the telemetry drawer.
          </p>
          <p className="telemetry-note">
            After subtracting offsets, a hit grades as <strong>Perfect</strong> within 35 ms,{" "}
            <strong>Great</strong> within 75 ms, <strong>Good</strong> within 120 ms, and a{" "}
            <strong>Miss</strong> beyond 120 ms. Positive deltas mean late (dragging); negative mean
            early (rushing).
          </p>
        </article>
      </aside>
    </div>
  );
}

export default function CalibratePage() {
  return (
    <ErrorBoundary title="The calibration wizard hit a sour note.">
      <CalibrateView />
    </ErrorBoundary>
  );
}
