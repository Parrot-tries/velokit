"use client";

import { useEffect, useRef, useState } from "react";
import {
  DEFAULT_MIDI_MAPPING,
  PAD_DEFINITIONS,
  PAD_REGISTRY,
  cloneMidiMapping,
  type DrumPadId,
  type MidiMapping,
} from "@velokit/chart-schema";
import { midiBridge, type MidiBridgeState, type MidiLearnAssignment } from "@/engine/MidiBridge";

export interface MidiLearnModalProps {
  open: boolean;
  onClose: () => void;
  midiMapping: MidiMapping;
  velocityScale: number;
  onMappingChange: (mapping: MidiMapping) => void;
  onVelocityScaleChange: (scale: number) => void;
}

const NOTE_NAMES = ["C", "C♯", "D", "D♯", "E", "F", "F♯", "G", "G♯", "A", "A♯", "B"];

function noteName(note: number): string {
  const name = NOTE_NAMES[((note % 12) + 12) % 12] ?? "?";
  return `${name}${Math.floor(note / 12) - 1}`;
}

function notesForPad(mapping: MidiMapping, pad: DrumPadId): number[] {
  return Object.entries(mapping)
    .filter(([, mappedPad]) => mappedPad === pad)
    .map(([note]) => Number(note))
    .filter((note) => Number.isInteger(note))
    .sort((a, b) => a - b);
}

/**
 * Web MIDI manager UI: enable access, choose an input device, inspect incoming messages,
 * scale velocity, and assign any pad with one Learn click followed by a pad hit.
 */
