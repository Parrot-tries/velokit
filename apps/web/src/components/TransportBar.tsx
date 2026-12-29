"use client";

import { useRef, useState, type ChangeEvent, type Ref } from "react";

export const PRACTICE_SPEEDS = [0.5, 0.65, 0.75, 0.85, 1, 1.1, 1.25] as const;

export interface TransportBarProps {
  chartTitle: string;
  chartArtist: string;
  transportState: "stopped" | "playing" | "paused";
  speed: number;
  durationSec: number;
  timeDisplayRef: Ref<HTMLSpanElement>;
  loopEnabled: boolean;
  loopStartSec: number | null;
  loopEndSec: number | null;
  offsetMs: number;
  metronome: boolean;
  guide: boolean;
  countIn: boolean;
  audioName: string | null;
  telemetryOpen: boolean;
  onPlayPause: () => void;
  onStop: () => void;
  onSpeedChange: (speed: number) => void;
  onToggleLoop: () => void;
  onSetLoopPoint: (which: "a" | "b") => void;
  onClearLoop: () => void;
  onOffsetChange: (offsetMs: number) => void;
  onToggleMetronome: () => void;
  onToggleGuide: () => void;
  onToggleCountIn: () => void;
  onAudioUpload: (file: File) => void;
  onMidiImport: (file: File) => void;
  onOpenCalibration: () => void;
  onOpenMidiLearn: () => void;
  onToggleTelemetry: () => void;
  onExportChart: () => void;
}

export function formatTransportTime(seconds: number): string {
  const safe = Number.isFinite(seconds) ? Math.max(0, seconds) : 0;
  const minutes = Math.floor(safe / 60);
  const remaining = safe - minutes * 60;
  return `${String(minutes).padStart(2, "0")}:${remaining.toFixed(2).padStart(5, "0")}`;
}

function PlayIcon() {
  return (
    <svg viewBox="0 0 20 20" width="18" height="18" aria-hidden="true">
      <path d="M6 3.8v12.4L16.2 10 6 3.8Z" fill="currentColor" />
    </svg>
  );
}

function PauseIcon() {
  return (
    <svg viewBox="0 0 20 20" width="18" height="18" aria-hidden="true">
      <rect x="5" y="4" width="3.6" height="12" rx="1" fill="currentColor" />
      <rect x="11.4" y="4" width="3.6" height="12" rx="1" fill="currentColor" />
    </svg>
  );
}

function StopIcon() {
  return (
    <svg viewBox="0 0 20 20" width="16" height="16" aria-hidden="true">
      <rect x="5" y="5" width="10" height="10" rx="1.8" fill="currentColor" />
    </svg>
  );
}

