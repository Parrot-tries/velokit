"use client";

import { useEffect, useRef, useState } from "react";
import type { CalibrationSample } from "@/engine/Storage";
import { midiBridge, type MidiBridgeState } from "@/engine/MidiBridge";

export interface CalibrationResult {
  audioOffsetMs: number;
  inputOffsetMs: number;
  samples: CalibrationSample[];
}

export interface CalibrationModalProps {
  open: boolean;
  onClose: () => void;
  currentAudioOffsetMs: number;
  currentInputOffsetMs: number;
  onApply: (result: CalibrationResult) => void;
  variant?: "modal" | "page";
}

type Phase = "idle" | "tapping" | "result";
type Step = 1 | 2 | 3;

const WARMUP_BEATS = 2;
const TARGET_TAPS = 12;
const EXTRA_BEATS = 6;
const BEAT_SEC = 0.6;
const LEAD_SEC = 0.9;
const HISTOGRAM_BINS = 41;
const HISTOGRAM_MIN = -100;
const HISTOGRAM_MAX = 100;
const HISTOGRAM_STEP = (HISTOGRAM_MAX - HISTOGRAM_MIN) / (HISTOGRAM_BINS - 1);

function clamp(value: number, minimum: number, maximum: number): number {
  return Math.min(maximum, Math.max(minimum, value));
}

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

