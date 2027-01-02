//! Strum grouping, song-map parts and per-bar drum grids, ported from `apps/web/src/lib/songParts.ts`.

use crate::jsnum::js_round;
use crate::schema::{Chart, ChartNote, DrumPad};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;

/// Notes closer than this belong to the same strummed chord.
pub const STRUM_MERGE_SEC: f64 = 0.048;
/// How far from the strum line a press still snaps to the closest chord block.
pub const STRUM_WINDOW_SEC: f64 = 0.12;
const STEPS_PER_BEAT: usize = 4;
const MAX_PART_BARS: i64 = 64;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StrumGroup {
    /// Time of the first note in the chord.
    pub time_sec: f64,
    pub notes: Vec<ChartNote>,
    pub accent: bool,
    /// Highest-velocity pad, used for pulse colour when the group is struck.
    pub lead_pad: DrumPad,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PartDrumRow {
    pub pad: DrumPad,
    pub count: u32,
    /// One string per bar in the part, `.` rest, `x` hit, `X` accent.
    pub bars: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SongPart {
    pub index: usize,
    pub label: String,
    pub role: String,
    pub start_bar: i64,
    pub end_bar: i64,
    pub start_sec: f64,
    pub end_sec: f64,
    pub notes: Vec<ChartNote>,
    pub rows: Vec<PartDrumRow>,
    pub steps_per_bar: usize,
    pub bars_in_part: usize,
}

fn clamp(value: f64, minimum: f64, maximum: f64) -> f64 {
    maximum.min(minimum.max(value))
}

pub fn format_part_time(seconds: f64) -> String {
    let safe = if seconds.is_finite() {
        seconds.max(0.0)
    } else {
        0.0
    };
    let minutes = (safe / 60.0).floor();
    let rest = (safe - minutes * 60.0).floor();
    format!("{}:{:02}", minutes as i64, rest as i64)
}

/// Merges simultaneous notes (within 48 ms) into one strummable chord block.
pub fn build_strum_groups(notes: &[ChartNote], merge_sec: f64) -> Vec<StrumGroup> {
    let mut sorted: Vec<ChartNote> = notes.to_vec();
    sorted.sort_by(|a, b| {
        a.time_sec
            .partial_cmp(&b.time_sec)
            .unwrap_or(std::cmp::Ordering::Equal)
    });
    let mut groups: Vec<StrumGroup> = Vec::new();
    let window_sec = merge_sec.max(0.0);
    for note in sorted {
        let merged = groups
            .last()
            .map(|current| note.time_sec - current.time_sec <= window_sec)
            .unwrap_or(false);
        if merged {
            let current = groups.last_mut().unwrap();
            let previous_lead_velocity = current
                .notes
                .iter()
                .find(|item| item.pad == current.lead_pad)
                .map(|item| item.velocity);
            current.notes.push(note.clone());
            if note.accent == Some(true) || note.velocity >= 0.9 {
                current.accent = true;
            }
            if previous_lead_velocity.is_none_or(|velocity| note.velocity > velocity) {
                current.lead_pad = note.pad;
            }
            continue;
        }
        groups.push(StrumGroup {
            time_sec: note.time_sec,
            accent: note.accent == Some(true) || note.velocity >= 0.9,
            lead_pad: note.pad,
            notes: vec![note],
        });
    }
    groups
}

pub fn build_strum_groups_default(notes: &[ChartNote]) -> Vec<StrumGroup> {
    build_strum_groups(notes, STRUM_MERGE_SEC)
}

/// Index of the group closest to `song_time`, or -1 when none sits inside the window.
pub fn find_strum_group(groups: &[StrumGroup], song_time: f64, window_sec: f64) -> i64 {
    if groups.is_empty() || !song_time.is_finite() {
        return -1;
    }
    let mut low: usize = 0;
    let mut high: usize = groups.len() - 1;
    while low < high {
        let mid = (low + high) / 2;
        if groups[mid].time_sec < song_time {
            low = mid + 1;
        } else {
            high = mid;
        }
    }
    let low_i = low as i64;
    let candidates: Vec<i64> = [low_i - 1, low_i, low_i + 1]
        .into_iter()
        .filter(|index| *index >= 0 && (*index as usize) < groups.len())
        .collect();
    let mut best_index: i64 = -1;
    let mut best_distance = f64::INFINITY;
    for index in candidates {
        let group = &groups[index as usize];
        let distance = (group.time_sec - song_time).abs();
        if distance < best_distance {
            best_distance = distance;
            best_index = index;
        }
    }
    if best_distance <= window_sec {
        best_index
    } else {
        -1
    }
}

pub fn find_strum_group_default(groups: &[StrumGroup], song_time: f64) -> i64 {
    find_strum_group(groups, song_time, STRUM_WINDOW_SEC)
}

fn choose_bars_per_part(total_bars: i64) -> i64 {
    if total_bars <= 16 {
        return 4;
    }
    if total_bars <= 48 {
        return 8;
    }
    let total = total_bars as f64;
    MAX_PART_BARS.min((total / 12.0 / 4.0).ceil() as i64 * 4)
}

fn hats_of(rows: &[PartDrumRow]) -> u32 {
    let find = |pad: DrumPad| {
        rows.iter()
            .find(|row| row.pad == pad)
            .map_or(0, |row| row.count)
    };
    find(DrumPad::HihatClosed) + find(DrumPad::HihatOpen) + find(DrumPad::Ride)
}

fn describe_role(
    rows: &[PartDrumRow],
    total_notes: usize,
    part_index: usize,
    part_count: usize,
    previous_rows: Option<&[PartDrumRow]>,
) -> String {
    let count_of = |pad: DrumPad| {
        rows.iter()
            .find(|row| row.pad == pad)
            .map_or(0u32, |row| row.count)
    };
    let tom_hits =
        count_of(DrumPad::TomHigh) + count_of(DrumPad::TomMid) + count_of(DrumPad::TomFloor);
    if total_notes > 0 && tom_hits as f64 / total_notes as f64 >= 0.2 {
        return "Tom fill".to_owned();
    }
    if part_index == 0 {
        return "Opening groove".to_owned();
    }
    if part_index + 1 == part_count {
        return "Ending".to_owned();
    }
    if let Some(previous) = previous_rows {
        let before = hats_of(previous);
        let now = hats_of(rows);
        if before > 0 && (now as f64 - before as f64).abs() / before as f64 > 0.22 {
            return "Variation".to_owned();
        }
    }
    "Main groove".to_owned()
}

/// Splits a chart into bar-aligned, timestamped parts and lays each drum across a 16th grid.
pub fn build_song_parts(chart: &Chart, bars_per_part_override: Option<f64>) -> Vec<SongPart> {
    let bpm = clamp(chart.tempo.bpm, 20.0, 400.0);
    let raw_beats = chart.tempo.time_signature[0];
    let effective_beats = if raw_beats == 0 {
        4.0
    } else {
        raw_beats as f64
    };
    let beats_per_bar = js_round(effective_beats).max(1.0) as i64;
    let steps_per_bar = (beats_per_bar as usize) * STEPS_PER_BEAT;
    let seconds_per_beat = 60.0 / bpm;
    let seconds_per_step = seconds_per_beat / STEPS_PER_BEAT as f64;
    let bar_dur = beats_per_bar as f64 * seconds_per_beat;

    let mut notes: Vec<ChartNote> = chart.notes.clone();
    notes.sort_by(|a, b| {
        a.time_sec
            .partial_cmp(&b.time_sec)
            .unwrap_or(std::cmp::Ordering::Equal)
    });
    let last_note_time = notes.last().map_or(0.0, |note| note.time_sec);
    let total_bars = 1.0_f64
        .max((last_note_time / bar_dur + 1e-6).floor() + 1.0)
        .max((chart.audio.duration_sec / bar_dur).ceil().min(4.0)) as i64;
    let chosen_bars =
        bars_per_part_override.unwrap_or_else(|| choose_bars_per_part(total_bars) as f64);
    let bars_per_part = js_round(chosen_bars).max(1.0) as i64;
    let part_count = (total_bars as f64 / bars_per_part as f64).ceil() as usize;

    let mut parts: Vec<SongPart> = Vec::new();
    let mut next_bar: i64 = 0;
    let mut note_cursor: usize = 0;
    let mut part_index: usize = 0;
    let mut previous_rows: Option<Vec<PartDrumRow>> = None;

    while next_bar < total_bars && part_index < 64 {
        let start_bar = next_bar;
        let end_bar = total_bars.min(start_bar + bars_per_part);
        let bars_in_part = (end_bar - start_bar) as usize;
        let start_sec = start_bar as f64 * bar_dur;
        let end_sec = chart.audio.duration_sec.min(end_bar as f64 * bar_dur);
        let boundary_sec = end_bar as f64 * bar_dur;
        let boundary_tolerance = 1e-6;
        let mut part_notes: Vec<ChartNote> = Vec::new();
        while note_cursor < notes.len()
            && notes[note_cursor].time_sec < boundary_sec - boundary_tolerance
        {
            let note = &notes[note_cursor];
            if note.time_sec >= start_sec - boundary_tolerance {
                part_notes.push(note.clone());
            }
            note_cursor += 1;
        }

        let total_steps = steps_per_bar * bars_in_part;
        let mut grids: HashMap<DrumPad, Vec<Vec<char>>> = HashMap::new();
        let mut counts: HashMap<DrumPad, u32> = HashMap::new();
        for note in &part_notes {
            if total_steps == 0 {
                continue;
            }
            let raw_step = js_round((note.time_sec - start_sec) / seconds_per_step);
            let step = raw_step.min((total_steps - 1) as f64).max(0.0) as usize;
            let bar = step / steps_per_bar;
            let cell = step - bar * steps_per_bar;
            let rows = grids
                .entry(note.pad)
                .or_insert_with(|| vec![vec!['.'; steps_per_bar]; bars_in_part]);
            if let Some(row) = rows.get_mut(bar) {
                let strong = note.accent == Some(true) || note.velocity >= 0.9;
                if strong {
                    row[cell] = 'X';
                } else if row[cell] != 'X' {
                    row[cell] = 'x';
                }
            }
            *counts.entry(note.pad).or_insert(0) += 1;
        }

        let mut rows: Vec<PartDrumRow> = Vec::new();
        for pad in DrumPad::ALL {
            if let Some(raw) = grids.get(&pad) {
                rows.push(PartDrumRow {
                    pad,
                    count: *counts.get(&pad).unwrap_or(&0),
                    bars: raw
                        .iter()
                        .map(|bar| bar.iter().collect::<String>())
                        .collect(),
                });
            }
        }
        rows.sort_by(|a, b| {
            let count_diff = b.count.cmp(&a.count);
            if count_diff != std::cmp::Ordering::Equal {
                return count_diff;
            }
            a.pad.lane_index().cmp(&b.pad.lane_index())
        });

        let role = describe_role(
            &rows,
            part_notes.len(),
            part_index,
            part_count,
            previous_rows.as_deref(),
        );
        parts.push(SongPart {
            index: part_index,
            label: format!("Part {}", part_index + 1),
            role,
            start_bar: start_bar + 1,
            end_bar,
            start_sec,
            end_sec,
            notes: part_notes,
            rows: rows.clone(),
            steps_per_bar,
            bars_in_part,
        });
        previous_rows = Some(rows);
        next_bar = end_bar;
        part_index += 1;
    }
    parts
}
