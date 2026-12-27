//! Standard MIDI File (Format 0/1) parser for channel 10 percussion.
//!
//! Produces a canonical VeloKit Chart v1 document using the General MIDI percussion
//! defaults. No file I/O, no network access, no `unwrap()` in parsing paths.

use crate::schema::{
    default_kit_mapping, default_midi_mapping, AudioMode, Chart, ChartAudio, ChartNote, ChartTempo,
    Difficulty, DrumPad, Hand, TempoChange, MAX_BPM, MAX_CHART_DURATION_SEC, MIN_BPM,
    MIN_SAME_PAD_GAP_SEC, SCHEMA_VERSION,
};
use crate::validate::validate_chart;
use std::collections::{BTreeMap, VecDeque};
use std::fmt;

const DEFAULT_TEMPO_US: u32 = 500_000;
const TRAILING_SEC: f64 = 2.5;

#[derive(Debug, Clone, PartialEq)]
pub enum MidiError {
    TooShort,
    InvalidHeader(&'static str),
    UnsupportedFormat(u16),
    UnsupportedDivision(u16),
    MissingTrack(u16),
    TruncatedTrack(u16),
    InvalidVlq,
    InvalidRunningStatus,
    InvalidDataByte,
    InvalidDataStatus(u8),
    InvalidTempo(u32),
    TempoOutOfRange(f64),
    NoPercussionNotes,
    ChartTooLong,
    InvalidChart(String),
}

impl fmt::Display for MidiError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            MidiError::TooShort => write!(formatter, "MIDI data is too short to contain a header"),
            MidiError::InvalidHeader(reason) => write!(formatter, "invalid MIDI header: {reason}"),
            MidiError::UnsupportedFormat(format) => write!(
                formatter,
                "unsupported SMF format {format}; only Format 0 and Format 1 are supported"
            ),
            MidiError::UnsupportedDivision(division) => write!(
                formatter,
                "unsupported timing division 0x{division:04X}; SMPTE divisions are not supported"
            ),
            MidiError::MissingTrack(track) => {
                write!(formatter, "track chunk {track} is missing or truncated")
            }
            MidiError::TruncatedTrack(track) => {
                write!(formatter, "track {track} ended unexpectedly")
            }
            MidiError::InvalidVlq => write!(formatter, "invalid variable-length quantity"),
            MidiError::InvalidRunningStatus => {
                write!(formatter, "data byte encountered without a running status")
            }
            MidiError::InvalidDataByte => write!(formatter, "channel data byte exceeds 127"),
            MidiError::InvalidDataStatus(status) => {
                write!(formatter, "unsupported MIDI status byte 0x{status:02X}")
            }
            MidiError::InvalidTempo(value) => {
                write!(
                    formatter,
                    "tempo meta event has an invalid microsecond value ({value})"
                )
            }
            MidiError::TempoOutOfRange(bpm) => write!(
                formatter,
                "tempo {bpm:.2} BPM falls outside the Chart v1 range {MIN_BPM}-{MAX_BPM} BPM"
            ),
            MidiError::NoPercussionNotes => write!(
                formatter,
                "no mapped channel-10 percussion notes were found in the MIDI file"
            ),
            MidiError::ChartTooLong => write!(
                formatter,
                "song exceeds the Chart v1 maximum duration of {MAX_CHART_DURATION_SEC:.0} seconds"
            ),
            MidiError::InvalidChart(reason) => {
                write!(formatter, "generated chart failed validation: {reason}")
            }
        }
    }
}

