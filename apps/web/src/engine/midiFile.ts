import {
  DEFAULT_KIT_MAPPING,
  DEFAULT_MIDI_MAPPING,
  MAX_BPM,
  MAX_CHART_DURATION_SEC,
  MAX_NOTES_PER_CHART,
  MIN_BPM,
  MIN_SAME_PAD_GAP_SEC,
  SCHEMA_VERSION,
  normalizeChart,
  type ChartNote,
  type ChartTempo,
  type DrumPadId,
  type TempoChange,
  type VeloKitChart,
} from "@velokit/chart-schema";

export type MidiImportErrorCode =
  | "TOO_SHORT"
  | "INVALID_HEADER"
  | "UNSUPPORTED_FORMAT"
  | "UNSUPPORTED_DIVISION"
  | "TRUNCATED"
  | "INVALID_VLQ"
  | "INVALID_DATA"
  | "TEMPO_RANGE"
  | "NO_PERCUSSION"
  | "TOO_LONG"
  | "TOO_MANY_NOTES"
  | "INVALID_CHART";

export class MidiImportError extends Error {
  readonly code: MidiImportErrorCode;

  constructor(code: MidiImportErrorCode, message: string) {
    super(message);
    this.name = "MidiImportError";
    this.code = code;
  }
}

interface RawEvent {
  tick: number;
  kind:
    | { type: "note-on"; note: number; velocity: number }
    | { type: "note-off"; note: number }
    | { type: "tempo"; usPerQuarter: number }
    | { type: "time-signature"; numerator: number; denominator: number };
}

interface TempoSegment {
  startTick: number;
  startSec: number;
  usPerQuarter: number;
}

interface DrumHit {
  tick: number;
  note: number;
  velocity: number;
  track: number;
  order: number;
}

const DEFAULT_US_PER_QUARTER = 500_000;
const TRAILING_SEC = 2.5;

function readU16(bytes: Uint8Array, offset: number): number | null {
  if (offset < 0 || offset + 2 > bytes.length) return null;
  return ((bytes[offset] ?? 0) << 8) | (bytes[offset + 1] ?? 0);
}

function readU32(bytes: Uint8Array, offset: number): number | null {
  if (offset < 0 || offset + 4 > bytes.length) return null;
  const a = bytes[offset] ?? 0;
  const b = bytes[offset + 1] ?? 0;
  const c = bytes[offset + 2] ?? 0;
  const d = bytes[offset + 3] ?? 0;
  return a * 0x1_000_000 + ((b << 16) | (c << 8) | d);
}

function matchesAscii(bytes: Uint8Array, offset: number, text: string): boolean {
  if (offset < 0 || offset + text.length > bytes.length) return false;
  for (let index = 0; index < text.length; index += 1) {
    if (bytes[offset + index] !== text.charCodeAt(index)) return false;
  }
  return true;
}

function readVlq(bytes: Uint8Array, state: { cursor: number }): number {
  let value = 0;
  for (let index = 0; index < 4; index += 1) {
    const byte = bytes[state.cursor];
    if (byte === undefined) throw new MidiImportError("TRUNCATED", "MIDI track ended inside a VLQ");
    state.cursor += 1;
    value = value * 128 + (byte & 0x7f);
    if ((byte & 0x80) === 0) return value;
  }
  throw new MidiImportError("INVALID_VLQ", "Variable-length quantity exceeds four bytes");
}

function readDataByte(bytes: Uint8Array, state: { cursor: number }): number {
  const byte = bytes[state.cursor];
  if (byte === undefined) {
    throw new MidiImportError("TRUNCATED", "MIDI track ended inside a channel message");
  }
  state.cursor += 1;
  if (byte >= 0x80) {
    throw new MidiImportError("INVALID_DATA", "Expected a channel data byte below 128");
  }
  return byte;
}

function channelDataBytes(status: number): number {
  const kind = status & 0xf0;
  return kind === 0xc0 || kind === 0xd0 ? 1 : 2;
}

function bpmFromUs(usPerQuarter: number): number {
  return 60_000_000 / usPerQuarter;
}

