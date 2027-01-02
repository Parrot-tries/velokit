//! Deterministic, clock-injected hit matcher, ported from `apps/web/src/engine/HitDetector.ts`.

use crate::jsnum::js_round;
use crate::schema::{Chart, ChartNote, DrumPad, Hand};
use crate::validators::get_bar_index_at_time;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap};

pub const PERFECT_MS: f64 = 35.0;
pub const GREAT_MS: f64 = 75.0;
pub const GOOD_MS: f64 = 120.0;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum TimingGrade {
    Perfect,
    Great,
    Good,
    Miss,
}

impl TimingGrade {
    pub fn as_str(self) -> &'static str {
        match self {
            TimingGrade::Perfect => "perfect",
            TimingGrade::Great => "great",
            TimingGrade::Good => "good",
            TimingGrade::Miss => "miss",
        }
    }
    pub fn weight(self) -> f64 {
        match self {
            TimingGrade::Perfect => 1.0,
            TimingGrade::Great => 0.75,
            TimingGrade::Good => 0.4,
            TimingGrade::Miss => 0.0,
        }
    }
    pub fn points(self) -> f64 {
        match self {
            TimingGrade::Perfect => 1000.0,
            TimingGrade::Great => 750.0,
            TimingGrade::Good => 400.0,
            TimingGrade::Miss => 0.0,
        }
    }
}