export function MidiLearnModal({
  open,
  onClose,
  midiMapping,
  velocityScale,
  onMappingChange,
  onVelocityScaleChange,
}: MidiLearnModalProps) {
  const [midiState, setMidiState] = useState<MidiBridgeState>(() => midiBridge.getState());
  const mappingRef = useRef(midiMapping);
  mappingRef.current = midiMapping;
  const mappingChangeRef = useRef(onMappingChange);
  mappingChangeRef.current = onMappingChange;
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    if (!open) return;
    setMidiState(midiBridge.getState());
    const unsubscribeState = midiBridge.subscribeState((state) => setMidiState(state));
    const unsubscribeLearn = midiBridge.subscribeLearn((assignment: MidiLearnAssignment) => {
      const next: MidiMapping = {};
      for (const [key, pad] of Object.entries(mappingRef.current)) {
        const numeric = Number(key);
        if (Number.isInteger(numeric) && numeric !== assignment.note) next[numeric] = pad;
      }
      next[assignment.note] = assignment.pad;
      mappingChangeRef.current(next);
    });
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.key === "Escape") {
        event.preventDefault();
        midiBridge.cancelLearn();
        onCloseRef.current();
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => {
      unsubscribeState();
      unsubscribeLearn();
      window.removeEventListener("keydown", handleKeyDown);
      midiBridge.cancelLearn();
    };
  }, [open]);

  if (!open) return null;

  const permission = midiState.permission;
  const granted = permission === "granted";
  const armedPad = midiState.learnPad;

  const close = (): void => {
    midiBridge.cancelLearn();
    onClose();
  };

  const handleLearn = async (pad: DrumPadId): Promise<void> => {
    if (armedPad === pad) {
      midiBridge.cancelLearn();
      return;
    }
    if (!granted) {
      const ok = await midiBridge.enable();
      if (!ok) return;
    }
    midiBridge.armLearn(pad);
  };

  const resetDefaults = (): void => {
    midiBridge.cancelLearn();
    onMappingChange(cloneMidiMapping(DEFAULT_MIDI_MAPPING));
  };

  const errorBanner =
    permission === "unsupported"
      ? midiState.error ??
        "Web MIDI is not available in this browser. Keyboard input still works."
      : permission === "denied"
        ? midiState.error ??
          "MIDI access was denied. Allow MIDI permission in browser settings and retry."
        : midiState.error;

  return (
    <div
      className="modal-backdrop"
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) close();
      }}
    >
      <div
        className="modal-card midi-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="midi-learn-title"
      >
        <header className="modal-head">
          <div>
            <span className="eyebrow">Web MIDI</span>
            <h2 id="midi-learn-title">MIDI Learn</h2>
            <p className="calibration-lede">
              Enable MIDI, pick an input, then press <strong>Learn</strong> on a pad and hit it
              once. Assignments persist in this browser.
            </p>
          </div>
          <button type="button" className="btn btn-icon" onClick={close} aria-label="Close MIDI Learn">
            <svg viewBox="0 0 20 20" width="16" height="16" aria-hidden="true">
              <path d="M5 5l10 10M15 5 5 15" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
            </svg>
          </button>
        </header>

        {errorBanner ? (
          <div className="inline-alert midi-banner" role="alert">
            <span>{errorBanner}</span>
            {permission !== "unsupported" ? (
              <button
                type="button"
                className="btn btn-chip"
                onClick={() => void midiBridge.enable()}
                disabled={permission === "requesting"}
              >
                {permission === "requesting" ? "Requesting…" : "Retry access"}
              </button>
            ) : null}
          </div>
        ) : null}

        <div className="midi-toolbar">
          <div className="midi-toolbar-group">
            <span className="control-label">Access</span>
            <button
              type="button"
              className={`btn btn-chip${granted ? " is-active" : ""}`}
              onClick={() => void midiBridge.enable()}
              disabled={granted || permission === "requesting" || permission === "unsupported"}
            >
              {granted
                ? "MIDI connected"
                : permission === "requesting"
                  ? "Waiting for permission…"
                  : permission === "denied"
                    ? "Permission denied"
                    : "Enable MIDI"}
            </button>
          </div>
          <label className="midi-toolbar-group midi-device-select">
            <span className="control-label">Input device</span>
            <select
              value={midiState.selectedDeviceId ?? ""}
              onChange={(event) =>
                midiBridge.selectDevice(event.target.value === "" ? null : event.target.value)
              }
              disabled={!granted || midiState.devices.length === 0}
              aria-label="MIDI input device"
            >
              <option value="">
                {granted
                  ? midiState.devices.length > 0
                    ? `All connected inputs (${midiState.devices.length})`
                    : "No MIDI inputs detected"
                  : "Enable MIDI to list devices"}
              </option>
              {midiState.devices.map((device) => (
                <option key={device.id} value={device.id}>
                  {device.name} · {device.manufacturer}
                  {device.state === "disconnected" ? " (disconnected)" : ""}
                </option>
              ))}
            </select>
          </label>
          <label className="midi-toolbar-group midi-velocity">
            <span className="control-label">
              Velocity scale <strong>{velocityScale.toFixed(2)}×</strong>
            </span>
            <input
              type="range"
              min={0.5}
              max={1.6}
              step={0.05}
              value={velocityScale}
              onChange={(event) => onVelocityScaleChange(Number(event.target.value))}
              aria-label="MIDI velocity scale"
            />
          </label>
        </div>

        {armedPad ? (
          <div className="midi-armed" role="status">
            <span className="midi-armed-dot" style={{ backgroundColor: PAD_REGISTRY[armedPad].color }} />
            Listening for the next note-on to assign to <strong>{PAD_REGISTRY[armedPad].label}</strong>.
            <button type="button" className="btn btn-chip btn-ghost" onClick={() => midiBridge.cancelLearn()}>
              Cancel
            </button>
          </div>
        ) : null}

        <div className="midi-grid">
          <section aria-label="Pad MIDI assignments">
            <div className="section-heading">
              <h3>Pad assignments</h3>
              <span className="section-meta">note number · name</span>
            </div>
            <div className="midi-pad-list">
              {PAD_DEFINITIONS.map((pad) => {
                const notes = notesForPad(midiMapping, pad.id);
                const armed = armedPad === pad.id;
                return (
                  <div
                    key={pad.id}
                    className={`midi-pad-row${armed ? " is-armed" : ""}`}
                    style={armed ? { borderColor: pad.color } : undefined}
                  >
                    <span className="pad-dot" style={{ backgroundColor: pad.color }} aria-hidden="true" />
                    <div className="midi-pad-info">
                      <strong>{pad.label}</strong>
                      <div className="midi-note-chips">
                        {notes.length > 0 ? (
                          notes.map((note) => (
                            <span key={note} className="midi-note-chip">
                              {note} · {noteName(note)}
                            </span>
                          ))
                        ) : (
                          <span className="midi-note-chip is-empty">Unassigned</span>
                        )}
                      </div>
                    </div>
                    <button
                      type="button"
                      className={`btn btn-chip${armed ? " is-active" : ""}`}
                      onClick={() => void handleLearn(pad.id)}
                      aria-pressed={armed}
                      aria-label={armed ? `Cancel learning ${pad.label}` : `Learn ${pad.label}`}
                    >
                      {armed ? "Waiting…" : "Learn"}
                    </button>
                  </div>
                );
              })}
            </div>
          </section>

          <section aria-label="Incoming MIDI monitor">
            <div className="section-heading">
              <h3>Live monitor</h3>
              <span className="section-meta">last {midiState.messages.length} messages</span>
            </div>
            <div className="midi-monitor" role="log" aria-live="polite" aria-label="Incoming MIDI messages">
              {midiState.messages.length === 0 ? (
                <p className="midi-monitor-empty">
                  {granted
                    ? "Play a pad or twist a knob to see messages here."
                    : "Enable MIDI access to watch incoming messages."}
                </p>
              ) : (
                <table className="telemetry-table midi-monitor-table">
                  <thead>
                    <tr>
                      <th scope="col">t (s)</th>
                      <th scope="col">Type</th>
                      <th scope="col">Ch</th>
                      <th scope="col">Note</th>
                      <th scope="col">Vel / Val</th>
                      <th scope="col">Pad</th>
                    </tr>
                  </thead>
                  <tbody>
                    {midiState.messages.map((message) => (
                      <tr key={message.id}>
                        <td>{(message.receivedAtMs / 1000).toFixed(2)}</td>
                        <td>
                          {message.kind === "noteon"
                            ? "Note on"
                            : message.kind === "noteoff"
                              ? "Note off"
                              : `CC ${message.controller ?? "—"}`}
                        </td>
                        <td>{message.channel}</td>
                        <td>
                          {message.note === null
                            ? "—"
                            : `${message.note} · ${noteName(message.note)}`}
                        </td>
                        <td>{message.kind === "cc" ? (message.value ?? 0) : message.velocity}</td>
                        <td>
                          {message.mappedPad ? (
                            <span
                              className="monitor-pad-tag"
                              style={{ color: PAD_REGISTRY[message.mappedPad].color }}
                            >
                              {PAD_REGISTRY[message.mappedPad].shortLabel}
                            </span>
                          ) : (
                            "—"
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </div>
            <p className="telemetry-note">
              VeloKit listens to note-on messages on every channel of the selected input and
              applies your pad map. Velocity is <code>raw / 127 × scale</code>, clamped to 1.
              Firefox and some Safari versions do not expose Web MIDI; keyboard play remains
              fully available there.
            </p>
          </section>
        </div>

        <footer className="modal-footer">
          <button type="button" className="btn btn-chip btn-ghost" onClick={resetDefaults}>
            Reset to GM defaults
          </button>
          <button type="button" className="btn btn-primary" onClick={close}>
            Done
          </button>
        </footer>
      </div>
    </div>
  );
}