impl std::error::Error for MidiError {}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum TrackEventKind {
    NoteOn { note: u8, velocity: u8 },
    NoteOff { note: u8 },
    Tempo { us_per_quarter: u32 },
    TimeSignature { numerator: u8, denominator: u8 },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct TrackEvent {
    tick: u64,
    kind: TrackEventKind,
}

#[derive(Debug, Clone, Copy)]
struct TempoSegment {
    start_tick: u64,
    start_sec: f64,
    us_per_quarter: u32,
}

impl TempoSegment {
    fn bpm(self) -> f64 {
        60_000_000.0 / f64::from(self.us_per_quarter)
    }
}

fn read_u16_be(bytes: &[u8], offset: usize) -> Option<u16> {
    let slice = bytes.get(offset..offset + 2)?;
    Some(u16::from_be_bytes([*slice.first()?, *slice.get(1)?]))
}

fn read_u32_be(bytes: &[u8], offset: usize) -> Option<u32> {
    let slice = bytes.get(offset..offset + 4)?;
    Some(u32::from_be_bytes([
        *slice.first()?,
        *slice.get(1)?,
        *slice.get(2)?,
        *slice.get(3)?,
    ]))
}

fn read_vlq(data: &[u8], cursor: &mut usize) -> Result<u64, MidiError> {
    let mut value: u64 = 0;
    for _ in 0..4 {
        let byte = *data.get(*cursor).ok_or(MidiError::InvalidVlq)?;
        *cursor += 1;
        value = (value << 7) | u64::from(byte & 0x7F);
        if byte & 0x80 == 0 {
            return Ok(value);
        }
    }
    Err(MidiError::InvalidVlq)
}

fn read_data_byte(data: &[u8], cursor: &mut usize) -> Result<u8, MidiError> {
    let byte = *data.get(*cursor).ok_or(MidiError::InvalidDataByte)?;
    *cursor += 1;
    if byte >= 0x80 {
        return Err(MidiError::InvalidDataByte);
    }
    Ok(byte)
}

const fn channel_data_bytes(status: u8) -> usize {
    match status & 0xF0 {
        0xC0 | 0xD0 => 1,
        _ => 2,
    }
}

fn parse_track(data: &[u8], track_index: u16) -> Result<Vec<TrackEvent>, MidiError> {
    let mut events = Vec::new();
    let mut cursor = 0usize;
    let mut tick: u64 = 0;
    let mut running_status: Option<u8> = None;

    while cursor < data.len() {
        let delta =
            read_vlq(data, &mut cursor).map_err(|_| MidiError::TruncatedTrack(track_index))?;
        tick = tick
            .checked_add(delta)
            .ok_or(MidiError::TruncatedTrack(track_index))?;
        let first = *data
            .get(cursor)
            .ok_or(MidiError::TruncatedTrack(track_index))?;

        if first == 0xFF {
            cursor += 1;
            let meta_type = *data
                .get(cursor)
                .ok_or(MidiError::TruncatedTrack(track_index))?;
            cursor += 1;
            let length = usize::try_from(
                read_vlq(data, &mut cursor).map_err(|_| MidiError::TruncatedTrack(track_index))?,
            )
            .map_err(|_| MidiError::TruncatedTrack(track_index))?;
            let end = cursor
                .checked_add(length)
                .ok_or(MidiError::TruncatedTrack(track_index))?;
            let payload = data
                .get(cursor..end)
                .ok_or(MidiError::TruncatedTrack(track_index))?;
            cursor = end;
            running_status = None;

            match meta_type {
                0x51 => {
                    if length != 3 {
                        return Err(MidiError::InvalidTempo(0));
                    }
                    let a = payload.first().copied().unwrap_or(0);
                    let b = payload.get(1).copied().unwrap_or(0);
                    let c = payload.get(2).copied().unwrap_or(0);
                    let us_per_quarter = (u32::from(a) << 16) | (u32::from(b) << 8) | u32::from(c);
                    if us_per_quarter == 0 {
                        return Err(MidiError::InvalidTempo(0));
                    }
                    events.push(TrackEvent {
                        tick,
                        kind: TrackEventKind::Tempo { us_per_quarter },
                    });
                }
                0x58 => {
                    let numerator = payload.first().copied().unwrap_or(0);
                    let denominator_power = payload.get(1).copied().unwrap_or(0);
                    let denominator = 1u8.checked_shl(u32::from(denominator_power));
                    if (1..=16).contains(&numerator)
                        && matches!(denominator, Some(1 | 2 | 4 | 8 | 16 | 32))
                    {
                        if let Some(denominator) = denominator {
                            events.push(TrackEvent {
                                tick,
                                kind: TrackEventKind::TimeSignature {
                                    numerator,
                                    denominator,
                                },
                            });
                        }
                    }
                }
                0x2F => break,
                _ => {}
            }
        } else if first == 0xF0 || first == 0xF7 {
            cursor += 1;
            let length = usize::try_from(
                read_vlq(data, &mut cursor).map_err(|_| MidiError::TruncatedTrack(track_index))?,
            )
            .map_err(|_| MidiError::TruncatedTrack(track_index))?;
            cursor = cursor
                .checked_add(length)
                .filter(|end| *end <= data.len())
                .ok_or(MidiError::TruncatedTrack(track_index))?;
            running_status = None;
        } else if first >= 0xF0 {
            return Err(MidiError::InvalidDataStatus(first));
        } else {
            let (status, data1, data2) = if first >= 0x80 {
                cursor += 1;
                running_status = Some(first);
                let data1 = read_data_byte(data, &mut cursor)?;
                let data2 = if channel_data_bytes(first) == 2 {
                    read_data_byte(data, &mut cursor)?
                } else {
                    0
                };
                (first, data1, data2)
            } else {
                let Some(status) = running_status else {
                    return Err(MidiError::InvalidRunningStatus);
                };
                let data1 = read_data_byte(data, &mut cursor)?;
                let data2 = if channel_data_bytes(status) == 2 {
                    read_data_byte(data, &mut cursor)?
                } else {
                    0
                };
                (status, data1, data2)
            };

            // MIDI channel 10 is zero-indexed channel 9.
            if status & 0x0F == 9 {
                match status & 0xF0 {
                    0x80 => events.push(TrackEvent {
                        tick,
                        kind: TrackEventKind::NoteOff { note: data1 },
                    }),
                    0x90 => {
                        if data2 == 0 {
                            events.push(TrackEvent {
                                tick,
                                kind: TrackEventKind::NoteOff { note: data1 },
                            });
                        } else {
                            events.push(TrackEvent {
                                tick,
                                kind: TrackEventKind::NoteOn {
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
        us_per_quarter: DEFAULT_TEMPO_US,
    }];
    let ticks = f64::from(ticks_per_quarter);

    for &(tick, us_per_quarter) in tempos {
        let Some(&last) = segments.last() else {
            break;
        };
        if tick == last.start_tick {
            if let Some(last_mut) = segments.last_mut() {
                last_mut.us_per_quarter = us_per_quarter;
            }
            continue;
        }
        let elapsed_ticks = tick.saturating_sub(last.start_tick) as f64;
        let elapsed_sec = elapsed_ticks * f64::from(last.us_per_quarter) / (ticks * 1_000_000.0);
        segments.push(TempoSegment {
            start_tick: tick,
            start_sec: last.start_sec + elapsed_sec,
            us_per_quarter,
        });
    }
    segments
}

fn tick_to_sec(tick: u64, ticks_per_quarter: u16, segments: &[TempoSegment]) -> f64 {
    let index = segments
        .partition_point(|segment| segment.start_tick <= tick)
        .saturating_sub(1);
    let Some(segment) = segments.get(index) else {
        return 0.0;
    };
    let elapsed_ticks = tick.saturating_sub(segment.start_tick) as f64;
    segment.start_sec
        + elapsed_ticks * f64::from(segment.us_per_quarter)
            / (f64::from(ticks_per_quarter) * 1_000_000.0)
}

fn slugify(title: &str) -> String {
    let mut slug = String::new();
    let mut last_dash = false;
    for ch in title.chars() {
        if ch.is_ascii_alphanumeric() {
            slug.push(ch.to_ascii_lowercase());
            last_dash = false;
        } else if !last_dash && !slug.is_empty() {
            slug.push('-');
            last_dash = true;
        }
        if slug.len() >= 48 {
            break;
        }
    }
    while slug.ends_with('-') {
        slug.pop();
    }
    if slug.is_empty() {
        "midi-import".to_owned()
    } else {
        format!("midi-{slug}")
    }
}

#[derive(Debug, Clone, Copy)]
struct DrumHit {
    tick: u64,
    note: u8,
    velocity: u8,
    track: usize,
    order: usize,
}

/// Parses a Standard MIDI File (Format 0 or 1) and converts channel-10 percussion
/// into a validated VeloKit Chart v1 document.
pub fn midi_to_chart(bytes: &[u8], title: &str) -> Result<Chart, MidiError> {
    if bytes.len() < 14 {
        return Err(MidiError::TooShort);
    }
    let header_id = bytes.get(0..4).ok_or(MidiError::TooShort)?;
    if header_id != b"MThd" {
        return Err(MidiError::InvalidHeader("missing MThd chunk"));
    }
    let header_length = usize::try_from(read_u32_be(bytes, 4).ok_or(MidiError::TooShort)?)
        .map_err(|_| MidiError::InvalidHeader("header length overflow"))?;
    if header_length < 6 {
        return Err(MidiError::InvalidHeader(
            "header chunk is shorter than 6 bytes",
        ));
    }
    let header_end = 8usize
        .checked_add(header_length)
        .filter(|end| *end <= bytes.len())
        .ok_or(MidiError::InvalidHeader(
            "header chunk extends past end of data",
        ))?;

    let format = read_u16_be(bytes, 8).ok_or(MidiError::TooShort)?;
    if format > 1 {
        return Err(MidiError::UnsupportedFormat(format));
    }
    let division = read_u16_be(bytes, 12).ok_or(MidiError::TooShort)?;
    if division == 0 || division & 0x8000 != 0 {
        return Err(MidiError::UnsupportedDivision(division));
    }
    let track_count = read_u16_be(bytes, 10).ok_or(MidiError::TooShort)?;
    if track_count == 0 {
        return Err(MidiError::InvalidHeader("header declares zero tracks"));
    }

    let mut tracks: Vec<Vec<TrackEvent>> = Vec::with_capacity(usize::from(track_count));
    let mut cursor = header_end;
    for track_index in 0..track_count {
        let chunk_id = bytes
            .get(cursor..cursor + 4)
            .ok_or(MidiError::MissingTrack(track_index))?;
        if chunk_id != b"MTrk" {
            return Err(MidiError::MissingTrack(track_index));
        }
        let length = usize::try_from(
            read_u32_be(bytes, cursor + 4).ok_or(MidiError::MissingTrack(track_index))?,
        )
        .map_err(|_| MidiError::MissingTrack(track_index))?;
        let start = cursor
            .checked_add(8)
            .ok_or(MidiError::MissingTrack(track_index))?;
        let end = start
            .checked_add(length)
            .ok_or(MidiError::TruncatedTrack(track_index))?;
        let chunk = bytes
            .get(start..end)
            .ok_or(MidiError::TruncatedTrack(track_index))?;
        tracks.push(parse_track(chunk, track_index)?);
        cursor = end;
    }

    let mut time_signatures: Vec<(u64, [u8; 2])> = Vec::new();
    let mut last_wins: BTreeMap<u64, u32> = BTreeMap::new();
    for track in &tracks {
        for event in track {
            match event.kind {
                TrackEventKind::Tempo { us_per_quarter } => {
                    // Sorted map: if multiple tracks carry a tempo at the same tick, the
                    // later track wins, matching common sequencer behaviour.
                    last_wins.insert(event.tick, us_per_quarter);
                }
                TrackEventKind::TimeSignature {
                    numerator,
                    denominator,
                } => time_signatures.push((event.tick, [numerator, denominator])),
                _ => {}
            }
        }
    }
    let tempo_pairs: Vec<(u64, u32)> = last_wins.into_iter().collect();
    let segments = build_tempo_segments(&tempo_pairs, division);
    let initial_bpm = segments
        .first()
        .map(|segment| segment.bpm())
        .unwrap_or(120.0);
    if !(MIN_BPM..=MAX_BPM).contains(&initial_bpm) {
        return Err(MidiError::TempoOutOfRange(initial_bpm));
    }

    let mut all_hits: Vec<DrumHit> = Vec::new();
    for (track_index, track) in tracks.iter().enumerate() {
        let mut active: BTreeMap<u8, VecDeque<(u64, u8)>> = BTreeMap::new();
        let mut order = 0usize;
        for event in track {
            order += 1;
            match event.kind {
                TrackEventKind::NoteOn { note, velocity } => {
                    active
                        .entry(note)
                        .or_default()
                        .push_back((event.tick, velocity));
                }
                TrackEventKind::NoteOff { note } => {
                    if let Some(queue) = active.get_mut(&note) {
                        if let Some((start_tick, start_velocity)) = queue.pop_front() {
                            all_hits.push(DrumHit {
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
                all_hits.push(DrumHit {
                    tick: start_tick,
                    note,
                    velocity: start_velocity,
                    track: track_index,
                    order,
                });
            }
        }
    }
    all_hits.sort_by(|a, b| {
        a.tick
            .cmp(&b.tick)
            .then_with(|| a.track.cmp(&b.track))
            .then_with(|| a.order.cmp(&b.order))
            .then_with(|| a.note.cmp(&b.note))
    });

    let gm_mapping = default_midi_mapping();
    let mut notes: Vec<ChartNote> = Vec::new();
    let mut last_time_by_pad: BTreeMap<DrumPad, f64> = BTreeMap::new();
    let mut last_note_time = 0.0f64;

    for hit in &all_hits {
        let Some(pad) = gm_mapping.get(&hit.note).copied() else {
            continue;
        };
        let time_sec = tick_to_sec(hit.tick, division, &segments);
        if let Some(previous) = last_time_by_pad.get(&pad) {
            if time_sec - previous < MIN_SAME_PAD_GAP_SEC - 1e-9 {
                continue;
            }
        }
        if notes.len() >= crate::schema::MAX_NOTES_PER_CHART {
            return Err(MidiError::InvalidChart(
                "MIDI file contains too many mapped percussion hits".to_owned(),
            ));
        }
        let velocity = ((f64::from(hit.velocity) / 127.0) * 1000.0).round() / 1000.0;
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
        return Err(MidiError::NoPercussionNotes);
    }
    let duration_sec = (last_note_time + TRAILING_SEC).max(2.0);
    if duration_sec > MAX_CHART_DURATION_SEC {
        return Err(MidiError::ChartTooLong);
    }

    let mut beats: Vec<TempoChange> = Vec::new();
    let mut previous_bpm = initial_bpm;
    for segment in segments.iter().skip(1) {
        if segment.start_sec > duration_sec + 1e-6 {
            break;
        }
        let bpm = segment.bpm();
        if !(MIN_BPM..=MAX_BPM).contains(&bpm) {
            return Err(MidiError::TempoOutOfRange(bpm));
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
    let time_signature = time_signatures
        .first()
        .map(|(_, signature)| *signature)
        .unwrap_or([4, 4]);

    let clean_title: String = {
        let trimmed = title.trim();
        if trimmed.is_empty() {
            "Imported MIDI".to_owned()
        } else {
            trimmed.chars().take(160).collect()
        }
    };

    let chart = Chart {
        schema_version: SCHEMA_VERSION,
        id: slugify(&clean_title),
        title: clean_title,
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
            time_signature,
            beats,
        },
        kit_mapping: default_kit_mapping(),
        midi_mapping: default_midi_mapping(),
        notes,
    };

    let issues = validate_chart(&chart);
    if !issues.is_empty() {
        let summary = issues
            .iter()
            .map(|issue| format!("{}: {}", issue.path, issue.message))
            .collect::<Vec<_>>()
            .join("; ");
        return Err(MidiError::InvalidChart(summary));
    }

    Ok(chart)
}