pub const TIMING_GRADES: [TimingGrade; 4] = [
    TimingGrade::Perfect,
    TimingGrade::Great,
    TimingGrade::Good,
    TimingGrade::Miss,
];

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct DetectorOffsets {
    #[serde(default)]
    pub audio_offset_ms: f64,
    #[serde(default)]
    pub input_offset_ms: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NoteJudgmentEvent {
    pub kind: String,
    pub note_id: String,
    pub pad: DrumPad,
    pub hand: Hand,
    pub grade: TimingGrade,
    /// Positive means late/dragging, negative means early/rushing. Null for misses.
    pub delta_ms: Option<f64>,
    pub judged_at_song_time_sec: f64,
    pub bar_index: i64,
    pub combo: u32,
    pub max_combo: u32,
    pub velocity: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StrayPressEvent {
    pub kind: String,
    pub pad: DrumPad,
    pub judged_at_song_time_sec: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum DetectorEvent {
    #[serde(rename = "note")]
    Note(NoteJudgmentEvent),
    #[serde(rename = "stray")]
    Stray(StrayPressEvent),
}

impl DetectorEvent {
    pub fn kind(&self) -> &'static str {
        match self {
            DetectorEvent::Note(_) => "note",
            DetectorEvent::Stray(_) => "stray",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PressResult {
    pub matched: bool,
    pub event: Option<DetectorEvent>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PadStats {
    pub pad: DrumPad,
    pub hits: u32,
    pub misses: u32,
    pub perfect: u32,
    pub great: u32,
    pub good: u32,
    pub average_delta_ms: Option<f64>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BarStats {
    pub bar_index: usize,
    pub bar_number: usize,
    pub total: u32,
    pub perfect: u32,
    pub great: u32,
    pub good: u32,
    pub miss: u32,
    pub accuracy_pct: f64,
    pub average_delta_ms: Option<f64>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum BiasLabel {
    Rushing,
    Dragging,
    OnTime,
    NoHits,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct GradeCounts {
    pub perfect: u32,
    pub great: u32,
    pub good: u32,
    pub miss: u32,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DetectorSummary {
    pub score: f64,
    pub accuracy_pct: f64,
    pub combo: u32,
    pub max_combo: u32,
    pub counts: GradeCounts,
    pub judged: u32,
    pub weighted_points: f64,
    pub total_notes: usize,
    pub average_delta_ms: Option<f64>,
    pub rushing_ms: Option<f64>,
    pub dragging_ms: Option<f64>,
    pub bias_label: BiasLabel,
    pub stray_presses: u32,
    pub per_pad: Vec<PadStats>,
    pub per_bar: Vec<BarStats>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum NoteStatus {
    Pending,
    Hit,
    Missed,
    Skipped,
}

#[derive(Debug, Clone)]
struct RuntimeNote {
    note: ChartNote,
    bar_index: i64,
    status: NoteStatus,
    #[allow(dead_code)]
    grade: Option<TimingGrade>,
    #[allow(dead_code)]
    delta_ms: Option<f64>,
}

#[derive(Debug, Clone, Default)]
struct MutablePadStats {
    hits: u32,
    misses: u32,
    perfect: u32,
    great: u32,
    good: u32,
    delta_sum: f64,
    delta_count: u32,
}

#[derive(Debug, Clone, Default)]
struct MutableBarStats {
    total: u32,
    perfect: u32,
    great: u32,
    good: u32,
    miss: u32,
    delta_sum: f64,
    delta_count: u32,
}

/// Listener invoked after every detector event with the fresh summary.
type DetectorListener = Box<dyn Fn(&DetectorEvent, &DetectorSummary)>;

/// Deterministic, clock-injected hit matcher.
pub struct HitDetector {
    chart: Chart,
    states: Vec<RuntimeNote>,
    cursor: usize,
    offsets: DetectorOffsets,
    listeners: Vec<(usize, DetectorListener)>,
    next_listener_id: usize,
    counts: GradeCounts,
    combo: u32,
    max_combo: u32,
    stray_presses: u32,
    delta_sum: f64,
    delta_count: u32,
    rush_sum: f64,
    rush_count: u32,
    drag_sum: f64,
    drag_count: u32,
    pad_stats: HashMap<DrumPad, MutablePadStats>,
    bar_stats: BTreeMap<i64, MutableBarStats>,
}

impl HitDetector {
    pub fn new(chart: Chart, offsets: DetectorOffsets) -> Self {
        let mut detector = Self {
            chart,
            states: Vec::new(),
            cursor: 0,
            offsets,
            listeners: Vec::new(),
            next_listener_id: 1,
            counts: GradeCounts::default(),
            combo: 0,
            max_combo: 0,
            stray_presses: 0,
            delta_sum: 0.0,
            delta_count: 0,
            rush_sum: 0.0,
            rush_count: 0,
            drag_sum: 0.0,
            drag_count: 0,
            pad_stats: HashMap::new(),
            bar_stats: BTreeMap::new(),
        };
        detector.initialize_chart_state();
        detector
    }

    pub fn get_chart(&self) -> &Chart {
        &self.chart
    }

    pub fn get_offsets(&self) -> DetectorOffsets {
        self.offsets
    }

    pub fn set_offsets(&mut self, offsets: DetectorOffsets) {
        self.offsets = offsets;
    }

    /// Loads a chart and resets all stats, matching `loadChart(chart, songTimeSec = 0)`.
    pub fn load_chart(&mut self, chart: Chart, song_time_sec: f64) {
        self.chart = chart;
        self.initialize_chart_state();
        self.reset_at(song_time_sec);
    }

    pub fn subscribe<F>(&mut self, listener: F) -> usize
    where
        F: Fn(&DetectorEvent, &DetectorSummary) + 'static,
    {
        let id = self.next_listener_id;
        self.next_listener_id += 1;
        self.listeners.push((id, Box::new(listener)));
        id
    }

    pub fn unsubscribe(&mut self, id: usize) -> bool {
        if let Some(position) = self.listeners.iter().position(|(key, _)| *key == id) {
            let _ = self.listeners.remove(position);
            return true;
        }
        false
    }

    /// Full reset starting at `songTimeSec`.
    pub fn reset_at(&mut self, song_time_sec: f64) {
        self.reset_counters();
        let grace_sec = GOOD_MS / 1000.0;
        for state in &mut self.states {
            state.status = if state.note.time_sec < song_time_sec - grace_sec {
                NoteStatus::Skipped
            } else {
                NoteStatus::Pending
            };
            state.grade = None;
            state.delta_ms = None;
        }
        self.recompute_cursor_from(song_time_sec - grace_sec);
    }

    pub fn reset(&mut self) {
        self.reset_at(0.0);
    }

    /// Re-arms notes inside an A-B loop range after a wrap.
    pub fn reset_range(&mut self, start_sec: f64, end_sec: f64) {
        let lower = start_sec.min(end_sec);
        let upper = start_sec.max(end_sec);
        for state in &mut self.states {
            if state.note.time_sec >= lower - 1e-6 && state.note.time_sec <= upper + 1e-6 {
                state.status = NoteStatus::Pending;
                state.grade = None;
                state.delta_ms = None;
            } else if state.note.time_sec < lower - 1e-6 && state.status == NoteStatus::Pending {
                state.status = NoteStatus::Skipped;
            }
        }
        self.combo = 0;
        self.recompute_cursor_from(lower - 1e-6);
    }

    /// Finds the best pending note for a press, or records a stray press.
    pub fn press(
        &mut self,
        pad: DrumPad,
        press_ctx_time_sec: f64,
        current_song_time_sec: f64,
        velocity: f64,
    ) -> PressResult {
        let effective_press_sec = effective_press_time(press_ctx_time_sec, self.offsets);
        let good_sec = GOOD_MS / 1000.0;
        let mut best_index: i64 = -1;
        let mut best_abs_delta = f64::INFINITY;
        let mut best_delta = 0.0;

        for index in self.cursor..self.states.len() {
            let state = &self.states[index];
            if state.note.time_sec > effective_press_sec + good_sec + 1e-9 {
                break;
            }
            if state.status != NoteStatus::Pending || state.note.pad != pad {
                continue;
            }
            let delta_ms = (effective_press_sec - state.note.time_sec) * 1000.0;
            let abs_delta = delta_ms.abs();
            if abs_delta > GOOD_MS + 1e-9 {
                continue;
            }
            if abs_delta < best_abs_delta - 1e-9 {
                best_abs_delta = abs_delta;
                best_index = index as i64;
                best_delta = delta_ms;
            } else if (abs_delta - best_abs_delta).abs() <= 1e-9 && best_index >= 0 {
                let best = &self.states[best_index as usize];
                if state.note.time_sec < best.note.time_sec {
                    best_index = index as i64;
                    best_delta = delta_ms;
                }
            }
        }

        if best_index < 0 {
            self.stray_presses += 1;
            let event = DetectorEvent::Stray(StrayPressEvent {
                kind: "stray".to_owned(),
                pad,
                judged_at_song_time_sec: current_song_time_sec,
            });
            self.emit(&event);
            return PressResult {
                matched: false,
                event: Some(event),
            };
        }

        let state = &self.states[best_index as usize];
        let graded = grade_for_delta(best_delta);
        if graded == TimingGrade::Miss {
            return PressResult {
                matched: false,
                event: None,
            };
        }
        let grade = graded;
        let bar_index = state.bar_index;
        let note = state.note.clone();
        {
            let state = &mut self.states[best_index as usize];
            state.status = NoteStatus::Hit;
            state.grade = Some(grade);
            state.delta_ms = Some(best_delta);
        }
        self.record_judgment(bar_index, &note, grade, best_delta);
        self.advance_cursor();
        let event = DetectorEvent::Note(self.build_note_event(
            &note,
            bar_index,
            grade,
            Some(best_delta),
            current_song_time_sec,
            velocity,
        ));
        self.emit(&event);
        PressResult {
            matched: true,
            event: Some(event),
        }
    }

    /// Auto-misses pending notes more than 120 ms past due.
    pub fn advance(&mut self, song_time_sec: f64) -> Vec<NoteJudgmentEvent> {
        let mut emitted = Vec::new();
        let good_sec = GOOD_MS / 1000.0;
        self.advance_cursor();
        while self.cursor < self.states.len() {
            let status = self.states[self.cursor].status;
            if status != NoteStatus::Pending {
                self.cursor += 1;
                continue;
            }
            let note_time = self.states[self.cursor].note.time_sec;
            if song_time_sec - note_time <= good_sec + 1e-9 {
                break;
            }
            let bar_index = self.states[self.cursor].bar_index;
            let note = self.states[self.cursor].note.clone();
            {
                let state = &mut self.states[self.cursor];
                state.status = NoteStatus::Missed;
                state.grade = Some(TimingGrade::Miss);
                state.delta_ms = None;
            }
            self.record_miss(bar_index, &note);
            let event = self.build_note_event(
                &note,
                bar_index,
                TimingGrade::Miss,
                None,
                song_time_sec,
                0.0,
            );
            emitted.push(event.clone());
            self.emit(&DetectorEvent::Note(event));
            self.cursor += 1;
        }
        emitted
    }

    pub fn get_summary(&self) -> DetectorSummary {
        let counts = self.counts.clone();
        let judged = counts.perfect + counts.great + counts.good + counts.miss;
        let weighted_points = counts.perfect as f64 * TimingGrade::Perfect.weight()
            + counts.great as f64 * TimingGrade::Great.weight()
            + counts.good as f64 * TimingGrade::Good.weight();
        let accuracy_pct = if judged > 0 {
            (weighted_points / judged as f64) * 100.0
        } else {
            0.0
        };
        let average_delta_ms = if self.delta_count > 0 {
            Some(self.delta_sum / self.delta_count as f64)
        } else {
            None
        };
        let rushing_ms = if self.rush_count > 0 {
            Some(self.rush_sum / self.rush_count as f64)
        } else {
            None
        };
        let dragging_ms = if self.drag_count > 0 {
            Some(self.drag_sum / self.drag_count as f64)
        } else {
            None
        };
        let bias_label = match average_delta_ms {
            None => BiasLabel::NoHits,
            Some(value) if value < -8.0 => BiasLabel::Rushing,
            Some(value) if value > 8.0 => BiasLabel::Dragging,
            Some(_) => BiasLabel::OnTime,
        };

        let per_pad: Vec<PadStats> = DrumPad::ALL
            .iter()
            .map(|pad| {
                let stats = self.pad_stats.get(pad);
                PadStats {
                    pad: *pad,
                    hits: stats.map_or(0, |s| s.hits),
                    misses: stats.map_or(0, |s| s.misses),
                    perfect: stats.map_or(0, |s| s.perfect),
                    great: stats.map_or(0, |s| s.great),
                    good: stats.map_or(0, |s| s.good),
                    average_delta_ms: stats.and_then(|s| {
                        if s.delta_count > 0 {
                            Some(s.delta_sum / s.delta_count as f64)
                        } else {
                            None
                        }
                    }),
                }
            })
            .collect();

        let per_bar: Vec<BarStats> = self
            .bar_stats
            .iter()
            .map(|(bar_index, stats)| {
                let weighted =
                    stats.perfect as f64 + stats.great as f64 * 0.75 + stats.good as f64 * 0.4;
                let bar_judged = stats.perfect + stats.great + stats.good + stats.miss;
                BarStats {
                    bar_index: (*bar_index).max(0) as usize,
                    bar_number: (*bar_index).max(0) as usize + 1,
                    total: stats.total,
                    perfect: stats.perfect,
                    great: stats.great,
                    good: stats.good,
                    miss: stats.miss,
                    accuracy_pct: if bar_judged > 0 {
                        (weighted / bar_judged as f64) * 100.0
                    } else {
                        0.0
                    },
                    average_delta_ms: if stats.delta_count > 0 {
                        Some(stats.delta_sum / stats.delta_count as f64)
                    } else {
                        None
                    },
                }
            })
            .collect();

        let score_points = counts.perfect as f64 * TimingGrade::Perfect.points()
            + counts.great as f64 * TimingGrade::Great.points()
            + counts.good as f64 * TimingGrade::Good.points();
        DetectorSummary {
            score: js_round(score_points),
            accuracy_pct,
            combo: self.combo,
            max_combo: self.max_combo,
            counts,
            judged,
            weighted_points,
            total_notes: self.states.len(),
            average_delta_ms,
            rushing_ms,
            dragging_ms,
            bias_label,
            stray_presses: self.stray_presses,
            per_pad,
            per_bar,
        }
    }

    pub fn count_pending(&self) -> usize {
        self.states
            .iter()
            .filter(|state| state.status == NoteStatus::Pending)
            .count()
    }

    fn initialize_chart_state(&mut self) {
        let mut sorted = self.chart.notes.clone();
        sorted.sort_by(|a, b| {
            if a.time_sec != b.time_sec {
                if a.time_sec < b.time_sec {
                    std::cmp::Ordering::Less
                } else {
                    std::cmp::Ordering::Greater
                }
            } else {
                (a.pad.lane_index() as i64 - b.pad.lane_index() as i64).cmp(&0)
            }
        });
        self.states = sorted
            .into_iter()
            .map(|note| {
                let bar_index = get_bar_index_at_time(&self.chart.tempo, note.time_sec);
                RuntimeNote {
                    note,
                    bar_index,
                    status: NoteStatus::Pending,
                    grade: None,
                    delta_ms: None,
                }
            })
            .collect();

        self.pad_stats = HashMap::new();
        for pad in DrumPad::ALL {
            self.pad_stats.insert(pad, MutablePadStats::default());
        }
        self.bar_stats = BTreeMap::new();
        for state in &self.states {
            let bar = self.bar_stats.entry(state.bar_index).or_default();
            bar.total += 1;
        }
    }

    fn reset_counters(&mut self) {
        self.counts = GradeCounts::default();
        self.combo = 0;
        self.max_combo = 0;
        self.stray_presses = 0;
        self.delta_sum = 0.0;
        self.delta_count = 0;
        self.rush_sum = 0.0;
        self.rush_count = 0;
        self.drag_sum = 0.0;
        self.drag_count = 0;
        for stats in self.pad_stats.values_mut() {
            *stats = MutablePadStats::default();
        }
        for stats in self.bar_stats.values_mut() {
            let total = stats.total;
            *stats = MutableBarStats {
                total,
                ..Default::default()
            };
        }
    }

    fn record_judgment(
        &mut self,
        bar_index: i64,
        note: &ChartNote,
        grade: TimingGrade,
        delta_ms: f64,
    ) {
        match grade {
            TimingGrade::Perfect => self.counts.perfect += 1,
            TimingGrade::Great => self.counts.great += 1,
            TimingGrade::Good => self.counts.good += 1,
            TimingGrade::Miss => self.counts.miss += 1,
        }
        self.combo += 1;
        self.max_combo = self.max_combo.max(self.combo);
        self.delta_sum += delta_ms;
        self.delta_count += 1;
        if delta_ms < 0.0 {
            self.rush_sum += delta_ms;
            self.rush_count += 1;
        } else if delta_ms > 0.0 {
            self.drag_sum += delta_ms;
            self.drag_count += 1;
        }
        if let Some(pad) = self.pad_stats.get_mut(&note.pad) {
            pad.hits += 1;
            match grade {
                TimingGrade::Perfect => pad.perfect += 1,
                TimingGrade::Great => pad.great += 1,
                TimingGrade::Good => pad.good += 1,
                TimingGrade::Miss => {}
            }
            pad.delta_sum += delta_ms;
            pad.delta_count += 1;
        }
        if let Some(bar) = self.bar_stats.get_mut(&bar_index) {
            match grade {
                TimingGrade::Perfect => bar.perfect += 1,
                TimingGrade::Great => bar.great += 1,
                TimingGrade::Good => bar.good += 1,
                TimingGrade::Miss => {}
            }
            bar.delta_sum += delta_ms;
            bar.delta_count += 1;
        }
    }

    fn record_miss(&mut self, bar_index: i64, note: &ChartNote) {
        self.counts.miss += 1;
        self.combo = 0;
        if let Some(pad) = self.pad_stats.get_mut(&note.pad) {
            pad.misses += 1;
        }
        if let Some(bar) = self.bar_stats.get_mut(&bar_index) {
            bar.miss += 1;
        }
    }

    fn build_note_event(
        &self,
        note: &ChartNote,
        bar_index: i64,
        grade: TimingGrade,
        delta_ms: Option<f64>,
        judged_at_song_time_sec: f64,
        velocity: f64,
    ) -> NoteJudgmentEvent {
        NoteJudgmentEvent {
            kind: "note".to_owned(),
            note_id: note.id.clone(),
            pad: note.pad,
            hand: note.hand,
            grade,
            delta_ms,
            judged_at_song_time_sec,
            bar_index,
            combo: self.combo,
            max_combo: self.max_combo,
            velocity,
        }
    }

    fn emit(&self, event: &DetectorEvent) {
        if self.listeners.is_empty() {
            return;
        }
        let summary = self.get_summary();
        for (_, listener) in &self.listeners {
            listener(event, &summary);
        }
    }

    fn advance_cursor(&mut self) {
        while self.cursor < self.states.len() {
            if self.states[self.cursor].status == NoteStatus::Pending {
                break;
            }
            self.cursor += 1;
        }
    }

    fn recompute_cursor_from(&mut self, min_time_sec: f64) {
        let mut index = 0usize;
        while index < self.states.len() {
            let state = &mut self.states[index];
            if state.status == NoteStatus::Pending && state.note.time_sec >= min_time_sec - 1e-6 {
                break;
            }
            if state.status == NoteStatus::Pending {
                state.status = NoteStatus::Skipped;
            }
            index += 1;
        }
        self.cursor = index;
        self.advance_cursor();
    }
}

/// Maps a signed delta in ms to a timing grade using the VeloKit windows.
pub fn grade_for_delta(delta_ms: f64) -> TimingGrade {
    let absolute = delta_ms.abs();
    if absolute <= PERFECT_MS {
        TimingGrade::Perfect
    } else if absolute <= GREAT_MS {
        TimingGrade::Great
    } else if absolute <= GOOD_MS {
        TimingGrade::Good
    } else {
        TimingGrade::Miss
    }
}

/// Effective press time on the chart timeline.
pub fn effective_press_time(press_ctx_time_sec: f64, offsets: DetectorOffsets) -> f64 {
    press_ctx_time_sec - (offsets.input_offset_ms + offsets.audio_offset_ms) / 1000.0
}

/// Signed timing delta in milliseconds for a press aimed at a note.
pub fn timing_delta_ms(
    press_ctx_time_sec: f64,
    note_time_sec: f64,
    offsets: DetectorOffsets,
) -> f64 {
    (effective_press_time(press_ctx_time_sec, offsets) - note_time_sec) * 1000.0
}

pub fn create_empty_summary(total_notes: usize) -> DetectorSummary {
    let per_pad = DrumPad::ALL
        .iter()
        .map(|pad| PadStats {
            pad: *pad,
            hits: 0,
            misses: 0,
            perfect: 0,
            great: 0,
            good: 0,
            average_delta_ms: None,
        })
        .collect();
    DetectorSummary {
        score: 0.0,
        accuracy_pct: 0.0,
        combo: 0,
        max_combo: 0,
        counts: GradeCounts::default(),
        judged: 0,
        weighted_points: 0.0,
        total_notes,
        average_delta_ms: None,
        rushing_ms: None,
        dragging_ms: None,
        bias_label: BiasLabel::NoHits,
        stray_presses: 0,
        per_pad,
        per_bar: Vec::new(),
    }
}
