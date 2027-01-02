//! Pure SMF 0/1 reader used by the web client for local MIDI uploads.
//!
//! Ported from `apps/web/src/engine/midiFile.ts`. Only channel-10 percussion mapped
//! by the Chart v1 GM defaults is imported. Error codes, messages and event ordering
//! mirror the TypeScript implementation byte for byte.

use crate::jsnum::{js_round, js_to_fixed};
use crate::schema::{
    default_kit_mapping, default_midi_mapping, AudioMode, Chart, ChartAudio, ChartNote, ChartTempo,
    Difficulty, DrumPad, Hand, TempoChange, MAX_BPM, MAX_CHART_DURATION_SEC, MAX_NOTES_PER_CHART,
    MIN_BPM, MIN_SAME_PAD_GAP_SEC, SCHEMA_VERSION,
};
use crate::validate::js_trim;
use crate::validators::{js_json_pretty, normalize_chart};
use std::collections::{BTreeMap, HashMap, VecDeque};
use std::fmt;

const DEFAULT_US_PER_QUARTER: u32 = 500_000;
const TRAILING_SEC: f64 = 2.5;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum MidiImportErrorCode {
    TooShort,
    InvalidHeader,
    UnsupportedFormat,
    UnsupportedDivision,
    Truncated,
    InvalidVlq,
    InvalidData,
    TempoRange,
    NoPercussion,
    TooLong,
    TooManyNotes,
    InvalidChart,
}

impl MidiImportErrorCode {
    pub const fn as_str(self) -> &'static str {
        match self {
            MidiImportErrorCode::TooShort => "TOO_SHORT",
            MidiImportErrorCode::InvalidHeader => "INVALID_HEADER",
            MidiImportErrorCode::UnsupportedFormat => "UNSUPPORTED_FORMAT",
            MidiImportErrorCode::UnsupportedDivision => "UNSUPPORTED_DIVISION",
            MidiImportErrorCode::Truncated => "TRUNCATED",
            MidiImportErrorCode::InvalidVlq => "INVALID_VLQ",
            MidiImportErrorCode::InvalidData => "INVALID_DATA",
            MidiImportErrorCode::TempoRange => "TEMPO_RANGE",
            MidiImportErrorCode::NoPercussion => "NO_PERCUSSION",
            MidiImportErrorCode::TooLong => "TOO_LONG",
            MidiImportErrorCode::TooManyNotes => "TOO_MANY_NOTES",
            MidiImportErrorCode::InvalidChart => "INVALID_CHART",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MidiImportError {
    pub code: MidiImportErrorCode,
    pub message: String,
}

impl MidiImportError {
    fn new(code: MidiImportErrorCode, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }
}

impl fmt::Display for MidiImportError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(&self.message)
    }
}