function mean(values: readonly number[]): number {
  if (values.length === 0) return 0;
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

function trimmedMean(values: readonly number[]): number {
  if (values.length === 0) return 0;
  if (values.length <= 4) return mean(values);
  const sorted = [...values].sort((a, b) => a - b);
  return mean(sorted.slice(1, -1));
}

function stdev(values: readonly number[]): number {
  if (values.length < 2) return 0;
  const average = mean(values);
  const variance = values.reduce((sum, value) => sum + (value - average) ** 2, 0) / (values.length - 1);
  return Math.sqrt(variance);
}

function median(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[mid] ?? 0;
  return ((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2;
}

function formatDelta(value: number | null): string {
  if (value === null) return "—";
  const rounded = Math.abs(value) < 0.05 ? 0 : value;
  return `${rounded > 0 ? "+" : rounded < 0 ? "−" : ""}${Math.abs(rounded).toFixed(1)} ms`;
}

function readTapTime(ctx: AudioContext, eventTimeStamp: number): number {
  const now = performance.now();
  let stamp = eventTimeStamp;
  if (!Number.isFinite(stamp) || stamp > now + 50 || stamp < now - 250) stamp = now;
  return ctx.currentTime + (stamp - now) / 1000;
}

function isTypingTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return (
    target.tagName === "INPUT" ||
    target.tagName === "TEXTAREA" ||
    target.tagName === "SELECT" ||
    target.isContentEditable
  );
}

function getAudioContextConstructor(): typeof AudioContext | undefined {
  if (typeof window === "undefined") return undefined;
  return (
    window.AudioContext ??
    (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
  );
}

function CalibrationHistogram({ samples }: { samples: readonly number[] }) {
  const counts = new Array<number>(HISTOGRAM_BINS).fill(0);
  for (const sample of samples) {
    const clamped = clamp(sample, HISTOGRAM_MIN, HISTOGRAM_MAX);
    const bin = Math.round((clamped - HISTOGRAM_MIN) / HISTOGRAM_STEP);
    const index = clamp(bin, 0, HISTOGRAM_BINS - 1);
    counts[index] = (counts[index] ?? 0) + 1;
  }
  const maxCount = Math.max(1, ...counts);
  return (
    <div className="cal-histogram" role="img" aria-label={`Timing delta histogram across ${samples.length} taps`}>
      <div className="cal-histogram-bars" aria-hidden="true">
        {counts.map((count, index) => {
          const binCenter = HISTOGRAM_MIN + index * HISTOGRAM_STEP;
          const height = count > 0 ? Math.max(8, (count / maxCount) * 100) : 3;
          const tone =
            Math.abs(binCenter) <= 10
              ? "is-centered"
              : binCenter < 0
                ? "is-early"
                : "is-late";
          return (
            <span
              key={index}
              className={`cal-histogram-bar ${tone}${count > 0 ? " has-count" : ""}`}
              style={{ height: `${height}%` }}
              title={`${binCenter > 0 ? "+" : ""}${binCenter.toFixed(0)} ms · ${count} tap${
                count === 1 ? "" : "s"
              }`}
            />
          );
        })}
      </div>
      <div className="cal-histogram-axis" aria-hidden="true">
        <span>−100 ms early</span>
        <span>0</span>
        <span>late +100 ms</span>
      </div>
    </div>
  );
}

/**
 * A/V + input offset calibration wizard. The browser schedules audible clicks on its own
 * AudioContext; each tap timestamp is compared against the nearest scheduled click. The
 * first two clicks are warm-ups, twelve taps form the sample, and a trimmed mean drives
 * the recommended audio offset after subtracting the chosen input offset.
 */
export function CalibrationModal({
  open,
  onClose,
  currentAudioOffsetMs,
  currentInputOffsetMs,
  onApply,
  variant = "modal",
}: CalibrationModalProps) {
  const [step, setStep] = useState<Step>(1);
  const [phase, setPhase] = useState<Phase>("idle");
  const [sampleDeltas, setSampleDeltas] = useState<number[]>([]);
  const [lastDeltaMs, setLastDeltaMs] = useState<number | null>(null);
  const [hint, setHint] = useState<string | null>(null);
  const [measuredMeanMs, setMeasuredMeanMs] = useState<number | null>(null);
  const [inputOffsetDraft, setInputOffsetDraft] = useState(currentInputOffsetMs);
  const [audioOffsetDraft, setAudioOffsetDraft] = useState(currentAudioOffsetMs);
  const [saved, setSaved] = useState(false);
  const [midiState, setMidiState] = useState<MidiBridgeState | null>(null);

  const phaseRef = useRef<Phase>("idle");
  const ctxRef = useRef<AudioContext | null>(null);
  const beatTimesRef = useRef<number[]>([]);
  const samplesRef = useRef<CalibrationSample[]>([]);
  const lastMatchedBeatRef = useRef(-1);
  const lastPulseBeatRef = useRef(-1);
  const pulseRef = useRef<HTMLDivElement | null>(null);
  const registerTapRef = useRef<(tapCtxTimeSec: number) => void>(() => undefined);
  const inputOffsetDraftRef = useRef(inputOffsetDraft);
  inputOffsetDraftRef.current = inputOffsetDraft;
  const closeRef = useRef(onClose);
  closeRef.current = onClose;

  const setPhaseValue = (next: Phase): void => {
    phaseRef.current = next;
    setPhase(next);
  };

  const stopAudio = (): void => {
    beatTimesRef.current = [];
    const ctx = ctxRef.current;
    ctxRef.current = null;
    if (ctx) {
      void ctx.close().catch(() => undefined);
    }
  };

  // Reset when opened (or when the inline wizard mounts) and always release the context.
  const initialAudioRef = useRef(currentAudioOffsetMs);
  const initialInputRef = useRef(currentInputOffsetMs);
  initialAudioRef.current = currentAudioOffsetMs;
  initialInputRef.current = currentInputOffsetMs;
  useEffect(() => {
    if (!open) return;
    stopAudio();
    samplesRef.current = [];
    lastMatchedBeatRef.current = -1;
    lastPulseBeatRef.current = -1;
    phaseRef.current = "idle";
    setPhase("idle");
    setSampleDeltas([]);
    setLastDeltaMs(null);
    setHint(null);
    setMeasuredMeanMs(null);
    setInputOffsetDraft(initialInputRef.current);
    inputOffsetDraftRef.current = initialInputRef.current;
    setAudioOffsetDraft(initialAudioRef.current);
    setStep(1);
    setSaved(false);
    midiBridge.cancelLearn();
    return () => {
      stopAudio();
    };
    // Only react to open transitions; draft seeds come from the latest refs.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  // Keep the recommended audio offset synchronized with input-offset edits.
  useEffect(() => {
    if (measuredMeanMs === null) return;
    setAudioOffsetDraft(clamp(Math.round(measuredMeanMs - inputOffsetDraft), -500, 500));
  }, [measuredMeanMs, inputOffsetDraft]);

  // MIDI access state + pad taps while the wizard is open.
  useEffect(() => {
    if (!open) return;
    setMidiState(midiBridge.getState());
    const unsubscribeState = midiBridge.subscribeState((state) => setMidiState(state));
    const unsubscribePads = midiBridge.subscribePad((event) => {
      if (phaseRef.current !== "tapping") return;
      const ctx = ctxRef.current;
      if (!ctx) return;
      const now = performance.now();
      const tapCtxTime = ctx.currentTime + (event.performanceTimeMs - now) / 1000;
      registerTapRef.current(tapCtxTime);
    });
    return () => {
      unsubscribeState();
      unsubscribePads();
    };
  }, [open]);

  const completeCalibration = (deltas: readonly number[]): void => {
    const measured = round1(trimmedMean(deltas));
    setMeasuredMeanMs(measured);
    setAudioOffsetDraft(clamp(Math.round(measured - inputOffsetDraftRef.current), -500, 500));
    setPhaseValue("result");
    lastMatchedBeatRef.current = -1;
    stopAudio();
  };

  const registerTap = (tapCtxTimeSec: number): void => {
    if (phaseRef.current !== "tapping") return;
    const ctx = ctxRef.current;
    const beatTimes = beatTimesRef.current;
    if (!ctx || beatTimes.length === 0) return;
    const firstTargetBeat = beatTimes[WARMUP_BEATS];
    if (firstTargetBeat === undefined) return;
    if (tapCtxTimeSec < firstTargetBeat - 0.25) {
      setHint("Warm-up: listen to the first two clicks, then tap from the third.");
      return;
    }

    let nearestIndex = -1;
    let nearestBeat = 0;
    let nearestDistance = Number.POSITIVE_INFINITY;
    for (let index = WARMUP_BEATS; index < beatTimes.length; index += 1) {
      const beat = beatTimes[index];
      if (beat === undefined) continue;
      const distance = Math.abs(tapCtxTimeSec - beat);
      if (distance < nearestDistance) {
        nearestDistance = distance;
        nearestBeat = beat;
        nearestIndex = index;
      }
    }
    if (nearestIndex < 0 || nearestDistance > 0.25) {
      setLastDeltaMs(null);
      setHint("That tap was too far from a click. Wait for the next click and try again.");
      return;
    }
    if (nearestIndex === lastMatchedBeatRef.current) {
      setHint("Nice and steady — one tap per click.");
      return;
    }

    lastMatchedBeatRef.current = nearestIndex;
    const deltaMs = round1((tapCtxTimeSec - nearestBeat) * 1000);
    const sample: CalibrationSample = { deltaMs, capturedAt: new Date().toISOString() };
    samplesRef.current = [...samplesRef.current, sample];
    const deltas = samplesRef.current.map((entry) => entry.deltaMs);
    setSampleDeltas(deltas);
    setLastDeltaMs(deltaMs);
    setHint(null);

    if (samplesRef.current.length >= TARGET_TAPS) {
      completeCalibration(deltas);
    }
  };
  registerTapRef.current = registerTap;

  const startSync = async (): Promise<void> => {
    if (phaseRef.current === "tapping") return;
    const Ctor = getAudioContextConstructor();
    if (!Ctor) {
      setHint("Web Audio is unavailable in this browser, so the tap test cannot run.");
      return;
    }
    stopAudio();
    samplesRef.current = [];
    lastMatchedBeatRef.current = -1;
    lastPulseBeatRef.current = -1;
    setSampleDeltas([]);
    setLastDeltaMs(null);
    setHint(null);
    setMeasuredMeanMs(null);
    setSaved(false);
    setPhaseValue("idle");

    try {
      const ctx = new Ctor({ latencyHint: "interactive" });
      ctxRef.current = ctx;
      await ctx.resume();
      if (ctxRef.current !== ctx) return;
      const startCtxTime = ctx.currentTime + LEAD_SEC;
      const totalBeats = WARMUP_BEATS + TARGET_TAPS + EXTRA_BEATS;
      const beatTimes: number[] = [];
      for (let index = 0; index < totalBeats; index += 1) {
        const beatTime = startCtxTime + index * BEAT_SEC;
        beatTimes.push(beatTime);
        const oscillator = ctx.createOscillator();
        const gain = ctx.createGain();
        oscillator.type = "triangle";
        oscillator.frequency.setValueAtTime(index % 4 === 0 ? 1560 : 1040, beatTime);
        gain.gain.setValueAtTime(0.0001, beatTime);
        gain.gain.exponentialRampToValueAtTime(index < WARMUP_BEATS ? 0.16 : 0.26, beatTime + 0.003);
        gain.gain.exponentialRampToValueAtTime(0.0001, beatTime + 0.055);
        oscillator.connect(gain);
        gain.connect(ctx.destination);
        oscillator.start(beatTime);
        oscillator.stop(beatTime + 0.065);
      }
      beatTimesRef.current = beatTimes;
      setPhaseValue("tapping");
    } catch {
      stopAudio();
      setHint("Audio could not start. Check this tab's sound permission and try again.");
    }
  };

  const cancelTapping = (): void => {
    stopAudio();
    samplesRef.current = [];
    lastMatchedBeatRef.current = -1;
    setSampleDeltas([]);
    setLastDeltaMs(null);
    setMeasuredMeanMs(null);
    setPhaseValue("idle");
    setHint("Test stopped. Start again whenever you are ready.");
  };

  // Keyboard Space taps during the test; Escape closes a modal.
  useEffect(() => {
    if (!open) return;
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.key === "Escape" && variant === "modal") {
        event.preventDefault();
        stopAudio();
        closeRef.current();
        return;
      }
      if (event.code !== "Space" || phaseRef.current !== "tapping") return;
      if (isTypingTarget(event.target) || event.repeat) return;
      event.preventDefault();
      const ctx = ctxRef.current;
      if (!ctx) return;
      registerTapRef.current(readTapTime(ctx, event.timeStamp));
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [open, variant]);

  // Visual beat pulse, driven by the same AudioContext clock as the clicks.
  useEffect(() => {
    if (!open || phase !== "tapping") return;
    let frameId = 0;
    const reducedMotion =
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const tick = (): void => {
      frameId = window.requestAnimationFrame(tick);
      const ctx = ctxRef.current;
      if (!ctx) return;
      const now = ctx.currentTime;
      const beats = beatTimesRef.current;
      for (let index = 0; index < beats.length; index += 1) {
        const beat = beats[index];
        if (beat === undefined) continue;
        if (now >= beat && now < beat + 0.12 && lastPulseBeatRef.current !== index) {
          lastPulseBeatRef.current = index;
          const pulse = pulseRef.current;
          if (!pulse) continue;
          pulse.dataset.active = "true";
          if (!reducedMotion) {
            pulse.animate(
              [
                { transform: "scale(1)", opacity: 0.95 },
                { transform: "scale(1.34)", opacity: 0.1 },
              ],
              { duration: 260, easing: "ease-out" },
            );
          }
          window.setTimeout(() => {
            if (pulse.dataset) pulse.dataset.active = "false";
          }, 130);
        }
      }
    };
    frameId = window.requestAnimationFrame(tick);
    return () => window.cancelAnimationFrame(frameId);
  }, [open, phase]);

  if (!open) return null;

  const sampleCount = sampleDeltas.length;
  const averageMs = sampleCount > 0 ? mean(sampleDeltas) : null;
  const spreadMs = sampleCount > 1 ? stdev(sampleDeltas) : null;
  const medianMs = sampleCount > 0 ? median(sampleDeltas) : null;
  const finalAudioOffset = clamp(Math.round(audioOffsetDraft), -500, 500);
  const finalInputOffset = clamp(Math.round(inputOffsetDraft), -500, 500);
  const predictedLag = finalAudioOffset + finalInputOffset;

  const applyCalibration = (): void => {
    stopAudio();
    onApply({
      audioOffsetMs: finalAudioOffset,
      inputOffsetMs: finalInputOffset,
      samples: samplesRef.current.map((sample) => ({ ...sample })),
    });
    setSaved(true);
  };

  const setInputOffset = (value: number): void => {
    if (!Number.isFinite(value)) return;
    setInputOffsetDraft(clamp(Math.round(value), -500, 500));
    setSaved(false);
  };

  const card = (
    <div
      className={variant === "modal" ? "modal-card calibration-modal" : "calibration-page-card"}
      role={variant === "modal" ? "dialog" : undefined}
      aria-modal={variant === "modal" ? true : undefined}
      aria-labelledby="calibration-title"
    >
      <header className="calibration-head">
        <div>
          <span className="eyebrow">Calibration wizard</span>
          <h2 id="calibration-title">Tune the clock to your hands</h2>
          <p className="calibration-lede">
            Measure the lag between a scheduled click and your tap, split it from your input
            offset, then save both values to this browser.
          </p>
        </div>
        {variant === "modal" ? (
          <button
            type="button"
            className="btn btn-icon"
            onClick={() => {
              stopAudio();
              onClose();
            }}
            aria-label="Close calibration"
          >
            <svg viewBox="0 0 20 20" width="16" height="16" aria-hidden="true">
              <path d="M5 5l10 10M15 5 5 15" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
            </svg>
          </button>
        ) : null}
      </header>

      <ol className="cal-steps" aria-label="Calibration steps">
        {[
          { id: 1 as const, label: "Audio sync" },
          { id: 2 as const, label: "Input offset" },
          { id: 3 as const, label: "Review & apply" },
        ].map((item) => (
          <li
            key={item.id}
            className={`${step === item.id ? "is-current" : ""}${step > item.id ? " is-done" : ""}`}
            aria-current={step === item.id ? "step" : undefined}
          >
            <span>{step > item.id ? "✓" : item.id}</span>
            {item.label}
          </li>
        ))}
      </ol>

      {step === 1 ? (
        <div className="cal-step">
          <div className="cal-step-grid">
            <div className="cal-sync-panel">
              <div className="cal-midi-row">
                <span className="control-label">Tap with</span>
                <div className="control-row">
                  <span className="cal-chip">Space bar</span>
                  <span className="cal-chip">Tap button</span>
                  <button
                    type="button"
                    className="btn btn-chip"
                    onClick={() => void midiBridge.enable()}
                    disabled={midiState?.permission === "granted"}
                    title="Use a pad hit on any connected Web MIDI device as the tap"
                  >
                    {midiState?.permission === "granted"
                      ? "MIDI pads active"
                      : midiState?.permission === "requesting"
                        ? "Requesting MIDI…"
                        : "Use MIDI pads"}
                  </button>
                </div>
                {midiState && (midiState.permission === "unsupported" || midiState.permission === "denied") ? (
                  <p className="inline-alert" role="status">
                    {midiState.error ?? "MIDI is not available. Space bar and the Tap button still work."}
                  </p>
                ) : null}
              </div>

              <div className={`cal-tap-stage phase-${phase}`}>
                <div className="cal-pulse-wrap" aria-hidden="true">
                  <div className="cal-pulse-ring" ref={pulseRef} data-active="false" />
                  <div className="cal-pulse-core" />
                </div>
                <p className="cal-tap-instruction">
                  {phase === "idle"
                    ? "Two warm-up clicks, then twelve taps. One tap per click."
                    : phase === "tapping"
                      ? sampleCount < 2
                        ? "Warm-up — listen for two clicks, then start tapping on the third."
                        : "Tap on every click. Stay relaxed and let the stick drop."
                      : "Sample complete. Check the histogram, then continue."}
                </p>
                <div className="cal-tap-actions">
                  {phase !== "tapping" ? (
                    <button
                      type="button"
                      className="btn btn-primary"
                      onClick={() => void startSync()}
                    >
                      {phase === "result" ? "Run audio sync again" : "Start audio sync"}
                    </button>
                  ) : (
                    <>
                      <button
                        type="button"
                        className="btn btn-primary cal-tap-button"
                        onPointerDown={(event) => {
                          if (event.pointerType === "mouse" && event.button !== 0) return;
                          event.preventDefault();
                          const ctx = ctxRef.current;
                          if (!ctx) return;
                          registerTapRef.current(readTapTime(ctx, event.timeStamp));
                        }}
                        onClick={(event) => {
                          if (event.detail !== 0) return;
                          const ctx = ctxRef.current;
                          if (!ctx) return;
                          registerTapRef.current(readTapTime(ctx, event.timeStamp));
                        }}
                      >
                        Tap
                      </button>
                      <button type="button" className="btn btn-chip" onClick={cancelTapping}>
                        Stop test
                      </button>
                    </>
                  )}
                </div>
                <div className="cal-tap-progress" aria-label={`${sampleCount} of ${TARGET_TAPS} taps captured`}>
                  {Array.from({ length: TARGET_TAPS }, (_, index) => (
                    <span key={index} className={index < sampleCount ? "is-filled" : ""} />
                  ))}
                </div>
                <div className="cal-live-delta" aria-live="polite">
                  <span className="metric-label">Last tap</span>
                  <strong>{formatDelta(lastDeltaMs)}</strong>
                  <span className="metric-sub">
                    {sampleCount} / {TARGET_TAPS} captured
                  </span>
                </div>
                {hint ? (
                  <p className="inline-alert" role="status">
                    {hint}
                  </p>
                ) : null}
              </div>
            </div>

            <div className="cal-data-panel">
              <div className="section-heading">
                <h3>Live histogram</h3>
                <span className="section-meta">5 ms bins</span>
              </div>
              <CalibrationHistogram samples={sampleDeltas} />
              <div className="cal-stat-grid">
                <div>
                  <span className="metric-label">Average</span>
                  <strong>{formatDelta(averageMs)}</strong>
                </div>
                <div>
                  <span className="metric-label">Median</span>
                  <strong>{formatDelta(medianMs)}</strong>
                </div>
                <div>
                  <span className="metric-label">Spread (σ)</span>
                  <strong>{spreadMs === null ? "—" : `${spreadMs.toFixed(1)} ms`}</strong>
                </div>
              </div>
              {phase === "result" && measuredMeanMs !== null ? (
                <div className="cal-result-box">
                  <span className="metric-label">Trimmed mean (drops fastest + slowest tap)</span>
                  <strong>{formatDelta(measuredMeanMs)}</strong>
                  <p>
                    With input offset {formatDelta(finalInputOffset)}, the suggested audio offset is{" "}
                    <b>{finalAudioOffset > 0 ? "+" : ""}{finalAudioOffset} ms</b>.
                  </p>
                </div>
              ) : (
                <p className="telemetry-note">
                  Positive values mean you tapped after the click. A tight cluster is more
                  trustworthy than a single take — rerun if the spread is above ~18 ms.
                </p>
              )}
            </div>
          </div>

          <footer className="cal-footer">
            <button type="button" className="btn btn-chip btn-ghost" onClick={() => setStep(2)}>
              Skip audio test
            </button>
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => {
                stopAudio();
                if (phaseRef.current === "tapping") setPhaseValue("idle");
                setStep(2);
              }}
            >
              Continue to input offset →
            </button>
          </footer>
        </div>
      ) : null}

      {step === 2 ? (
        <div className="cal-step">
          <div className="cal-input-panel">
            <div className="section-heading">
              <h3>Input offset</h3>
              <span className="section-meta">keyboard / MIDI delivery</span>
            </div>
            <p className="calibration-copy">
              Input offset compensates lag in your keys, pads or MIDI interface. The total
              compensation used for judging is <strong>input + audio</strong>; after you set
              this value, the audio offset is adjusted so the combined total still matches your
              measured tap lag.
            </p>
            <div className="cal-input-controls">
              <label className="cal-number-field">
                <span className="control-label">Input offset (ms)</span>
                <input
                  type="number"
                  min={-500}
                  max={500}
                  step={1}
                  value={inputOffsetDraft}
                  onChange={(event) => setInputOffset(Number(event.target.value))}
                />
              </label>
              <input
                type="range"
                min={-200}
                max={200}
                step={1}
                value={clamp(inputOffsetDraft, -200, 200)}
                onChange={(event) => setInputOffset(Number(event.target.value))}
                aria-label="Input offset slider in milliseconds"
              />
              <div className="control-row cal-preset-row">
                {[-40, -20, -10, 0, 10, 20, 40].map((preset) => (
                  <button
                    key={preset}
                    type="button"
                    className={`btn btn-chip btn-square${inputOffsetDraft === preset ? " is-active" : ""}`}
                    onClick={() => setInputOffset(preset)}
                  >
                    {preset > 0 ? `+${preset}` : preset}
                  </button>
                ))}
              </div>
            </div>
            <div className="cal-offset-preview">
              <div>
                <span className="metric-label">Measured tap lag</span>
                <strong>{measuredMeanMs === null ? "Not measured" : formatDelta(measuredMeanMs)}</strong>
              </div>
              <span aria-hidden="true">−</span>
              <div>
                <span className="metric-label">Input offset</span>
                <strong>{formatDelta(finalInputOffset)}</strong>
              </div>
              <span aria-hidden="true">=</span>
              <div>
                <span className="metric-label">Audio offset</span>
                <strong>{finalAudioOffset > 0 ? "+" : ""}{finalAudioOffset} ms</strong>
              </div>
            </div>
            {measuredMeanMs === null ? (
              <p className="telemetry-note">
                Audio sync was skipped, so the current audio offset ({currentAudioOffsetMs} ms)
                stays unchanged unless you rerun the tap test.
              </p>
            ) : null}
          </div>
          <footer className="cal-footer">
            <button type="button" className="btn btn-chip btn-ghost" onClick={() => setStep(1)}>
              ← Back to audio sync
            </button>
            <button type="button" className="btn btn-primary" onClick={() => setStep(3)}>
              Review offsets →
            </button>
          </footer>
        </div>
      ) : null}

      {step === 3 ? (
        <div className="cal-step">
          <div className="cal-review-panel">
            <div className="section-heading">
              <h3>Review &amp; apply</h3>
              <span className="section-meta">{sampleCount} tap samples</span>
            </div>
            <div className="cal-review-grid">
              <div className="cal-review-card">
                <span className="metric-label">Audio offset</span>
                <div className="cal-review-change">
                  <span>{currentAudioOffsetMs} ms</span>
                  <span aria-hidden="true">→</span>
                  <strong>{finalAudioOffset > 0 ? "+" : ""}{finalAudioOffset} ms</strong>
                </div>
              </div>
              <div className="cal-review-card">
                <span className="metric-label">Input offset</span>
                <div className="cal-review-change">
                  <span>{currentInputOffsetMs} ms</span>
                  <span aria-hidden="true">→</span>
                  <strong>{finalInputOffset > 0 ? "+" : ""}{finalInputOffset} ms</strong>
                </div>
              </div>
              <div className="cal-review-card">
                <span className="metric-label">Total judging compensation</span>
                <div className="cal-review-change">
                  <strong>
                    {predictedLag > 0 ? "+" : ""}
                    {predictedLag} ms
                  </strong>
                </div>
              </div>
            </div>
            <p className="calibration-copy">
              Effective press time is <code>press − (inputOffset + audioOffset)</code>. With
              these values, your average tap lands{" "}
              {measuredMeanMs === null
                ? "at the current configured offset"
                : `within ${Math.abs(predictedLag - measuredMeanMs).toFixed(1)} ms of the click grid`}
              . Saved values persist in this browser and feed the play page&apos;s HitDetector
              immediately.
            </p>
            {saved ? (
              <p className="inline-success" role="status">
                Calibration saved. The play page now uses {finalAudioOffset} ms audio +{" "}
                {finalInputOffset} ms input offset.
              </p>
            ) : null}
          </div>
          <footer className="cal-footer">
            <button type="button" className="btn btn-chip btn-ghost" onClick={() => setStep(2)}>
              ← Back to input offset
            </button>
            <button type="button" className="btn btn-primary" onClick={applyCalibration}>
              Apply &amp; save calibration
            </button>
          </footer>
        </div>
      ) : null}
    </div>
  );

  if (variant === "page") {
    return <div className="calibration-page-shell">{card}</div>;
  }

  return (
    <div
      className="modal-backdrop"
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) {
          stopAudio();
          onClose();
        }
      }}
    >
      {card}
    </div>
  );
}
