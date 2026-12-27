"use client";

import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
} from "react";
import {
  DRUM_PAD_IDS,
  PAD_DEFINITIONS,
  PAD_REGISTRY,
  SNAP_BEAT_STEPS,
  SNAP_DIVISIONS,
  buildTimelineGrid,
  chartToJson,
  createNoteId,
  normalizeChart,
  snapTimeToGrid,
  stepTimeByGrid,
  validateChart,
  type ChartNote,
  type DrumPadId,
  type Hand,
  type SnapDivision,
  type VeloKitChart,
} from "@velokit/chart-schema";

export interface ChartTimelineEditorProps {
  chart: VeloKitChart;
  onChange: (chart: VeloKitChart) => void;
  /** Normalized mono peak amplitudes (0..1) covering the chart duration. */
  peaks?: Float32Array | null;
  audioLabel?: string | null;
}

const LANE_HEIGHT = 42;
const HEADER_HEIGHT = 68;
const WAVEFORM_HEIGHT = 38;
const MIN_ZOOM = 40;
const MAX_ZOOM = 320;
const MAX_GRID_LINES = 6000;
const MAX_WAVEFORM_BACKING_WIDTH = 16384;

const SNAP_LABELS: Record<SnapDivision, string> = {
  "1/4": "1/4 · quarter notes",
  "1/8": "1/8 · eighth notes",
  "1/16": "1/16 · sixteenth notes",
  "1/32": "1/32 · thirty-second notes",
  "1/8T": "1/8T · eighth-note triplets",
  "1/16T": "1/16T · sixteenth-note triplets",
};

const HAND_OPTIONS: readonly Hand[] = ["L", "ANY", "R"];