function parseTrack(data: Uint8Array): RawEvent[] {
  const events: RawEvent[] = [];
  const state = { cursor: 0 };
  let tick = 0;
  let runningStatus: number | null = null;

  while (state.cursor < data.length) {
    const delta = readVlq(data, state);
    tick += delta;
    const first = data[state.cursor];
    if (first === undefined) {
      throw new MidiImportError("TRUNCATED", "MIDI track ended before an event status byte");
    }

    if (first === 0xff) {
      state.cursor += 1;
      const metaType = data[state.cursor];
      if (metaType === undefined) {
        throw new MidiImportError("TRUNCATED", "Truncated meta event");
      }
      state.cursor += 1;
      const length = readVlq(data, state);
      const end = state.cursor + length;
      if (end > data.length) throw new MidiImportError("TRUNCATED", "Meta event payload is truncated");
      const payload = data.subarray(state.cursor, end);
      state.cursor = end;
      runningStatus = null;

      if (metaType === 0x51) {
        if (length !== 3) throw new MidiImportError("INVALID_DATA", "Tempo meta event must be 3 bytes");
        const usPerQuarter =
          ((payload[0] ?? 0) << 16) | ((payload[1] ?? 0) << 8) | (payload[2] ?? 0);
        if (usPerQuarter === 0) throw new MidiImportError("INVALID_DATA", "Tempo cannot be zero");
        events.push({ tick, kind: { type: "tempo", usPerQuarter } });
      } else if (metaType === 0x58) {
        const numerator = payload[0] ?? 0;
        const power = payload[1] ?? 0;
        const denominator = power <= 5 ? 2 ** power : 0;
        if (numerator >= 1 && numerator <= 16 && [1, 2, 4, 8, 16, 32].includes(denominator)) {
          events.push({ tick, kind: { type: "time-signature", numerator, denominator } });
        }
      } else if (metaType === 0x2f) {
        break;
      }
    } else if (first === 0xf0 || first === 0xf7) {
      state.cursor += 1;
      const length = readVlq(data, state);
      state.cursor += length;
      if (state.cursor > data.length) {
        throw new MidiImportError("TRUNCATED", "SysEx payload is truncated");
      }
      runningStatus = null;
    } else if (first >= 0xf0) {
      throw new MidiImportError("INVALID_DATA", `Unsupported MIDI status byte 0x${first.toString(16)}`);
    } else {
      let status: number;
      let data1: number;
      let data2 = 0;
      if (first >= 0x80) {
        state.cursor += 1;
        runningStatus = first;
        status = first;
        data1 = readDataByte(data, state);
        if (channelDataBytes(status) === 2) data2 = readDataByte(data, state);
      } else {
        if (runningStatus === null) {
          throw new MidiImportError("INVALID_DATA", "Data byte without running status");
        }
        status = runningStatus;
        data1 = readDataByte(data, state);
        if (channelDataBytes(status) === 2) data2 = readDataByte(data, state);
      }

      // Channel 10 (one-based) is zero-indexed channel 9.
      if ((status & 0x0f) === 9) {
        const kind = status & 0xf0;
        if (kind === 0x80) {
          events.push({ tick, kind: { type: "note-off", note: data1 } });
        } else if (kind === 0x90) {
          if (data2 === 0) events.push({ tick, kind: { type: "note-off", note: data1 } });
          else events.push({ tick, kind: { type: "note-on", note: data1, velocity: data2 } });
        }
      }
    }
  }
  return events;
}

function buildTempoSegments(tempos: Array<[number, number]>, ticksPerQuarter: number): TempoSegment[] {
  const segments: TempoSegment[] = [
    { startTick: 0, startSec: 0, usPerQuarter: DEFAULT_US_PER_QUARTER },
  ];
  for (const [tick, usPerQuarter] of tempos) {
    const last = segments[segments.length - 1];
    if (!last) break;
    if (tick === last.startTick) {
      last.usPerQuarter = usPerQuarter;
      continue;
    }
    const elapsedSec =
      ((tick - last.startTick) * last.usPerQuarter) / (ticksPerQuarter * 1_000_000);
    segments.push({ startTick: tick, startSec: last.startSec + elapsedSec, usPerQuarter });
  }
  return segments;
}

function tickToSeconds(tick: number, ticksPerQuarter: number, segments: TempoSegment[]): number {
  let active = segments[0];
  for (const segment of segments) {
    if (segment.startTick <= tick) active = segment;
    else break;
  }
  if (!active) return 0;
  return (
    active.startSec +
    ((tick - active.startTick) * active.usPerQuarter) / (ticksPerQuarter * 1_000_000)
  );
}