impl std::error::Error for MidiImportError {}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum RawEventKind {
    NoteOn { note: u8, velocity: u8 },
    NoteOff { note: u8 },
    Tempo { us_per_quarter: u32 },
    TimeSignature { numerator: u8, denominator: u8 },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct RawEvent {
    tick: u64,
    kind: RawEventKind,
}

#[derive(Debug, Clone, Copy)]
struct TempoSegment {
    start_tick: u64,
    start_sec: f64,
    us_per_quarter: u32,
}

#[derive(Debug, Clone, Copy)]
struct DrumHit {
    tick: u64,
    note: u8,
    velocity: u8,
    track: usize,
    order: usize,
}

fn read_u16(bytes: &[u8], offset: usize) -> Option<u16> {
    if offset.checked_add(2)? > bytes.len() {
        return None;
    }
    Some((u16::from(*bytes.get(offset)?) << 8) | u16::from(*bytes.get(offset + 1)?))
}

fn read_u32(bytes: &[u8], offset: usize) -> Option<u32> {
    if offset.checked_add(4)? > bytes.len() {
        return None;
    }
    let a = u64::from(*bytes.get(offset)?);
    let b = u64::from(*bytes.get(offset + 1)?);
    let c = u64::from(*bytes.get(offset + 2)?);
    let d = u64::from(*bytes.get(offset + 3)?);
    let value = a * 0x1_000_000 + ((b << 16) | (c << 8) | d);
    u32::try_from(value).ok()
}

fn matches_ascii(bytes: &[u8], offset: usize, text: &[u8]) -> bool {
    let Some(end) = offset.checked_add(text.len()) else {
        return false;
    };
    if end > bytes.len() {
        return false;
    }
    bytes.get(offset..end) == Some(text)
}

fn read_vlq(data: &[u8], cursor: &mut usize) -> Result<u64, MidiImportError> {
    let mut value: u64 = 0;
    for _ in 0..4 {
        let Some(&byte) = data.get(*cursor) else {
            return Err(MidiImportError::new(
                MidiImportErrorCode::Truncated,
                "MIDI track ended inside a VLQ",
            ));
        };
        *cursor += 1;
        value = value * 128 + u64::from(byte & 0x7f);
        if byte & 0x80 == 0 {
            return Ok(value);
        }
    }
    Err(MidiImportError::new(
        MidiImportErrorCode::InvalidVlq,
        "Variable-length quantity exceeds four bytes",
    ))
}

fn read_data_byte(data: &[u8], cursor: &mut usize) -> Result<u8, MidiImportError> {
    let Some(&byte) = data.get(*cursor) else {
        return Err(MidiImportError::new(
            MidiImportErrorCode::Truncated,
            "MIDI track ended inside a channel message",
        ));
    };
    *cursor += 1;
    if byte >= 0x80 {
        return Err(MidiImportError::new(
            MidiImportErrorCode::InvalidData,
            "Expected a channel data byte below 128",
        ));
    }
    Ok(byte)
}

const fn channel_data_bytes(status: u8) -> usize {
    match status & 0xf0 {
        0xc0 | 0xd0 => 1,
        _ => 2,
    }
}

fn parse_track(data: &[u8]) -> Result<Vec<RawEvent>, MidiImportError> {
    let mut events = Vec::new();
    let mut cursor = 0usize;
    let mut tick: u64 = 0;
    let mut running_status: Option<u8> = None;

    while cursor < data.len() {
        let delta = read_vlq(data, &mut cursor)?;
        tick = tick.wrapping_add(delta);
        let Some(&first) = data.get(cursor) else {
            return Err(MidiImportError::new(
                MidiImportErrorCode::Truncated,
                "MIDI track ended before an event status byte",
            ));
        };

        if first == 0xff {
            cursor += 1;
            let Some(&meta_type) = data.get(cursor) else {
                return Err(MidiImportError::new(
                    MidiImportErrorCode::Truncated,
                    "Truncated meta event",
                ));
            };
            cursor += 1;
            let length = usize::try_from(read_vlq(data, &mut cursor)?).unwrap_or(usize::MAX);
            let Some(end) = cursor.checked_add(length) else {
                return Err(MidiImportError::new(
                    MidiImportErrorCode::Truncated,
                    "Meta event payload is truncated",
                ));
            };
            if end > data.len() {
                return Err(MidiImportError::new(
                    MidiImportErrorCode::Truncated,
                    "Meta event payload is truncated",
                ));
            }
            let payload = data.get(cursor..end).unwrap_or(&[]);
            cursor = end;
            running_status = None;

            match meta_type {
                0x51 => {
                    if length != 3 {
                        return Err(MidiImportError::new(
                            MidiImportErrorCode::InvalidData,
                            "Tempo meta event must be 3 bytes",
                        ));
                    }
                    let a = payload.first().copied().unwrap_or(0);
                    let b = payload.get(1).copied().unwrap_or(0);
                    let c = payload.get(2).copied().unwrap_or(0);
                    let us_per_quarter = (u32::from(a) << 16) | (u32::from(b) << 8) | u32::from(c);
                    if us_per_quarter == 0 {
                        return Err(MidiImportError::new(
                            MidiImportErrorCode::InvalidData,
                            "Tempo cannot be zero",
                        ));
                    }
                    events.push(RawEvent {
                        tick,
                        kind: RawEventKind::Tempo { us_per_quarter },
                    });
                }
                0x58 => {
                    let numerator = payload.first().copied().unwrap_or(0);
                    let power = payload.get(1).copied().unwrap_or(0);
                    let denominator: u8 = if power <= 5 { 1u8 << power } else { 0 };
                    if (1..=16).contains(&numerator)
                        && matches!(denominator, 1 | 2 | 4 | 8 | 16 | 32)
                    {
                        events.push(RawEvent {
                            tick,
                            kind: RawEventKind::TimeSignature {
                                numerator,
                                denominator,
                            },
                        });
                    }
                }
                0x2f => break,
                _ => {}
            }
        } else if first == 0xf0 || first == 0xf7 {
            cursor += 1;
            let length = usize::try_from(read_vlq(data, &mut cursor)?).unwrap_or(usize::MAX);
            let Some(end) = cursor.checked_add(length) else {
                return Err(MidiImportError::new(
                    MidiImportErrorCode::Truncated,
                    "SysEx payload is truncated",
                ));
            };
            cursor = end;
            if cursor > data.len() {
                return Err(MidiImportError::new(
                    MidiImportErrorCode::Truncated,
                    "SysEx payload is truncated",
                ));
            }
            running_status = None;
        } else if first >= 0xf0 {
            return Err(MidiImportError::new(
                MidiImportErrorCode::InvalidData,
                format!("Unsupported MIDI status byte 0x{first:x}"),
            ));
        } else {
            let (status, data1, data2);
            if first >= 0x80 {
                cursor += 1;
                running_status = Some(first);
                status = first;
                data1 = read_data_byte(data, &mut cursor)?;
                data2 = if channel_data_bytes(status) == 2 {
                    read_data_byte(data, &mut cursor)?
                } else {
                    0
                };
            } else {
                let Some(active_status) = running_status else {
                    return Err(MidiImportError::new(
                        MidiImportErrorCode::InvalidData,
                        "Data byte without running status",
                    ));
                };
                status = active_status;
                data1 = read_data_byte(data, &mut cursor)?;
                data2 = if channel_data_bytes(status) == 2 {
                    read_data_byte(data, &mut cursor)?
                } else {
                    0
                };
            }

            // Channel 10 (one-based) is zero-indexed channel 9.
            if status & 0x0f == 9 {
                match status & 0xf0 {
                    0x80 => events.push(RawEvent {
                        tick,
                        kind: RawEventKind::NoteOff { note: data1 },
                    }),
                    0x90 => {
                        if data2 == 0 {
                            events.push(RawEvent {
                                tick,
                                kind: RawEventKind::NoteOff { note: data1 },
                            });
                        } else {
                            events.push(RawEvent {
                                tick,
                                kind: RawEventKind::NoteOn {
                                    note: data1,
                                    velocity: data2,
                                },
                            });
                        }
                    }
                    _ => {}
                }
            }
        }
    }
    Ok(events)
}

fn build_tempo_segments(tempos: &[(u64, u32)], ticks_per_quarter: u16) -> Vec<TempoSegment> {
    let mut segments = vec![TempoSegment {
        start_tick: 0,
        start_sec: 0.0,
        us_per_quarter: DEFAULT_US_PER_QUARTER,
    }];
    let ticks = f64::from(ticks_per_quarter);
    for &(tick, us_per_quarter) in tempos {
        let Some(last) = segments.last().copied() else {
            break;
        };
        if tick == last.start_tick {
            if let Some(segment) = segments.last_mut() {
                segment.us_per_quarter = us_per_quarter;
            }
            continue;
        }
        let elapsed_sec = ((tick - last.start_tick) as f64 * f64::from(last.us_per_quarter))
            / (ticks * 1_000_000.0);
        segments.push(TempoSegment {
            start_tick: tick,
            start_sec: last.start_sec + elapsed_sec,
            us_per_quarter,
        });
    }
    segments
}

fn tick_to_seconds(tick: u64, ticks_per_quarter: u16, segments: &[TempoSegment]) -> f64 {
    let mut active: Option<TempoSegment> = None;
    for &segment in segments {
        if segment.start_tick <= tick {
            active = Some(segment);
        } else {
            break;
        }
    }
    let Some(active) = active else {
        return 0.0;
    };
    active.start_sec
        + ((tick - active.start_tick) as f64 * f64::from(active.us_per_quarter))
            / (f64::from(ticks_per_quarter) * 1_000_000.0)
}

fn slugify(title: &str) -> String {
    let mut replaced = String::new();
    let mut pending_dash = false;
    for ch in title.chars().flat_map(char::to_lowercase) {
        if ch.is_ascii_lowercase() || ch.is_ascii_digit() {
            replaced.push(ch);
            pending_dash = false;
        } else if !pending_dash {
            replaced.push('-');
            pending_dash = true;
        }
    }
    let slug: String = replaced
        .trim_matches('-')
        .chars()
        .take(48)
        .collect::<String>()
        .trim_end_matches('-')
        .to_owned();
    if slug.is_empty() {
        "midi-import".to_owned()
    } else {
        format!("midi-{slug}")
    }
}

fn bpm_from_us(us_per_quarter: u32) -> f64 {
    60_000_000.0 / f64::from(us_per_quarter)
}

/// JavaScript `String.prototype.slice(0, maxUnits)` over UTF-16 code units.
fn js_slice_utf16(value: &str, max_units: usize) -> String {
    let units: Vec<u16> = value.encode_utf16().take(max_units).collect();
    String::from_utf16_lossy(&units)
}

fn chart_error_message(issues: &[crate::validate::ZodIssue]) -> String {
    let value = serde_json::to_value(issues).unwrap_or(serde_json::Value::Null);
    js_json_pretty(&value)
}

/// Pure SMF 0/1 reader producing a normalized Chart v1 document.
pub fn parse_midi_file(input: &[u8], raw_title: &str) -> Result<Chart, MidiImportError> {
    let bytes = input;
    if bytes.len() < 14 {
        return Err(MidiImportError::new(
            MidiImportErrorCode::TooShort,
            "MIDI file is shorter than 14 bytes",
        ));
    }
    if !matches_ascii(bytes, 0, b"MThd") {
        return Err(MidiImportError::new(
            MidiImportErrorCode::InvalidHeader,
            "Missing MThd header chunk",
        ));
    }
    let Some(header_length) = read_u32(bytes, 4) else {
        return Err(MidiImportError::new(
            MidiImportErrorCode::InvalidHeader,
            "Invalid MIDI header length",
        ));
    };
    if header_length < 6 {
        return Err(MidiImportError::new(
            MidiImportErrorCode::InvalidHeader,
            "Invalid MIDI header length",
        ));
    }
    let header_end = 8usize
        .checked_add(header_length as usize)
        .filter(|end| *end <= bytes.len());
    let Some(header_end) = header_end else {
        return Err(MidiImportError::new(
            MidiImportErrorCode::InvalidHeader,
            "MIDI header extends past the end of the file",
        ));
    };
    let format = read_u16(bytes, 8);
    let track_count = read_u16(bytes, 10);
    let division = read_u16(bytes, 12);
    let (Some(format), Some(track_count), Some(division)) = (format, track_count, division) else {
        return Err(MidiImportError::new(
            MidiImportErrorCode::TooShort,
            "MIDI header is incomplete",
        ));
    };
    if format != 0 && format != 1 {
        return Err(MidiImportError::new(
            MidiImportErrorCode::UnsupportedFormat,
            format!("SMF format {format} is not supported"),
        ));
    }
    if division == 0 || division & 0x8000 != 0 {
        return Err(MidiImportError::new(
            MidiImportErrorCode::UnsupportedDivision,
            "SMPTE timing divisions are not supported; use ticks per quarter note",
        ));
    }
    if track_count == 0 {
        return Err(MidiImportError::new(
            MidiImportErrorCode::InvalidHeader,
            "MIDI declares zero tracks",
        ));
    }

    let mut tracks: Vec<Vec<RawEvent>> = Vec::with_capacity(usize::from(track_count));
    let mut cursor = header_end;
    for track_index in 0..track_count {
        if !matches_ascii(bytes, cursor, b"MTrk") {
            return Err(MidiImportError::new(
                MidiImportErrorCode::Truncated,
                format!("Missing MTrk chunk for track {track_index}"),
            ));
        }
        let Some(length) = read_u32(bytes, cursor + 4) else {
            return Err(MidiImportError::new(
                MidiImportErrorCode::Truncated,
                format!("Missing length for track {track_index}"),
            ));
        };
        let start = cursor + 8;
        let end = start.checked_add(length as usize);
        let chunk = end
            .filter(|end| *end <= bytes.len())
            .and_then(|end| bytes.get(start..end).map(|slice| (end, slice)));
        let Some((end, chunk)) = chunk else {
            return Err(MidiImportError::new(
                MidiImportErrorCode::Truncated,
                format!("Track {track_index} extends past the file"),
            ));
        };
        tracks.push(parse_track(chunk)?);
        cursor = end;
    }

    let mut tempo_by_tick: BTreeMap<u64, u32> = BTreeMap::new();
    let mut time_signatures: Vec<(u64, [u8; 2])> = Vec::new();
    for track in &tracks {
        for event in track {
            match event.kind {
                RawEventKind::Tempo { us_per_quarter } => {
                    tempo_by_tick.insert(event.tick, us_per_quarter);
                }
                RawEventKind::TimeSignature {
                    numerator,
                    denominator,
                } => time_signatures.push((event.tick, [numerator, denominator])),
                _ => {}
            }
        }
    }
    let sorted_tempos: Vec<(u64, u32)> = tempo_by_tick.into_iter().collect();
    let segments = build_tempo_segments(&sorted_tempos, division);
    let Some(initial_segment) = segments.first().copied() else {
        return Err(MidiImportError::new(
            MidiImportErrorCode::InvalidHeader,
            "Tempo map is empty",
        ));
    };
    let initial_bpm = bpm_from_us(initial_segment.us_per_quarter);
    if !initial_bpm.is_finite() || initial_bpm < MIN_BPM || initial_bpm > MAX_BPM {
        return Err(MidiImportError::new(
            MidiImportErrorCode::TempoRange,
            format!(
                "Initial tempo {} BPM is outside the Chart v1 range {MIN_BPM}-{MAX_BPM} BPM",
                js_to_fixed(initial_bpm, 2)
            ),
        ));
    }

    let mut hits: Vec<DrumHit> = Vec::new();
    for (track_index, track) in tracks.iter().enumerate() {
        let mut active: BTreeMap<u8, VecDeque<(u64, u8)>> = BTreeMap::new();
        let mut order = 0usize;
        for event in track {
            order += 1;
            match event.kind {
                RawEventKind::NoteOn { note, velocity } => {
                    active
                        .entry(note)
                        .or_default()
                        .push_back((event.tick, velocity));
                }
                RawEventKind::NoteOff { note } => {
                    if let Some(queue) = active.get_mut(&note) {
                        if let Some((start_tick, start_velocity)) = queue.pop_front() {
                            hits.push(DrumHit {
                                tick: start_tick,
                                note,
                                velocity: start_velocity,
                                track: track_index,
                                order,
                            });
                        }
                    }
                }
                _ => {}
            }
        }
        for (note, queue) in active {
            for (start_tick, start_velocity) in queue {
                hits.push(DrumHit {
                    tick: start_tick,
                    note,
                    velocity: start_velocity,
                    track: track_index,
                    order,
                });
            }
        }
    }

    hits.sort_by(|a, b| {
        a.tick
            .cmp(&b.tick)
            .then_with(|| a.track.cmp(&b.track))
            .then_with(|| a.order.cmp(&b.order))
            .then_with(|| a.note.cmp(&b.note))
    });

    let gm_mapping = default_midi_mapping();
    let mut notes: Vec<ChartNote> = Vec::new();
    let mut last_time_by_pad: HashMap<DrumPad, f64> = HashMap::new();
    let mut last_note_time = 0.0_f64;
    for hit in &hits {
        let Some(&pad) = gm_mapping.get(&hit.note) else {
            continue;
        };
        let time_sec = tick_to_seconds(hit.tick, division, &segments);
        if let Some(&previous) = last_time_by_pad.get(&pad) {
            if time_sec - previous < MIN_SAME_PAD_GAP_SEC - 1e-9 {
                continue;
            }
        }
        if notes.len() >= MAX_NOTES_PER_CHART {
            return Err(MidiImportError::new(
                MidiImportErrorCode::TooManyNotes,
                "MIDI contains too many mapped percussion hits",
            ));
        }
        let velocity = js_round((f64::from(hit.velocity) / 127.0) * 1000.0) / 1000.0;
        notes.push(ChartNote {
            id: format!("midi-n{:05}", notes.len() + 1),
            time_sec,
            pad,
            hand: Hand::Any,
            velocity,
            accent: if hit.velocity >= 112 {
                Some(true)
            } else {
                None
            },
        });
        last_time_by_pad.insert(pad, time_sec);
        last_note_time = last_note_time.max(time_sec);
    }

    if notes.is_empty() {
        return Err(MidiImportError::new(
            MidiImportErrorCode::NoPercussion,
            "No mapped channel-10 percussion notes were found in this MIDI file",
        ));
    }
    let duration_sec = 2.0_f64.max(last_note_time + TRAILING_SEC);
    if duration_sec > MAX_CHART_DURATION_SEC {
        return Err(MidiImportError::new(
            MidiImportErrorCode::TooLong,
            "Song exceeds the 3600 second Chart v1 limit",
        ));
    }

    let mut beats: Vec<TempoChange> = Vec::new();
    let mut previous_bpm = initial_bpm;
    for segment in segments.iter().skip(1) {
        if segment.start_sec > duration_sec + 1e-6 {
            break;
        }
        let bpm = bpm_from_us(segment.us_per_quarter);
        if !bpm.is_finite() || bpm < MIN_BPM || bpm > MAX_BPM {
            return Err(MidiImportError::new(
                MidiImportErrorCode::TempoRange,
                format!(
                    "Tempo {} BPM is outside the Chart v1 range {MIN_BPM}-{MAX_BPM} BPM",
                    js_to_fixed(bpm, 2)
                ),
            ));
        }
        if (bpm - previous_bpm).abs() > 1e-9 {
            beats.push(TempoChange {
                time_sec: segment.start_sec,
                bpm,
            });
            previous_bpm = bpm;
        }
    }

    time_signatures.sort_by_key(|(tick, _)| *tick);
    let signature = time_signatures
        .first()
        .map(|(_, signature)| *signature)
        .unwrap_or([4, 4]);
    let trimmed = js_trim(raw_title);
    let title = if trimmed.is_empty() {
        "Imported MIDI".to_owned()
    } else {
        js_slice_utf16(trimmed, 160)
    };
    let draft = Chart {
        schema_version: SCHEMA_VERSION,
        id: slugify(&title),
        title: title.clone(),
        artist: "Imported MIDI".to_owned(),
        license: "User-supplied MIDI".to_owned(),
        difficulty: Difficulty::Intermediate,
        audio: ChartAudio {
            mode: AudioMode::Synth,
            url: None,
            duration_sec,
            offset_ms: 0.0,
        },
        tempo: ChartTempo {
            bpm: initial_bpm,
            time_signature: signature,
            beats,
            origin_sec: None,
        },
        kit_mapping: default_kit_mapping(),
        midi_mapping: default_midi_mapping(),
        notes,
    };
    let value = serde_json::to_value(&draft).map_err(|error| {
        MidiImportError::new(MidiImportErrorCode::InvalidChart, error.to_string())
    })?;
    normalize_chart(&value).map_err(|issues| {
        MidiImportError::new(
            MidiImportErrorCode::InvalidChart,
            chart_error_message(&issues),
        )
    })
}

/// Convenience wrapper for callers holding a `Chart` title limit without JS semantics.
pub fn import_midi(input: &[u8], title: &str) -> Result<Chart, MidiImportError> {
    parse_midi_file(input, title)
}
