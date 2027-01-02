//! Count-in planning on the chart's real beat lattice, ported from
//! `apps/web/src/audio/countIn.ts`.

use crate::jsnum::js_round;
use crate::schema::ChartTempo;
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CountInPlan {
    /// Click start times in seconds from the lead-in start, spaced one beat apart.
    pub click_offsets_sec: Vec<f64>,
    /// Time from the first click until song time zero (audio and chart start).
    pub duration_sec: f64,
    /// Practice-speed beat length in seconds.
    pub beat_sec: f64,
}

/// Places count-in clicks on the chart's real beat lattice. Clicks are the last `beats`
/// lattice positions before song time zero, flowing into the in-song metronome.
pub fn build_count_in_plan(tempo: &ChartTempo, beats: f64, playback_rate: f64) -> CountInPlan {
    let bpm = 400.0_f64.min(20.0_f64.max(if tempo.bpm.is_finite() {
        tempo.bpm
    } else {
        100.0
    }));
    let rate = if playback_rate.is_finite() && playback_rate > 0.0 {
        playback_rate
    } else {
        1.0
    };
    let total = 0.0_f64.max(js_round(if beats.is_finite() { beats } else { 0.0 })) as usize;
    let song_beat_sec = 60.0 / bpm;
    let beat_sec = song_beat_sec / rate;
    if total == 0 {
        return CountInPlan {
            click_offsets_sec: Vec::new(),
            duration_sec: 0.0,
            beat_sec,
        };
    }

    let origin_candidate = match tempo.origin_sec {
        Some(value) if value.is_finite() => value,
        _ => 0.0,
    };
    let origin_sec = 0.0_f64.max(origin_candidate);
    let last_pre_zero_beat = -(origin_sec / song_beat_sec + 1e-9).floor() - 1.0;
    let first_beat_index = last_pre_zero_beat - total as f64 + 1.0;
    let first_song_time = origin_sec + first_beat_index * song_beat_sec;
    let duration_sec = 0.0_f64.max(-first_song_time / rate);
    let mut click_offsets_sec = Vec::with_capacity(total);
    for index in 0..total {
        click_offsets_sec.push(index as f64 * beat_sec);
    }
    CountInPlan {
        click_offsets_sec,
        duration_sec,
        beat_sec,
    }
}