function slugify(title: string): string {
  const slug = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return slug ? `midi-${slug}` : "midi-import";
}

/**
 * Pure TypeScript SMF 0/1 reader used by the web client for local MIDI uploads. It mirrors
 * the Rust `velokit-core` parser so uploads work even when the optional WASM bundle has not
 * been built. Only channel-10 percussion mapped by the Chart v1 GM defaults is imported.
 */
export function parseMidiFile(input: Uint8Array | ArrayBuffer, rawTitle: string): VeloKitChart {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  if (bytes.length < 14) throw new MidiImportError("TOO_SHORT", "MIDI file is shorter than 14 bytes");
  if (!matchesAscii(bytes, 0, "MThd")) {
    throw new MidiImportError("INVALID_HEADER", "Missing MThd header chunk");
  }
  const headerLength = readU32(bytes, 4);
  if (headerLength === null || headerLength < 6) {
    throw new MidiImportError("INVALID_HEADER", "Invalid MIDI header length");
  }
  const headerEnd = 8 + headerLength;
  if (headerEnd > bytes.length) {
    throw new MidiImportError("INVALID_HEADER", "MIDI header extends past the end of the file");
  }
  const format = readU16(bytes, 8);
  const trackCount = readU16(bytes, 10);
  const division = readU16(bytes, 12);
  if (format === null || trackCount === null || division === null) {
    throw new MidiImportError("TOO_SHORT", "MIDI header is incomplete");
  }
  if (format !== 0 && format !== 1) {
    throw new MidiImportError("UNSUPPORTED_FORMAT", `SMF format ${format} is not supported`);
  }
  if (division === 0 || (division & 0x8000) !== 0) {
    throw new MidiImportError(
      "UNSUPPORTED_DIVISION",
      "SMPTE timing divisions are not supported; use ticks per quarter note",
    );
  }
  if (trackCount === 0) throw new MidiImportError("INVALID_HEADER", "MIDI declares zero tracks");

  const tracks: RawEvent[][] = [];
  let cursor = headerEnd;
  for (let trackIndex = 0; trackIndex < trackCount; trackIndex += 1) {
    if (!matchesAscii(bytes, cursor, "MTrk")) {
      throw new MidiImportError("TRUNCATED", `Missing MTrk chunk for track ${trackIndex}`);
    }
    const length = readU32(bytes, cursor + 4);
    if (length === null) {
      throw new MidiImportError("TRUNCATED", `Missing length for track ${trackIndex}`);
    }
    const start = cursor + 8;
    const end = start + length;
    if (end > bytes.length) {
      throw new MidiImportError("TRUNCATED", `Track ${trackIndex} extends past the file`);
    }
    tracks.push(parseTrack(bytes.subarray(start, end)));
    cursor = end;
  }

  const tempoByTick = new Map<number, number>();
  const timeSignatures: Array<{ tick: number; signature: [number, number] }> = [];
  for (const track of tracks) {
    for (const event of track) {
      if (event.kind.type === "tempo") tempoByTick.set(event.tick, event.kind.usPerQuarter);
      else if (event.kind.type === "time-signature") {
        timeSignatures.push({
          tick: event.tick,
          signature: [event.kind.numerator, event.kind.denominator],
        });
      }
    }
  }
  const sortedTempos = [...tempoByTick.entries()].sort((a, b) => a[0] - b[0]);
  const segments = buildTempoSegments(sortedTempos, division);
  const initialSegment = segments[0];
  if (!initialSegment) throw new MidiImportError("INVALID_HEADER", "Tempo map is empty");
  const initialBpm = bpmFromUs(initialSegment.usPerQuarter);
  if (!Number.isFinite(initialBpm) || initialBpm < MIN_BPM || initialBpm > MAX_BPM) {
    throw new MidiImportError(
      "TEMPO_RANGE",
      `Initial tempo ${initialBpm.toFixed(2)} BPM is outside the Chart v1 range ${MIN_BPM}-${MAX_BPM} BPM`,
    );
  }

  const hits: DrumHit[] = [];
  tracks.forEach((track, trackIndex) => {
    const active = new Map<number, Array<{ tick: number; velocity: number }>>();
    let order = 0;
    track.forEach((event) => {
      order += 1;
      if (event.kind.type === "note-on") {
        const queue = active.get(event.kind.note) ?? [];
        queue.push({ tick: event.tick, velocity: event.kind.velocity });
        active.set(event.kind.note, queue);
      } else if (event.kind.type === "note-off") {
        const queue = active.get(event.kind.note);
        const started = queue?.shift();
        if (started) {
          hits.push({
            tick: started.tick,
            note: event.kind.note,
            velocity: started.velocity,
            track: trackIndex,
            order,
          });
        }
      }
    });
    for (const [note, queue] of active) {
      for (const started of queue) {
        hits.push({ tick: started.tick, note, velocity: started.velocity, track: trackIndex, order });
      }
    }
  });

  hits.sort(
    (a, b) =>
      a.tick - b.tick || a.track - b.track || a.order - b.order || a.note - b.note,
  );

  const notes: ChartNote[] = [];
  const lastTimeByPad = new Map<DrumPadId, number>();
  let lastNoteTime = 0;
  for (const hit of hits) {
    const pad = DEFAULT_MIDI_MAPPING[hit.note];
    if (!pad) continue;
    const timeSec = tickToSeconds(hit.tick, division, segments);
    const previous = lastTimeByPad.get(pad);
    if (previous !== undefined && timeSec - previous < MIN_SAME_PAD_GAP_SEC - 1e-9) continue;
    if (notes.length >= MAX_NOTES_PER_CHART) {
      throw new MidiImportError("TOO_MANY_NOTES", "MIDI contains too many mapped percussion hits");
    }
    const note: ChartNote = {
      id: `midi-n${String(notes.length + 1).padStart(5, "0")}`,
      timeSec,
      pad,
      hand: "ANY",
      velocity: Math.round((hit.velocity / 127) * 1000) / 1000,
    };
    if (hit.velocity >= 112) note.accent = true;
    notes.push(note);
    lastTimeByPad.set(pad, timeSec);
    lastNoteTime = Math.max(lastNoteTime, timeSec);
  }

  if (notes.length === 0) {
    throw new MidiImportError(
      "NO_PERCUSSION",
      "No mapped channel-10 percussion notes were found in this MIDI file",
    );
  }
  const durationSec = Math.max(2, lastNoteTime + TRAILING_SEC);
  if (durationSec > MAX_CHART_DURATION_SEC) {
    throw new MidiImportError("TOO_LONG", "Song exceeds the 3600 second Chart v1 limit");
  }

  const beats: TempoChange[] = [];
  let previousBpm = initialBpm;
  for (const segment of segments.slice(1)) {
    if (segment.startSec > durationSec + 1e-6) break;
    const bpm = bpmFromUs(segment.usPerQuarter);
    if (!Number.isFinite(bpm) || bpm < MIN_BPM || bpm > MAX_BPM) {
      throw new MidiImportError(
        "TEMPO_RANGE",
        `Tempo ${bpm.toFixed(2)} BPM is outside the Chart v1 range ${MIN_BPM}-${MAX_BPM} BPM`,
      );
    }
    if (Math.abs(bpm - previousBpm) > 1e-9) {
      beats.push({ timeSec: segment.startSec, bpm });
      previousBpm = bpm;
    }
  }

  timeSignatures.sort((a, b) => a.tick - b.tick);
  const signature = timeSignatures[0]?.signature ?? [4, 4];
  const tempo: ChartTempo = { bpm: initialBpm, timeSignature: signature, beats };
  const title = rawTitle.trim().slice(0, 160) || "Imported MIDI";

  const draft: VeloKitChart = {
    schemaVersion: SCHEMA_VERSION,
    id: slugify(title),
    title,
    artist: "Imported MIDI",
    license: "User-supplied MIDI",
    difficulty: "intermediate",
    audio: { mode: "synth", durationSec, offsetMs: 0 },
    tempo,
    kitMapping: { ...DEFAULT_KIT_MAPPING },
    midiMapping: { ...DEFAULT_MIDI_MAPPING },
    notes,
  };

  try {
    return normalizeChart(draft);
  } catch (error) {
    const message = error instanceof Error ? error.message : "Chart validation failed";
    throw new MidiImportError("INVALID_CHART", message);
  }
}