function clamp(value: number, minimum: number, maximum: number): number {
  return Math.min(maximum, Math.max(minimum, value));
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

/** Triggers a browser download of the canonical `.velokit.json` chart file. */
export function downloadChartAsJson(chart: VeloKitChart): void {
  if (typeof document === "undefined") return;
  const canonical = normalizeChart(chart);
  const blob = new Blob([chartToJson(canonical)], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = `${canonical.id}.velokit.json`;
  anchor.rel = "noopener";
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1500);
}

function firstErrorMessage(chart: VeloKitChart, notes: ChartNote[]): { chart: VeloKitChart | null; error: string | null } {
  const result = validateChart({ ...chart, notes });
  if (!result.valid || !result.chart) {
    return {
      chart: null,
      error: result.errors[0]?.message ?? "That edit produced an invalid chart.",
    };
  }
  return { chart: result.chart, error: null };
}

/**
 * Multi-lane timeline chart editor. Editing works on a local chart copy supplied by the
 * parent; every mutation runs through `validateChart` so overlaps, duplicate ids and
 * out-of-range notes are rejected with a readable message instead of corrupting state.
 */
export function ChartTimelineEditor({ chart, onChange, peaks = null, audioLabel = null }: ChartTimelineEditorProps) {
  const [snap, setSnap] = useState<SnapDivision>("1/16");
  const [zoom, setZoom] = useState(140);
  const [tool, setTool] = useState<"select" | "add">("select");
  const [armedPad, setArmedPad] = useState<DrumPadId>("snare");
  const [selectedNoteId, setSelectedNoteId] = useState<string | null>(null);
  const [editError, setEditError] = useState<string | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const lanesRef = useRef<HTMLDivElement | null>(null);
  const waveformRef = useRef<HTMLCanvasElement | null>(null);
  const previousChartIdRef = useRef(chart.id);

  const durationSec = Math.max(0.5, chart.audio.durationSec);
  const timelineWidth = Math.max(480, Math.round(durationSec * zoom));
  const lanesHeight = LANE_HEIGHT * PAD_DEFINITIONS.length;

  const selectedNote = useMemo(
    () => chart.notes.find((note) => note.id === selectedNoteId) ?? null,
    [chart.notes, selectedNoteId],
  );

  useEffect(() => {
    if (selectedNoteId && !chart.notes.some((note) => note.id === selectedNoteId)) {
      setSelectedNoteId(null);
    }
  }, [chart.notes, selectedNoteId]);

  useEffect(() => {
    if (previousChartIdRef.current !== chart.id) {
      previousChartIdRef.current = chart.id;
      setSelectedNoteId(null);
      setEditError(null);
      if (scrollRef.current) scrollRef.current.scrollLeft = 0;
    }
  }, [chart.id]);

  const pxPerBeat = zoom * (60 / chart.tempo.bpm);
  const snapStepPx = pxPerBeat * SNAP_BEAT_STEPS[snap];
  const gridDivision: SnapDivision =
    snapStepPx >= 5 ? snap : pxPerBeat >= 11 ? "1/8" : "1/4";

  const gridLines = useMemo(
    () =>
      buildTimelineGrid(
        { ...chart.tempo, beats: chart.tempo.beats },
        0,
        durationSec,
        gridDivision,
        MAX_GRID_LINES,
      ),
    [chart.tempo, durationSec, gridDivision],
  );

  const barLabelEvery = useMemo(() => {
    const beatsPerBar = Math.max(1, chart.tempo.timeSignature[0]);
    const barWidthPx = pxPerBeat * beatsPerBar;
    if (!(barWidthPx > 0)) return 1;
    return Math.max(1, 2 ** Math.ceil(Math.log2(52 / barWidthPx)));
  }, [chart.tempo.timeSignature, pxPerBeat]);

  const barLabels = useMemo(
    () =>
      gridLines.filter(
        (line) =>
          line.kind === "bar" &&
          line.barNumber !== null &&
          (line.barNumber - 1) % barLabelEvery === 0,
      ),
    [gridLines, barLabelEvery],
  );

  const noteWidth = clamp(snapStepPx * 0.9, 12, 82);
  const sixteenthPx = zoom * (60 / chart.tempo.bpm) * 0.25;

  // Waveform strip.
  useEffect(() => {
    const canvas = waveformRef.current;
    if (!canvas) return;
    const backingWidth = Math.max(1, Math.min(MAX_WAVEFORM_BACKING_WIDTH, Math.round(timelineWidth)));
    const backingHeight = WAVEFORM_HEIGHT * 2;
    if (canvas.width !== backingWidth) canvas.width = backingWidth;
    if (canvas.height !== backingHeight) canvas.height = backingHeight;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.clearRect(0, 0, backingWidth, backingHeight);
    const mid = backingHeight / 2;
    ctx.fillStyle = "rgba(148, 163, 184, 0.2)";
    ctx.fillRect(0, mid - 0.5, backingWidth, 1);

    if (!peaks || peaks.length === 0) {
      ctx.fillStyle = "rgba(148, 163, 184, 0.55)";
      ctx.font = `600 18px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace`;
      ctx.textAlign = "left";
      ctx.textBaseline = "middle";
      ctx.fillText(
        "No local waveform loaded — upload audio above to align peaks with the grid",
        16,
        mid,
      );
      return;
    }

    const gradient = ctx.createLinearGradient(0, 0, backingWidth, 0);
    gradient.addColorStop(0, "rgba(75, 215, 255, 0.72)");
    gradient.addColorStop(0.5, "rgba(100, 245, 200, 0.68)");
    gradient.addColorStop(1, "rgba(246, 161, 58, 0.7)");
    ctx.fillStyle = gradient;
    for (let x = 0; x < backingWidth; x += 2) {
      const peakIndex = Math.min(peaks.length - 1, Math.floor((x / backingWidth) * peaks.length));
      const raw = peaks[peakIndex] ?? 0;
      const amplitude = Math.pow(clamp(Math.abs(raw), 0, 1), 0.78);
      const halfHeight = Math.max(1.5, amplitude * (mid - 4));
      ctx.fillRect(x, mid - halfHeight, 2, halfHeight * 2);
    }
  }, [peaks, timelineWidth]);

  const commitNotes = (notes: ChartNote[], selectAfter: string | null | undefined = undefined): boolean => {
    const { chart: nextChart, error } = firstErrorMessage(chart, notes);
    if (!nextChart) {
      setEditError(error);
      return false;
    }
    setEditError(null);
    onChange(nextChart);
    if (selectAfter !== undefined) setSelectedNoteId(selectAfter);
    return true;
  };

  const armPad = (pad: DrumPadId): void => {
    setArmedPad(pad);
    setTool("add");
    setEditError(null);
  };

  const addNoteAt = (pad: DrumPadId, rawTimeSec: number): void => {
    const snapped = snapTimeToGrid(chart.tempo, Math.max(0, rawTimeSec), snap);
    const timeSec = Math.round(clamp(snapped, 0, Math.max(0, durationSec - 0.001)) * 1_000_000) / 1_000_000;
    const id = createNoteId(chart.notes, timeSec, pad);
    const newNote: ChartNote = { id, timeSec, pad, hand: "ANY", velocity: 0.85 };
    if (commitNotes([...chart.notes, newNote], id)) {
      setArmedPad(pad);
    }
  };

  const updateSelected = (patch: Partial<ChartNote>): void => {
    if (!selectedNote) return;
    const notes = chart.notes.map((note) =>
      note.id === selectedNote.id ? { ...note, ...patch } : note,
    );
    commitNotes(notes, selectedNote.id);
  };

  const deleteSelected = (): void => {
    if (!selectedNote) return;
    if (commitNotes(chart.notes.filter((note) => note.id !== selectedNote.id), null)) {
      setEditError(null);
    }
  };

  const nudgeSelected = (direction: -1 | 1): void => {
    if (!selectedNote) return;
    const rawNext = stepTimeByGrid(chart.tempo, selectedNote.timeSec, snap, direction);
    const next = Math.round(clamp(rawNext, 0, Math.max(0, durationSec - 0.001)) * 1_000_000) / 1_000_000;
    if (Math.abs(next - selectedNote.timeSec) < 1e-9) return;
    updateSelected({ timeSec: next });
  };

  const handleLaneClick = (event: ReactMouseEvent<HTMLDivElement>): void => {
    if (tool !== "add") return;
    const lanes = lanesRef.current;
    if (!lanes) return;
    const rect = lanes.getBoundingClientRect();
    const x = event.clientX - rect.left;
    const y = event.clientY - rect.top;
    const laneIndex = clamp(Math.floor(y / LANE_HEIGHT), 0, PAD_DEFINITIONS.length - 1);
    const pad = PAD_DEFINITIONS[laneIndex]?.id;
    if (!pad) return;
    addNoteAt(pad, Math.max(0, x) / zoom);
  };

  const handleEditorKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>): void => {
    if (isTypingTarget(event.target)) return;
    if (!selectedNote) return;
    if (event.key === "Delete" || event.key === "Backspace") {
      event.preventDefault();
      deleteSelected();
    } else if (event.key === "ArrowLeft") {
      event.preventDefault();
      nudgeSelected(-1);
    } else if (event.key === "ArrowRight") {
      event.preventDefault();
      nudgeSelected(1);
    }
  };

  return (
    <div className="timeline-editor" onKeyDown={handleEditorKeyDown}>
      <div className="tl-toolbar">
        <div className="tl-tool-group" role="group" aria-label="Edit mode">
          <button
            type="button"
            className={`btn btn-chip${tool === "select" ? " is-active" : ""}`}
            onClick={() => setTool("select")}
            aria-pressed={tool === "select"}
          >
            Select
          </button>
          <button
            type="button"
            className={`btn btn-chip${tool === "add" ? " is-active" : ""}`}
            onClick={() => setTool("add")}
            aria-pressed={tool === "add"}
          >
            + Add notes
          </button>
        </div>

        <label className="tl-field">
          <span className="control-label">Snap</span>
          <select
            value={snap}
            onChange={(event) => setSnap(event.target.value as SnapDivision)}
            aria-label="Grid snap division"
          >
            {SNAP_DIVISIONS.map((division) => (
              <option key={division} value={division}>
                {SNAP_LABELS[division]}
              </option>
            ))}
          </select>
        </label>

        <label className="tl-field tl-zoom">
          <span className="control-label">Zoom · {zoom} px/s</span>
          <input
            type="range"
            min={MIN_ZOOM}
            max={MAX_ZOOM}
            step={5}
            value={zoom}
            onChange={(event) => setZoom(Number(event.target.value))}
            aria-label="Timeline zoom in pixels per second"
          />
        </label>

        <div className="tl-toolbar-spacer" />

        <span className="tl-count" aria-live="polite">
          {chart.notes.length} notes · {durationSec.toFixed(1)} s
        </span>
        <button type="button" className="btn btn-chip" onClick={() => downloadChartAsJson(chart)}>
          Export .velokit.json
        </button>
      </div>

      <div className="tl-mode-hint" role="status">
        {tool === "add" ? (
          <>
            <span className="dot" style={{ backgroundColor: PAD_REGISTRY[armedPad].color }} />
            Add mode: click any lane to place a note on that lane&apos;s pad, snapped to{" "}
            <b>{snap}</b>. The <b>{PAD_REGISTRY[armedPad].label}</b> lane is highlighted. Click
            an existing note to edit it.
          </>
        ) : (
          <>
            Select mode: click a note to edit it, or click a lane label on the left to arm Add
            mode for that pad. With a note selected, use ← / → to nudge and Delete to remove.
          </>
        )}
      </div>

      <div className="tl-board">
        <div className="tl-labels" style={{ width: 124 }}>
          <div className="tl-corner" style={{ height: HEADER_HEIGHT }}>
            <span>Pad</span>
            <small>{audioLabel ?? "No local audio"}</small>
          </div>
          {PAD_DEFINITIONS.map((pad) => (
            <button
              key={pad.id}
              type="button"
              className={`tl-label-row${tool === "add" && armedPad === pad.id ? " is-armed" : ""}`}
              style={{ height: LANE_HEIGHT }}
              onClick={() => armPad(pad.id)}
              title={`Arm Add mode for ${pad.label}`}
              aria-label={`Add ${pad.label} notes`}
            >
              <span className="pad-dot" style={{ backgroundColor: pad.color }} aria-hidden="true" />
              <span className="tl-label-name">{pad.shortLabel}</span>
              <span className="tl-label-full">{pad.label}</span>
            </button>
          ))}
        </div>

        <div className="tl-scroll" ref={scrollRef} tabIndex={0} aria-label="Scrollable chart timeline">
          <div className="tl-canvas" style={{ width: timelineWidth }}>
            <div className="tl-header" style={{ height: HEADER_HEIGHT }}>
              <canvas
                ref={waveformRef}
                className="tl-waveform"
                style={{ height: WAVEFORM_HEIGHT }}
                aria-hidden="true"
              />
              <div className="tl-ruler" style={{ height: HEADER_HEIGHT - WAVEFORM_HEIGHT }}>
                {barLabels.map((line) => (
                  <span
                    key={`bar-label-${line.barNumber ?? line.timeSec}`}
                    className="tl-bar-label"
                    style={{ left: line.timeSec * zoom + 5 }}
                  >
                    {line.barNumber}
                  </span>
                ))}
              </div>
            </div>

            <div
              className={`tl-lanes${tool === "add" ? " is-add-mode" : ""}`}
              ref={lanesRef}
              style={{ height: lanesHeight, cursor: tool === "add" ? "crosshair" : "default" }}
              onClick={handleLaneClick}
              role="presentation"
            >
              {PAD_DEFINITIONS.map((pad) => (
                <div
                  key={pad.id}
                  className="tl-lane-bg"
                  style={{
                    top: pad.laneIndex * LANE_HEIGHT,
                    height: LANE_HEIGHT,
                    backgroundColor:
                      tool === "add" && armedPad === pad.id
                        ? `${pad.color}14`
                        : pad.laneIndex % 2 === 0
                          ? "rgba(255,255,255,0.018)"
                          : "transparent",
                  }}
                />
              ))}

              {gridLines.map((line, index) => (
                <div
                  key={`${line.timeSec.toFixed(5)}-${index}`}
                  className={`tl-grid-line tl-grid-${line.kind}`}
                  style={{ left: line.timeSec * zoom }}
                  aria-hidden="true"
                />
              ))}

              {chart.notes.map((note) => {
                const definition = PAD_REGISTRY[note.pad];
                const isSelected = note.id === selectedNoteId;
                const showHand = noteWidth >= 21 && note.hand !== "ANY";
                const showLabel = noteWidth >= 50;
                const label = `${definition.label} at ${note.timeSec.toFixed(3)} s · hand ${note.hand} · velocity ${Math.round(note.velocity * 100)}%`;
                return (
                  <button
                    key={note.id}
                    type="button"
                    className={`tl-note${isSelected ? " is-selected" : ""}${note.accent ? " is-accent" : ""}${
                      note.hand !== "ANY" ? ` hand-${note.hand.toLowerCase()}` : ""
                    }`}
                    style={{
                      left: note.timeSec * zoom,
                      top: definition.laneIndex * LANE_HEIGHT + (LANE_HEIGHT - 24) / 2,
                      width: noteWidth,
                      height: 24,
                      backgroundColor: definition.color,
                      boxShadow: isSelected
                        ? `0 0 0 2px #070b12, 0 0 0 4px ${definition.color}, 0 0 18px ${definition.glow}`
                        : undefined,
                    }}
                    onClick={(event) => {
                      event.stopPropagation();
                      setSelectedNoteId(note.id);
                      setEditError(null);
                    }}
                    aria-label={label}
                    aria-pressed={isSelected}
                    title={label}
                  >
                    {showLabel ? <span className="tl-note-label">{definition.shortLabel}</span> : null}
                    {showHand ? <span className="tl-note-hand">{note.hand}</span> : null}
                    {note.accent && noteWidth < 26 ? <span className="tl-note-accent-dot" /> : null}
                  </button>
                );
              })}
            </div>
          </div>
        </div>
      </div>

      {editError ? (
        <p className="inline-alert tl-error" role="alert">
          {editError}
        </p>
      ) : null}

      <div className="tl-inspector" aria-live="polite">
        {selectedNote ? (
          <>
            <div className="tl-inspector-title">
              <span
                className="pad-dot"
                style={{ backgroundColor: PAD_REGISTRY[selectedNote.pad].color }}
                aria-hidden="true"
              />
              <div>
                <strong>{PAD_REGISTRY[selectedNote.pad].label}</strong>
                <small>{selectedNote.id}</small>
              </div>
            </div>

            <label className="tl-field">
              <span className="control-label">Pad</span>
              <select
                value={selectedNote.pad}
                onChange={(event) => updateSelected({ pad: event.target.value as DrumPadId })}
                aria-label="Selected note pad"
              >
                {DRUM_PAD_IDS.map((pad) => (
                  <option key={pad} value={pad}>
                    {PAD_REGISTRY[pad].label}
                  </option>
                ))}
              </select>
            </label>

            <div className="tl-field">
              <span className="control-label">Sticking</span>
              <div className="segmented" role="group" aria-label="Sticking hand">
                {HAND_OPTIONS.map((hand) => (
                  <button
                    key={hand}
                    type="button"
                    className={selectedNote.hand === hand ? "is-active" : ""}
                    onClick={() => updateSelected({ hand })}
                    aria-pressed={selectedNote.hand === hand}
                  >
                    {hand}
                  </button>
                ))}
              </div>
            </div>

            <label className="tl-field tl-time-field">
              <span className="control-label">Time (s)</span>
              <div className="control-row">
                <button
                  type="button"
                  className="btn btn-chip btn-square"
                  onClick={() => nudgeSelected(-1)}
                  aria-label="Nudge selected note earlier by one grid step"
                >
                  ←
                </button>
                <input
                  type="number"
                  min={0}
                  max={durationSec}
                  step={0.001}
                  value={Number(selectedNote.timeSec.toFixed(3))}
                  onChange={(event) => {
                    const parsed = Number(event.target.value);
                    if (!Number.isFinite(parsed)) return;
                    const next = Math.round(clamp(parsed, 0, Math.max(0, durationSec - 0.001)) * 1_000_000) / 1_000_000;
                    updateSelected({ timeSec: next });
                  }}
                  aria-label="Selected note time in seconds"
                />
                <button
                  type="button"
                  className="btn btn-chip btn-square"
                  onClick={() => nudgeSelected(1)}
                  aria-label="Nudge selected note later by one grid step"
                >
                  →
                </button>
              </div>
            </label>

            <label className="tl-field tl-velocity-field">
              <span className="control-label">Velocity · {Math.round(selectedNote.velocity * 100)}%</span>
              <input
                type="range"
                min={0.05}
                max={1}
                step={0.01}
                value={selectedNote.velocity}
                onChange={(event) => updateSelected({ velocity: Number(event.target.value) })}
                aria-label="Selected note velocity"
              />
            </label>

            <label className="tl-check">
              <input
                type="checkbox"
                checked={selectedNote.accent === true}
                onChange={(event) => updateSelected({ accent: event.target.checked })}
              />
              <span>Accent</span>
            </label>

            <button type="button" className="btn btn-chip btn-danger" onClick={deleteSelected}>
              Delete note
            </button>
          </>
        ) : (
          <div className="tl-inspector-empty">
            <span className="eyebrow">Inspector</span>
            <p>
              Select a note to edit its pad, time, L/R sticking, velocity and accent. Notes
              snap to {snap}; at {zoom} px/s a sixteenth note spans {sixteenthPx.toFixed(1)} px.
            </p>
          </div>
        )}
      </div>
    </div>
  );
}
