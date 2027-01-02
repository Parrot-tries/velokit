//! Pure post-processing for auto-chart results, ported from `apps/web/src/engine/autoChartPost.ts`.

use crate::drum_model::{estimate_downbeat_origin, GridHit};
use crate::jsnum::{js_number_to_string, js_round};
use crate::schema::{Chart, ChartNote, DrumPad, Hand};
use crate::validators::{create_note_id, validate_chart};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::cmp::Ordering;
use std::collections::HashMap;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OnsetLike {
    pub time_sec: f64,
    pub pad: String,
    pub velocity: f64,
    pub strength: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TypedOnsetLike {
    pub time_sec: f64,
    pub pad: DrumPad,
    pub velocity: f64,
    pub strength: f64,
}

/// Common accessors for onsets accepted by `estimateGridPhase` and `phaseQuantizeOnsets`.
pub trait QuantizableOnset: Clone {
    fn q_time_sec(&self) -> f64;
    fn with_time_sec(&self, time_sec: f64) -> Self;
    fn pad_key(&self) -> String;
    fn q_strength(&self) -> f64;
    fn q_velocity(&self) -> f64;
}

impl QuantizableOnset for OnsetLike {
    fn q_time_sec(&self) -> f64 {
        self.time_sec
    }
    fn with_time_sec(&self, time_sec: f64) -> Self {
        Self {
            time_sec,
            ..self.clone()
        }
    }
    fn pad_key(&self) -> String {
        self.pad.clone()
    }
    fn q_strength(&self) -> f64 {
        self.strength
    }
    fn q_velocity(&self) -> f64 {
        self.velocity
    }
}

impl QuantizableOnset for TypedOnsetLike {
    fn q_time_sec(&self) -> f64 {
        self.time_sec
    }
    fn with_time_sec(&self, time_sec: f64) -> Self {
        Self {
            time_sec,
            ..self.clone()
        }
    }
    fn pad_key(&self) -> String {
        self.pad.as_str().to_owned()
    }
    fn q_strength(&self) -> f64 {
        self.strength
    }
    fn q_velocity(&self) -> f64 {
        self.velocity
    }
}

fn truthy_number(value: f64) -> bool {
    value != 0.0 && !value.is_nan()
}

/// Weighted circular mean of onset positions inside one grid step.
pub fn estimate_grid_phase<T: QuantizableOnset>(onsets: &[T], step_sec: f64) -> f64 {
    if !(step_sec > 0.0) || onsets.is_empty() {
        return 0.0;
    }
    let mut sum_cos = 0.0_f64;
    let mut sum_sin = 0.0_f64;
    for onset in onsets {
        let time = onset.q_time_sec();
        if !time.is_finite() {
            continue;
        }
        let strength = onset.q_strength();
        let velocity = onset.q_velocity();
        let raw_weight = if truthy_number(strength) {
            strength
        } else if truthy_number(velocity) {
            velocity
        } else {
            0.5
        };
        let weight = raw_weight.clamp(0.05, 2.0);
        let wrapped = ((time % step_sec) + step_sec) % step_sec;
        let angle = (2.0 * std::f64::consts::PI * wrapped) / step_sec;
        sum_cos += angle.cos() * weight;
        sum_sin += angle.sin() * weight;
    }
    if sum_cos.abs() < 1e-9 && sum_sin.abs() < 1e-9 {
        return 0.0;
    }
    let mut angle = sum_sin.atan2(sum_cos);
    if angle < 0.0 {
        angle += 2.0 * std::f64::consts::PI;
    }
    let phase = (angle / (2.0 * std::f64::consts::PI)) * step_sec;
    if phase >= step_sec {
        0.0
    } else {
        phase
    }
}

/// Convenience for typed onsets matching the worker pipeline.
pub fn estimate_grid_phase_typed(onsets: &[TypedOnsetLike], step_sec: f64) -> f64 {
    estimate_grid_phase(onsets, step_sec)
}

/// Snaps onsets to the nearest grid slot offset by the estimated phase.
pub fn phase_quantize_onsets<T: QuantizableOnset>(
    onsets: &[T],
    bpm: f64,
    steps_per_beat: f64,
    max_time_sec: Option<f64>,
) -> Vec<T> {
    let mut sorted: Vec<T> = onsets.to_vec();
    sorted.sort_by(|a, b| {
        a.q_time_sec()
            .partial_cmp(&b.q_time_sec())
            .unwrap_or(Ordering::Equal)
    });
    if !(bpm > 0.0) || !(steps_per_beat > 0.0) {
        return sorted;
    }
    let step_sec = 60.0 / bpm / steps_per_beat;
    if !step_sec.is_finite() || step_sec <= 0.0 {
        return sorted;
    }
    let phase = estimate_grid_phase(&sorted, step_sec);
    let mut slots: Vec<(String, T)> = Vec::new();
    let mut slot_index: HashMap<String, usize> = HashMap::new();
    for onset in &sorted {
        let time = onset.q_time_sec();
        if !time.is_finite() {
            continue;
        }
        let raw_index = js_round((time - phase) / step_sec);
        let mut snapped_time = phase + raw_index * step_sec;
        if snapped_time < 0.0 {
            snapped_time = 0.0;
        }
        if let Some(max_time) = max_time_sec {
            if max_time.is_finite() && snapped_time > max_time {
                continue;
            }
        }
        let grid_index = js_round((snapped_time - phase) / step_sec);
        let key = format!("{}:{}", js_number_to_string(grid_index), onset.pad_key());
        let snapped = onset.with_time_sec(js_round(snapped_time * 1_000_000.0) / 1_000_000.0);
        match slot_index.get(&key) {
            Some(&position) => {
                if snapped.q_strength() > slots[position].1.q_strength() {
                    slots[position].1 = snapped;
                }
            }
            None => {
                slot_index.insert(key.clone(), slots.len());
                slots.push((key, snapped));
            }
        }
    }
    let mut out: Vec<T> = slots.into_iter().map(|(_, onset)| onset).collect();
    out.sort_by(|a, b| {
        let time_order = a
            .q_time_sec()
            .partial_cmp(&b.q_time_sec())
            .unwrap_or(Ordering::Equal);
        if time_order != Ordering::Equal {
            time_order
        } else {
            crate::validators::locale_compare_ascii(&a.pad_key(), &b.pad_key())
        }
    });
    out
}

pub fn phase_quantize_onsets_typed(
    onsets: &[TypedOnsetLike],
    bpm: f64,
    steps_per_beat: f64,
    max_time_sec: Option<f64>,
) -> Vec<TypedOnsetLike> {
    phase_quantize_onsets(onsets, bpm, steps_per_beat, max_time_sec)
}

const MODEL_MARKER_PREFIX: &str = "velokit:auto-chart-model:";

/// Minimal synchronous key/value store matching Web Storage.
pub trait KeyValueStorage {
    fn set_item(&mut self, key: &str, value: &str) -> Result<(), String>;
    fn get_item(&self, key: &str) -> Result<Option<String>, String>;
}

pub fn model_marker_key(chart_id: &str) -> String {
    format!("{MODEL_MARKER_PREFIX}{chart_id}")
}

/// Records that a saved chart's notes came from the drum model. Storage failures are ignored.
pub fn mark_model_auto_chart<S: KeyValueStorage>(storage: &mut S, chart_id: &str) {
    let _ = storage.set_item(&model_marker_key(chart_id), "1");
}

pub fn has_model_auto_chart<S: KeyValueStorage + ?Sized>(storage: &S, chart_id: &str) -> bool {
    matches!(storage.get_item(&model_marker_key(chart_id)), Ok(Some(value)) if value == "1")
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum MergeMode {
    Replace,
    Append,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MergeOnsetsResult {
    pub chart: Option<Chart>,
    pub added: usize,
    pub skipped: usize,
    pub error: Option<String>,
}

/// Applies detector hits to a chart, either replacing or appending to its notes.
pub fn merge_onsets_into_chart(
    chart: &Chart,
    onsets: &[TypedOnsetLike],
    mode: MergeMode,
) -> MergeOnsetsResult {
    let max_time = 0.0_f64.max(chart.audio.duration_sec - 0.001);
    let mut notes: Vec<ChartNote> = match mode {
        MergeMode::Replace => Vec::new(),
        MergeMode::Append => chart.notes.clone(),
    };
    let mut added = 0usize;
    let mut skipped = 0usize;
    for onset in onsets {
        if !onset.time_sec.is_finite() {
            continue;
        }
        let clamped = onset.time_sec.max(0.0).min(max_time);
        let time_sec = js_round(clamped * 1_000_000.0) / 1_000_000.0;
        let conflict = notes.iter().any(|note| {
            note.pad == onset.pad
                && (note.time_sec - time_sec).abs() < crate::schema::MIN_SAME_PAD_GAP_SEC + 1e-9
        });
        if conflict {
            skipped += 1;
            continue;
        }
        let velocity = js_round(onset.velocity.clamp(0.05, 1.0) * 1000.0) / 1000.0;
        let existing_ids: Vec<&str> = notes.iter().map(|note| note.id.as_str()).collect();
        let id = create_note_id(&existing_ids, time_sec, onset.pad, 0);
        notes.push(ChartNote {
            id,
            time_sec,
            pad: onset.pad,
            hand: Hand::Any,
            velocity,
            accent: if velocity >= 0.9 { Some(true) } else { None },
        });
        added += 1;
    }
    let mut value = serde_json::to_value(chart).unwrap_or(Value::Null);
    if let Some(object) = value.as_object_mut() {
        object.insert(
            "notes".to_owned(),
            serde_json::to_value(&notes).unwrap_or(Value::Null),
        );
    }
    let validated = validate_chart(&value);
    if !validated.valid || validated.chart.is_none() {
        return MergeOnsetsResult {
            chart: None,
            added: 0,
            skipped,
            error: Some(
                validated
                    .errors
                    .first()
                    .map(|issue| issue.message.clone())
                    .unwrap_or_else(|| "The auto-chart hits could not be applied.".to_owned()),
            ),
        };
    }
    MergeOnsetsResult {
        chart: validated.chart,
        added,
        skipped,
        error: None,
    }
}

/// Adopts the auto-chart tempo estimate and anchors the beat grid when supplied.
pub fn with_estimated_tempo(
    chart: &Chart,
    estimated_bpm: Option<f64>,
    grid_origin_sec: Option<f64>,
) -> Chart {
    let mut bpm = chart.tempo.bpm;
    if let Some(estimate) = estimated_bpm {
        if estimate.is_finite() {
            bpm = js_round(estimate.clamp(crate::schema::MIN_BPM, crate::schema::MAX_BPM) * 100.0)
                / 100.0;
        }
    }
    let mut origin_sec = chart.tempo.origin_sec;
    if let Some(grid_origin) = grid_origin_sec {
        if grid_origin.is_finite() && grid_origin >= 0.0 {
            origin_sec = Some(js_round(grid_origin * 1000.0) / 1000.0);
        }
    }
    let bpm_changed = (bpm - chart.tempo.bpm).abs() >= 1e-9;
    let origin_changed = origin_sec != chart.tempo.origin_sec;
    if !bpm_changed && !origin_changed {
        return chart.clone();
    }
    let mut value = serde_json::to_value(chart).unwrap_or(Value::Null);
    if let Some(tempo) = value.get_mut("tempo").and_then(Value::as_object_mut) {
        tempo.insert(
            "bpm".to_owned(),
            serde_json::Number::from_f64(bpm)
                .map(Value::Number)
                .unwrap_or(Value::Null),
        );
        if let Some(origin) = origin_sec {
            tempo.insert(
                "originSec".to_owned(),
                serde_json::Number::from_f64(origin)
                    .map(Value::Number)
                    .unwrap_or(Value::Null),
            );
        }
    }
    let validated = validate_chart(&value);
    if validated.valid {
        if let Some(updated) = validated.chart {
            return updated;
        }
    }
    chart.clone()
}

/// Aligns a saved model chart's beat grid to its own notes when it predates `tempo.originSec`.
pub fn with_grid_origin_from_notes(chart: &Chart) -> Chart {
    if chart.tempo.origin_sec.is_some() || chart.notes.len() < 8 {
        return chart.clone();
    }
    let hits: Vec<GridHit> = chart
        .notes
        .iter()
        .map(|note| GridHit {
            time_sec: note.time_sec,
            pad: note.pad,
            strength: None,
            velocity: Some(note.velocity),
        })
        .collect();
    let raw = estimate_downbeat_origin(&hits, chart.tempo.bpm, None, 4.0);
    if !raw.is_finite() {
        return chart.clone();
    }
    let origin_sec = js_round(raw * 1000.0) / 1000.0;
    let mut value = serde_json::to_value(chart).unwrap_or(Value::Null);
    if let Some(tempo) = value.get_mut("tempo").and_then(Value::as_object_mut) {
        tempo.insert(
            "originSec".to_owned(),
            serde_json::Number::from_f64(origin_sec)
                .map(Value::Number)
                .unwrap_or(Value::Null),
        );
    }
    let validated = validate_chart(&value);
    if validated.valid {
        if let Some(updated) = validated.chart {
            return updated;
        }
    }
    chart.clone()
}