function LoopIcon() {
  return (
    <svg viewBox="0 0 20 20" width="16" height="16" aria-hidden="true">
      <path
        d="M4 8.2V7.4A2.4 2.4 0 0 1 6.4 5h8.2m0 0-2.3-2.2M14.6 5l-2.3 2.2M16 11.8v.8a2.4 2.4 0 0 1-2.4 2.4H5.4m0 0 2.3 2.2M5.4 15l2.3-2.2"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function clampOffset(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(-500, Math.min(500, Math.round(value)));
}

export function TransportBar({
  chartTitle,
  chartArtist,
  transportState,
  speed,
  durationSec,
  timeDisplayRef,
  loopEnabled,
  loopStartSec,
  loopEndSec,
  offsetMs,
  metronome,
  guide,
  countIn,
  audioName,
  telemetryOpen,
  onPlayPause,
  onStop,
  onSpeedChange,
  onToggleLoop,
  onSetLoopPoint,
  onClearLoop,
  onOffsetChange,
  onToggleMetronome,
  onToggleGuide,
  onToggleCountIn,
  onAudioUpload,
  onMidiImport,
  onOpenCalibration,
  onOpenMidiLearn,
  onToggleTelemetry,
  onExportChart,
}: TransportBarProps) {
  const audioInputRef = useRef<HTMLInputElement | null>(null);
  const midiInputRef = useRef<HTMLInputElement | null>(null);
  const [showMore, setShowMore] = useState(false);
  const isPlaying = transportState === "playing";
  const hasLoopRange = loopStartSec !== null && loopEndSec !== null && loopEndSec > loopStartSec;

  const handleAudioChange = (event: ChangeEvent<HTMLInputElement>): void => {
    const file = event.target.files?.[0];
    if (file) onAudioUpload(file);
    event.target.value = "";
  };

  const handleMidiChange = (event: ChangeEvent<HTMLInputElement>): void => {
    const file = event.target.files?.[0];
    if (file) onMidiImport(file);
    event.target.value = "";
  };

  return (
    <section className="transport-panel" aria-label="Transport and practice controls">
      <div className="transport-head">
        <div className="transport-track">
          <span className="eyebrow">Now practicing</span>
          <div className="transport-title-row">
            <h2>{chartTitle}</h2>
            <span className="transport-artist">{chartArtist}</span>
          </div>
        </div>

        <div className="transport-main">
          <button
            type="button"
            className="btn btn-primary transport-play"
            onClick={onPlayPause}
            aria-label={
              isPlaying
                ? "Pause playback (Enter)"
                : transportState === "paused"
                  ? "Resume playback (Enter)"
                  : "Play playback (Enter)"
            }
            title={isPlaying ? "Pause (Enter)" : "Play (Enter)"}
          >
            {isPlaying ? <PauseIcon /> : <PlayIcon />}
            <span>{isPlaying ? "Pause" : transportState === "paused" ? "Resume" : "Play"}</span>
          </button>
          <button
            type="button"
            className="btn btn-icon"
            onClick={onStop}
            aria-label="Stop and return to start"
            title="Stop"
          >
            <StopIcon />
          </button>
          <span className="transport-time" ref={timeDisplayRef} aria-live="off">
            {formatTransportTime(0)} / {formatTransportTime(durationSec)}
          </span>
          <label className="transport-speed">
            <span className="sr-only">Practice speed</span>
            <select
              value={speed}
              onChange={(event) => onSpeedChange(Number(event.target.value))}
              aria-label="Practice speed"
            >
              {PRACTICE_SPEEDS.map((option) => (
                <option key={option} value={option}>
                  {option.toFixed(2).replace(/0$/, "").replace(/\.$/, "")}× speed
                  {option === 0.65 ? " (Easy)" : option === 1 ? " (Normal)" : ""}
                </option>
              ))}
            </select>
          </label>
          <button
            type="button"
            className={`btn btn-chip transport-more-toggle${showMore ? " is-active" : ""}`}
            aria-expanded={showMore}
            aria-controls="transport-more"
            onClick={() => setShowMore((open) => !open)}
          >
            {showMore ? "Hide more controls" : "More controls"}
          </button>
        </div>
      </div>

      {!showMore ? (
        <p className="transport-simple-hint">
          Just Play, then press Space on each block. Loop, metronome, count-in, offset and tools live
          under <strong>More controls</strong>.
        </p>
      ) : null}

      {showMore ? (
      <div className="transport-grid" id="transport-more">
        <div className="transport-group" role="group" aria-label="A-B loop">
          <span className="control-label">A-B loop</span>
          <div className="control-row">
            <button
              type="button"
              className={`btn btn-chip${loopEnabled ? " is-active" : ""}`}
              onClick={onToggleLoop}
              aria-pressed={loopEnabled}
              title="Toggle A-B loop"
            >
              <LoopIcon />
              {loopEnabled ? "Loop on" : "Loop off"}
            </button>
            <button type="button" className="btn btn-chip" onClick={() => onSetLoopPoint("a")}>
              Set A
            </button>
            <button type="button" className="btn btn-chip" onClick={() => onSetLoopPoint("b")}>
              Set B
            </button>
            <button
              type="button"
              className="btn btn-chip btn-ghost"
              onClick={onClearLoop}
              disabled={loopStartSec === null && loopEndSec === null}
            >
              Clear
            </button>
            <span className="loop-readout">
              A {loopStartSec === null ? "—" : formatTransportTime(loopStartSec)} · B{" "}
              {loopEndSec === null ? "—" : formatTransportTime(loopEndSec)}
            </span>
          </div>
        </div>

        <div className="transport-group" role="group" aria-label="Chart offset">
          <span className="control-label">Chart offset</span>
          <div className="control-row">
            <button
              type="button"
              className="btn btn-chip btn-square"
              onClick={() => onOffsetChange(clampOffset(offsetMs - 5))}
              aria-label="Decrease chart offset by 5 milliseconds"
            >
              −5
            </button>
            <label className="offset-field">
              <input
                type="number"
                inputMode="numeric"
                min={-500}
                max={500}
                step={1}
                value={offsetMs}
                onChange={(event) => onOffsetChange(clampOffset(Number(event.target.value)))}
                aria-label="Chart offset in milliseconds"
              />
              <span>ms</span>
            </label>
            <button
              type="button"
              className="btn btn-chip btn-square"
              onClick={() => onOffsetChange(clampOffset(offsetMs + 5))}
              aria-label="Increase chart offset by 5 milliseconds"
            >
              +5
            </button>
          </div>
        </div>

        <div className="transport-group" role="group" aria-label="Audio and guide">
          <span className="control-label">Sound</span>
          <div className="control-row">
            <button
              type="button"
              className={`btn btn-chip${metronome ? " is-active" : ""}`}
              onClick={onToggleMetronome}
              aria-pressed={metronome}
            >
              Metronome
            </button>
            <button
              type="button"
              className={`btn btn-chip${guide ? " is-active" : ""}`}
              onClick={onToggleGuide}
              aria-pressed={guide}
              title="Built-in drum hits that play the chart notes for you (off by default on recorded songs)"
            >
              Guide hits
            </button>
            <button
              type="button"
              className={`btn btn-chip${countIn ? " is-active" : ""}`}
              onClick={onToggleCountIn}
              aria-pressed={countIn}
              title="Play four metronome clicks before a fresh start from the top"
            >
              Count-in
            </button>
            <button
              type="button"
              className="btn btn-chip"
              onClick={() => audioInputRef.current?.click()}
              title="Decode a local WAV, MP3, FLAC or OGG file in this browser"
            >
              Load audio
            </button>
            <button
              type="button"
              className="btn btn-chip"
              onClick={() => midiInputRef.current?.click()}
            >
              Import MIDI
            </button>
            {audioName ? (
              <span className="audio-file-name" title={audioName}>
                {audioName}
              </span>
            ) : null}
          </div>
          <input
            ref={audioInputRef}
            type="file"
            className="sr-only"
            accept=".wav,.mp3,.flac,.ogg,audio/wav,audio/mpeg,audio/flac,audio/ogg"
            onChange={handleAudioChange}
            tabIndex={-1}
            aria-hidden="true"
          />
          <input
            ref={midiInputRef}
            type="file"
            className="sr-only"
            accept=".mid,.midi,audio/midi,audio/x-midi"
            onChange={handleMidiChange}
            tabIndex={-1}
            aria-hidden="true"
          />
        </div>

        <div className="transport-group" role="group" aria-label="Studio tools">
          <span className="control-label">Tools</span>
          <div className="control-row">
            <button
              type="button"
              className="btn btn-chip"
              onClick={onOpenCalibration}
              title="Guided audio and input offset calibration"
            >
              Calibrate
            </button>
            <button type="button" className="btn btn-chip" onClick={onOpenMidiLearn}>
              MIDI Learn
            </button>
            <button
              type="button"
              className={`btn btn-chip${telemetryOpen ? " is-active" : ""}`}
              onClick={onToggleTelemetry}
              aria-pressed={telemetryOpen}
            >
              Telemetry
            </button>
            <button
              type="button"
              className="btn btn-chip"
              onClick={onExportChart}
              title="Download the active chart as a .velokit.json file"
            >
              Export .velokit.json
            </button>
          </div>
        </div>
      </div>
      ) : null}
      {showMore && loopEnabled && !hasLoopRange ? (
        <p className="transport-hint" role="status">
          Loop is armed. Set A and B while practicing, then playback will wrap between them.
        </p>
      ) : null}
    </section>
  );
}
