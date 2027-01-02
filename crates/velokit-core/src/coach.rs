//! Coach copy and strum-target logic, ported from `apps/web/src/lib/coach.ts`.

use crate::jsnum::{js_number_to_string, js_round};
use crate::schema::DrumPad;
use crate::song_parts::{format_part_time, SongPart, StrumGroup, STRUM_WINDOW_SEC};
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum CoachTone {
    Ready,
    Countin,
    Waiting,
    Now,
    Paused,
    Done,
    Empty,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum TransportState {
    Stopped,
    Playing,
    Paused,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CoachInput {
    pub groups: Vec<StrumGroup>,
    pub parts: Vec<SongPart>,
    pub song_time_sec: f64,
    pub transport_state: TransportState,
    pub count_in_active: bool,
    pub count_in_beats_remaining: f64,
    pub count_in_beats_total: f64,
    pub count_in_enabled: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CoachView {
    pub tone: CoachTone,
    pub headline: String,
    pub detail: String,
    /// Seconds until the next block (negative once it has reached the line), when relevant.
    pub delta_sec: Option<f64>,
    pub group_index: Option<usize>,
    pub part_label: Option<String>,
}

/// Human names for the drums in one chord block, e.g. "Kick + Closed Hi-Hat".
pub fn describe_group(group: &StrumGroup) -> String {
    group
        .notes
        .iter()
        .map(|note| note.pad.definition().label)
        .collect::<Vec<_>>()
        .join(" + ")
}

/// Index of the first block that has not been passed by the ±120 ms strum window.
pub fn find_active_block_index(groups: &[StrumGroup], song_time_sec: f64) -> i64 {
    let floor = song_time_sec - STRUM_WINDOW_SEC;
    let mut low: usize = 0;
    let mut high: usize = groups.len();
    while low < high {
        let mid = (low + high) / 2;
        if groups[mid].time_sec < floor {
            low = mid + 1;
        } else {
            high = mid;
        }
    }
    if low < groups.len() {
        low as i64
    } else {
        -1
    }
}

pub fn find_part_at(parts: &[SongPart], time_sec: f64) -> Option<&SongPart> {
    for part in parts {
        if time_sec >= part.start_sec && time_sec < part.end_sec {
            return Some(part);
        }
    }
    parts.last()
}

pub fn format_part_chip(part: Option<&SongPart>) -> String {
    match part {
        None => String::new(),
        Some(part) => format!(
            "{} · Bars {}–{} · {}",
            part.label, part.start_bar, part.end_bar, part.role
        ),
    }
}

/// Turns transport state and the upcoming strum blocks into one plain-language instruction.
pub fn build_coach_view(input: &CoachInput) -> CoachView {
    let groups = &input.groups;
    let time = if input.song_time_sec.is_finite() {
        input.song_time_sec.max(0.0)
    } else {
        0.0
    };
    let first = groups.first();
    let part = find_part_at(&input.parts, time);
    let part_label = part.map(|part| format_part_chip(Some(part)));

    let Some(first) = first else {
        return CoachView {
            tone: CoachTone::Empty,
            headline: "No drum hits in this chart yet".to_owned(),
            detail: "Open Studio to add hits, or pick a different song above.".to_owned(),
            delta_sec: None,
            group_index: None,
            part_label,
        };
    };

    if input.transport_state == TransportState::Playing && input.count_in_active {
        let beats = js_round(input.count_in_beats_remaining).max(0.0);
        let total = js_round(input.count_in_beats_total).max(0.0);
        return CoachView {
            tone: CoachTone::Countin,
            headline: format!(
                "Count-in · {} of {}",
                js_number_to_string(beats),
                js_number_to_string(total)
            ),
            detail: format!(
                "Get your hands ready. The first block is {}.",
                describe_group(first)
            ),
            delta_sec: None,
            group_index: Some(0),
            part_label,
        };
    }

    if input.transport_state == TransportState::Paused {
        let index = find_active_block_index(groups, time).max(0);
        let upcoming = groups.get(index as usize).unwrap_or(first);
        return CoachView {
            tone: CoachTone::Paused,
            headline: "Paused".to_owned(),
            detail: format!(
                "Press Enter or Play to keep going. Next block: {} at {}.",
                describe_group(upcoming),
                format_part_time(upcoming.time_sec)
            ),
            delta_sec: None,
            group_index: if (index as usize) < groups.len() {
                Some(index as usize)
            } else {
                None
            },
            part_label,
        };
    }

    if input.transport_state != TransportState::Playing {
        let count_copy = if input.count_in_enabled {
            "You'll hear four count-in clicks, then the first block arrives."
        } else {
            "The first block arrives as soon as you press Play."
        };
        return CoachView {
            tone: CoachTone::Ready,
            headline: "Press Space or Enter to start".to_owned(),
            detail: format!(
                "Then press Space when a block reaches the amber line. First up: {} at {}. {}",
                describe_group(first),
                format_part_time(first.time_sec),
                count_copy
            ),
            delta_sec: None,
            group_index: Some(0),
            part_label,
        };
    }

    let index = find_active_block_index(groups, time);
    let group = if index >= 0 {
        groups.get(index as usize)
    } else {
        None
    };
    let Some(group) = group else {
        return CoachView {
            tone: CoachTone::Done,
            headline: "That's the end of the song".to_owned(),
            detail: "Nice run. Press Play to go again, or loop one part in the Song map below."
                .to_owned(),
            delta_sec: None,
            group_index: None,
            part_label,
        };
    };

    let delta_sec = group.time_sec - time;
    if delta_sec <= STRUM_WINDOW_SEC {
        return CoachView {
            tone: CoachTone::Now,
            headline: "STRUM NOW — press Space or tap the lane".to_owned(),
            detail: format!(
                "{} · {}",
                describe_group(group),
                format_part_time(group.time_sec)
            ),
            delta_sec: Some(delta_sec),
            group_index: Some(index as usize),
            part_label,
        };
    }

    CoachView {
        tone: CoachTone::Waiting,
        headline: format!("Next: {}", describe_group(group)),
        detail: format!(
            "Press Space (or tap the lane) when the block reaches the amber line at {}.",
            format_part_time(group.time_sec)
        ),
        delta_sec: Some(delta_sec),
        group_index: Some(index as usize),
        part_label,
    }
}

/// Convenience used by UI code to resolve a pad's display label.
pub fn pad_label(pad: DrumPad) -> &'static str {
    pad.definition().label
}
