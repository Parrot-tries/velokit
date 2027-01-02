//! Chart validation, canonicalization, JSON export and tempo/grid math.

use crate::jsnum::{js_number_to_string, js_round, js_to_fixed};
use crate::schema::{
    build_note_id, Chart, ChartNote, ChartTempo, DrumPad, TempoChange, MIN_SAME_PAD_GAP_SEC,
};
use crate::validate::{
    format_chart_issues, parse_chart_issues, ValidationIssue, ValidationResult, ZodIssue,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::cmp::Ordering;
use std::collections::{HashMap, HashSet};

pub const SNAP_DIVISIONS: [&str; 6] = ["1/4", "1/8", "1/16", "1/32", "1/8T", "1/16T"];

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum SnapDivision {
    #[serde(rename = "1/4")]
    Quarter,
    #[serde(rename = "1/8")]
    Eighth,
    #[serde(rename = "1/16")]
    Sixteenth,
    #[serde(rename = "1/32")]
    ThirtySecond,
    #[serde(rename = "1/8T")]
    EighthTriplet,
    #[serde(rename = "1/16T")]
    SixteenthTriplet,
}

impl SnapDivision {
    pub fn as_str(self) -> &'static str {
        match self {
            SnapDivision::Quarter => "1/4",
            SnapDivision::Eighth => "1/8",
            SnapDivision::Sixteenth => "1/16",
            SnapDivision::ThirtySecond => "1/32",
            SnapDivision::EighthTriplet => "1/8T",
            SnapDivision::SixteenthTriplet => "1/16T",
        }
    }

    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "1/4" => Some(SnapDivision::Quarter),
            "1/8" => Some(SnapDivision::Eighth),
            "1/16" => Some(SnapDivision::Sixteenth),
            "1/32" => Some(SnapDivision::ThirtySecond),
            "1/8T" => Some(SnapDivision::EighthTriplet),
            "1/16T" => Some(SnapDivision::SixteenthTriplet),
            _ => None,
        }
    }

    /// Beat length in quarter-note beats.
    pub fn beat_step(self) -> f64 {
        match self {
            SnapDivision::Quarter => 1.0,
            SnapDivision::Eighth => 0.5,
            SnapDivision::Sixteenth => 0.25,
            SnapDivision::ThirtySecond => 0.125,
            SnapDivision::EighthTriplet => 1.0 / 3.0,
            SnapDivision::SixteenthTriplet => 1.0 / 6.0,
        }
    }
}

pub fn subdivision_beat_step(division: SnapDivision) -> f64 {
    division.beat_step()
}

/// Collation key weights approximating en-US ICU `String.prototype.localeCompare` for
/// ASCII identifiers accepted by Chart v1 (`[A-Za-z0-9._:-]`).
fn collation_weight(ch: u8) -> Option<(u16, u16)> {
    // Primary ordering observed from ICU root/en-US: _ - : . digits letters; tertiary lower<upper.
    let primary = match ch {
        b'_' => Some(1u16),
        b'-' => Some(2),
        b':' => Some(3),
        b'.' => Some(4),
        b'0'..=b'9' => Some(10 + (ch - b'0') as u16),
        b'a'..=b'z' => Some(30 + (ch - b'a') as u16),
        b'A'..=b'Z' => Some(30 + (ch - b'A') as u16),
        _ => None,
    }?;
    let tertiary = match ch {
        b'a'..=b'z' => 0u16,
        b'A'..=b'Z' => 1,
        _ => 0,
    };
    Some((primary, tertiary))
}

/// Locale-aware comparison used to break note sort ties, matching `id.localeCompare`.
pub fn locale_compare_ascii(a: &str, b: &str) -> Ordering {
    let a_bytes = a.as_bytes();
    let b_bytes = b.as_bytes();
    let a_primary: Vec<u16> = a_bytes
        .iter()
        .filter_map(|byte| collation_weight(*byte).map(|(primary, _)| primary))
        .collect();
    let b_primary: Vec<u16> = b_bytes
        .iter()
        .filter_map(|byte| collation_weight(*byte).map(|(primary, _)| primary))
        .collect();
    let primary_order = a_primary.cmp(&b_primary);
    if primary_order != Ordering::Equal {
        return primary_order;
    }
    let a_tertiary: Vec<u16> = a_bytes
        .iter()
        .filter_map(|byte| collation_weight(*byte).map(|(_, tertiary)| tertiary))
        .collect();
    let b_tertiary: Vec<u16> = b_bytes
        .iter()
        .filter_map(|byte| collation_weight(*byte).map(|(_, tertiary)| tertiary))
        .collect();
    let tertiary_order = a_tertiary.cmp(&b_tertiary);
    if tertiary_order != Ordering::Equal {
        return tertiary_order;
    }
    // Exact-origin fallback: JavaScript treats strings comparing equal under collation as 0.
    // Tie order is preserved by stable sort, so returning Equal is correct.
    Ordering::Equal
}

/// Compares notes by time, then lane, then id (localeCompare semantics).
pub fn compare_notes(a: &ChartNote, b: &ChartNote) -> Ordering {
    if a.time_sec != b.time_sec {
        return if a.time_sec < b.time_sec {
            Ordering::Less
        } else {
            Ordering::Greater
        };
    }
    let lane_delta = a.pad.lane_index() as i64 - b.pad.lane_index() as i64;
    if lane_delta != 0 {
        return if lane_delta < 0 {
            Ordering::Less
        } else {
            Ordering::Greater
        };
    }
    locale_compare_ascii(&a.id, &b.id)
}

/// Returns a sorted clone of the notes array.
pub fn sort_notes(notes: &[ChartNote]) -> Vec<ChartNote> {
    let mut next = notes.to_vec();
    next.sort_by(compare_notes);
    next
}

/// Duplicate note ids, deduplicated and lexicographically sorted (JS default sort).
pub fn find_duplicate_note_ids<S: AsRef<str>>(ids: &[S]) -> Vec<String> {
    let mut seen: HashSet<&str> = HashSet::new();
    let mut duplicates: HashSet<&str> = HashSet::new();
    for id in ids {
        let id = id.as_ref();
        if seen.contains(id) {
            duplicates.insert(id);
        }
        seen.insert(id);
    }
    let mut out: Vec<String> = duplicates.into_iter().map(str::to_owned).collect();
    out.sort();
    out
}

/// Same-pad overlaps using the canonical note sort order.
pub fn find_overlaps(notes: &[ChartNote], min_gap_sec: f64) -> Vec<crate::validate::NoteOverlap> {
    let sorted = sort_notes(notes);
    let mut last_by_pad: HashMap<DrumPad, ChartNote> = HashMap::new();
    let mut overlaps = Vec::new();
    for note in sorted {
        if let Some(previous) = last_by_pad.get(&note.pad) {
            let gap_sec = note.time_sec - previous.time_sec;
            if gap_sec < min_gap_sec - 1e-9 {
                overlaps.push(crate::validate::NoteOverlap {
                    first_id: previous.id.clone(),
                    second_id: note.id.clone(),
                    pad: note.pad,
                    gap_sec,
                    gap_ms: gap_sec * 1000.0,
                });
            }
        }
        last_by_pad.insert(note.pad, note);
    }
    overlaps
}

pub fn find_overlaps_default(notes: &[ChartNote]) -> Vec<crate::validate::NoteOverlap> {
    find_overlaps(notes, MIN_SAME_PAD_GAP_SEC)
}

/// Sort and deduplicate tempo changes, dropping no-op markers.
pub fn normalize_beat_map(tempo: &ChartTempo) -> ChartTempo {
    let mut sorted: Vec<TempoChange> = tempo
        .beats
        .iter()
        .map(|beat| TempoChange {
            time_sec: js_round(beat.time_sec * 1_000_000.0) / 1_000_000.0,
            bpm: beat.bpm,
        })
        .collect();
    sorted.sort_by(|a, b| {
        a.time_sec
            .partial_cmp(&b.time_sec)
            .unwrap_or(Ordering::Equal)
    });

    let mut deduped: Vec<TempoChange> = Vec::new();
    for beat in sorted {
        if let Some(last) = deduped.last() {
            if (last.time_sec - beat.time_sec).abs() < 1e-9 {
                *deduped.last_mut().unwrap() = beat;
                continue;
            }
        }
        deduped.push(beat);
    }

    let mut beats: Vec<TempoChange> = Vec::new();
    let mut effective_bpm = tempo.bpm;
    for beat in deduped {
        if (beat.bpm - effective_bpm).abs() < 1e-9 {
            continue;
        }
        effective_bpm = beat.bpm;
        beats.push(beat);
    }
    ChartTempo {
        bpm: tempo.bpm,
        time_signature: tempo.time_signature,
        beats,
        origin_sec: tempo.origin_sec,
    }
}

/// Serializes a value with JavaScript JSON number formatting (compact).
pub fn js_json_compact(value: &Value) -> String {
    let mut out = String::new();
    write_js_json(value, &mut out, None, 0);
    out
}

/// Serializes a value like `JSON.stringify(value, null, 2)`.
pub fn js_json_pretty(value: &Value) -> String {
    let mut out = String::new();
    write_js_json(value, &mut out, Some(2), 0);
    out
}

fn write_js_json(value: &Value, out: &mut String, indent: Option<usize>, depth: usize) {
    match value {
        Value::Null => out.push_str("null"),
        Value::Bool(flag) => out.push_str(if *flag { "true" } else { "false" }),
        Value::Number(number) => out.push_str(&js_number_to_string(number.as_f64().unwrap_or(0.0))),
        Value::String(text) => out.push_str(&serde_json::to_string(text).unwrap_or_default()),
        Value::Array(items) => {
            if items.is_empty() {
                out.push_str("[]");
                return;
            }
            out.push('[');
            for (index, item) in items.iter().enumerate() {
                if index > 0 {
                    out.push(',');
                }
                if let Some(width) = indent {
                    out.push('\n');
                    push_spaces(out, (depth + 1) * width);
                }
                write_js_json(item, out, indent, depth + 1);
            }
            if let Some(width) = indent {
                out.push('\n');
                push_spaces(out, depth * width);
            }
            out.push(']');
        }
        Value::Object(map) => {
            if map.is_empty() {
                out.push_str("{}");
                return;
            }
            out.push('{');
            for (index, (key, item)) in map.iter().enumerate() {
                if index > 0 {
                    out.push(',');
                }
                if let Some(width) = indent {
                    out.push('\n');
                    push_spaces(out, (depth + 1) * width);
                }
                out.push_str(&serde_json::to_string(key).unwrap_or_default());
                out.push(':');
                if indent.is_some() {
                    out.push(' ');
                }
                write_js_json(item, out, indent, depth + 1);
            }
            if let Some(width) = indent {
                out.push('\n');
                push_spaces(out, depth * width);
            }
            out.push('}');
        }
    }
}

fn push_spaces(out: &mut String, count: usize) {
    for _ in 0..count {
        out.push(' ');
    }
}

fn chart_value(chart: &Chart) -> Value {
    serde_json::to_value(chart).unwrap_or(Value::Null)
}

/// Parses, validates and canonicalizes a chart.
pub fn normalize_chart(input: &Value) -> Result<Chart, Vec<ZodIssue>> {
    let parsed = parse_chart_issues(input)?;
    let canonical = Chart {
        tempo: normalize_beat_map(&parsed.tempo),
        notes: sort_notes(&parsed.notes),
        ..parsed
    };
    let value = chart_value(&canonical);
    parse_chart_issues(&value)
}

/// Boundary validator returning structured errors instead of throwing.
pub fn validate_chart(input: &Value) -> ValidationResult {
    let parsed = match parse_chart_issues(input) {
        Ok(chart) => chart,
        Err(issues) => {
            return ValidationResult {
                valid: false,
                chart: None,
                errors: format_chart_issues(&issues)
                    .into_iter()
                    .map(|mut issue| {
                        issue.code = issue.code.to_uppercase();
                        issue
                    })
                    .collect(),
                normalized: false,
            };
        }
    };

    let mut errors: Vec<ValidationIssue> = Vec::new();
    for id in find_duplicate_note_ids(
        &parsed
            .notes
            .iter()
            .map(|note| note.id.clone())
            .collect::<Vec<_>>(),
    ) {
        errors.push(ValidationIssue {
            code: "DUPLICATE_NOTE_ID".to_owned(),
            message: format!("Duplicate note id '{id}'"),
            path: "notes".to_owned(),
        });
    }
    for overlap in find_overlaps(&parsed.notes, MIN_SAME_PAD_GAP_SEC) {
        errors.push(ValidationIssue {
            code: "NOTE_OVERLAP".to_owned(),
            message: format!(
                "Notes '{}' and '{}' on '{}' are {} ms apart",
                overlap.first_id,
                overlap.second_id,
                overlap.pad.as_str(),
                js_to_fixed(overlap.gap_ms, 1)
            ),
            path: "notes".to_owned(),
        });
    }
    if !errors.is_empty() {
        return ValidationResult {
            valid: false,
            chart: None,
            errors,
            normalized: false,
        };
    }

    let canonical = Chart {
        tempo: normalize_beat_map(&parsed.tempo),
        notes: sort_notes(&parsed.notes),
        ..parsed.clone()
    };
    let canonical_value = chart_value(&canonical);
    let canonical_parsed = match parse_chart_issues(&canonical_value) {
        Ok(chart) => chart,
        Err(issues) => {
            return ValidationResult {
                valid: false,
                chart: None,
                errors: format_chart_issues(&issues)
                    .into_iter()
                    .map(|mut issue| {
                        issue.code = issue.code.to_uppercase();
                        issue
                    })
                    .collect(),
                normalized: false,
            };
        }
    };

    let parsed_value = chart_value(&parsed);
    let was_normalized =
        js_json_compact(
            &chart_value(&canonical)
                .get("notes")
                .cloned()
                .unwrap_or(Value::Null),
        ) != js_json_compact(&parsed_value.get("notes").cloned().unwrap_or(Value::Null))
            || js_json_compact(
                &chart_value(&canonical)
                    .get("tempo")
                    .cloned()
                    .unwrap_or(Value::Null),
            ) != js_json_compact(&parsed_value.get("tempo").cloned().unwrap_or(Value::Null));

    ValidationResult {
        valid: true,
        chart: Some(canonical_parsed),
        errors: Vec::new(),
        normalized: was_normalized,
    }
}

/// Canonical chart JSON with two-space indentation and trailing newline.
pub fn chart_to_json(input: &Value) -> Result<String, Vec<ZodIssue>> {
    let chart = normalize_chart(input)?;
    Ok(format!("{}\n", js_json_pretty(&chart_value(&chart))))
}

/// BPM in effect at a chart-timeline position.
pub fn get_bpm_at_time(tempo: &ChartTempo, time_sec: f64) -> f64 {
    let mut bpm = tempo.bpm;
    for beat in &tempo.beats {
        if beat.time_sec <= time_sec + 1e-9 {
            bpm = beat.bpm;
        } else {
            break;
        }
    }
    bpm
}

/// Converts a chart-timeline position (seconds) to quarter-note beats.
pub fn seconds_to_beat(tempo: &ChartTempo, time_sec: f64) -> f64 {
    let origin = tempo.origin_sec.unwrap_or(0.0).max(0.0);
    let initial_bpm = get_bpm_at_time(tempo, origin);
    if time_sec <= origin {
        return ((time_sec - origin) * initial_bpm) / 60.0;
    }
    let mut segment_time = origin;
    let mut segment_beat = 0.0;
    let mut segment_bpm = initial_bpm;
    for beat in &tempo.beats {
        if beat.time_sec <= origin + 1e-9 {
            continue;
        }
        if beat.time_sec > time_sec {
            break;
        }
        segment_beat += ((beat.time_sec - segment_time) * segment_bpm) / 60.0;
        segment_time = beat.time_sec;
        segment_bpm = beat.bpm;
    }
    segment_beat + ((time_sec - segment_time) * segment_bpm) / 60.0
}

/// Converts quarter-note beats to chart-timeline seconds across tempo changes.
pub fn beat_to_seconds(tempo: &ChartTempo, beat_position: f64) -> f64 {
    let origin = tempo.origin_sec.unwrap_or(0.0).max(0.0);
    let initial_bpm = get_bpm_at_time(tempo, origin);
    if beat_position <= 0.0 {
        return origin + (beat_position * 60.0) / initial_bpm;
    }
    let mut segment_time = origin;
    let mut segment_beat = 0.0;
    let mut segment_bpm = initial_bpm;
    for beat in &tempo.beats {
        if beat.time_sec <= origin + 1e-9 {
            continue;
        }
        let marker_beat = segment_beat + ((beat.time_sec - segment_time) * segment_bpm) / 60.0;
        if beat_position <= marker_beat + 1e-12 {
            return segment_time + ((beat_position - segment_beat) * 60.0) / segment_bpm;
        }
        segment_time = beat.time_sec;
        segment_beat = marker_beat;
        segment_bpm = beat.bpm;
    }
    segment_time + ((beat_position - segment_beat) * 60.0) / segment_bpm
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BeatGridEntry {
    pub beat_index: usize,
    pub time_sec: f64,
    pub bar_index: usize,
    pub bar_number: usize,
    pub beat_in_bar: usize,
    pub is_downbeat: bool,
    pub bpm: f64,
}

/// Beat/bar grid entries (quarter-note beats) covering [0, endSec).
pub fn build_beat_grid(tempo: &ChartTempo, end_sec: f64) -> Vec<BeatGridEntry> {
    if !(end_sec > 0.0) {
        return Vec::new();
    }
    let end_beat = seconds_to_beat(tempo, end_sec);
    let beat_count = (end_beat - 1e-9).ceil().max(0.0);
    let capped = beat_count.min(500_000.0) as usize;
    let numerator = (tempo.time_signature[0] as f64).floor().max(1.0) as usize;
    let mut grid = Vec::new();
    for beat_index in 0..capped {
        let time_sec = beat_to_seconds(tempo, beat_index as f64);
        if time_sec > end_sec + 1e-9 {
            break;
        }
        let bar_index = beat_index / numerator;
        grid.push(BeatGridEntry {
            beat_index,
            time_sec,
            bar_index,
            bar_number: bar_index + 1,
            beat_in_bar: beat_index % numerator,
            is_downbeat: beat_index % numerator == 0,
            bpm: get_bpm_at_time(tempo, time_sec),
        });
    }
    grid
}

pub fn snap_beat_to_grid(beat_position: f64, division: SnapDivision) -> f64 {
    let step = division.beat_step();
    js_round(beat_position / step) * step
}

pub fn snap_time_to_grid(tempo: &ChartTempo, time_sec: f64, division: SnapDivision) -> f64 {
    let beat = seconds_to_beat(tempo, time_sec);
    beat_to_seconds(tempo, snap_beat_to_grid(beat, division).max(0.0))
}

pub fn step_time_by_grid(
    tempo: &ChartTempo,
    time_sec: f64,
    division: SnapDivision,
    direction: i32,
    multiplier: f64,
) -> f64 {
    let beat = seconds_to_beat(tempo, time_sec);
    let step = division.beat_step() * multiplier * (direction as f64);
    beat_to_seconds(tempo, beat + step).max(0.0)
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TimelineGridLine {
    pub time_sec: f64,
    pub kind: String,
    pub bar_number: Option<usize>,
    pub beat: f64,
}

/// Subdivision-aware grid lines for timeline rendering.
pub fn build_timeline_grid(
    tempo: &ChartTempo,
    start_sec: f64,
    end_sec: f64,
    division: SnapDivision,
    max_lines: f64,
) -> Vec<TimelineGridLine> {
    if !(end_sec > start_sec) {
        return Vec::new();
    }
    let step = division.beat_step();
    let start_beat = seconds_to_beat(tempo, start_sec.max(0.0));
    let end_beat = seconds_to_beat(tempo, end_sec.max(0.0));
    let first_index = (start_beat / step + 1e-9).floor().max(0.0);
    let last_index = (end_beat / step - 1e-9).ceil();
    let numerator = (tempo.time_signature[0] as f64).floor().max(1.0) as i64;
    let span = last_index - first_index + 1.0;
    // Mirrors `Math.max(1, Math.ceil(span / maxLines))`: maxLines = 0 gives Infinity,
    // so the loop emits the first line and advances past the end.
    let stride = (span / max_lines).ceil().max(1.0);
    let mut lines = Vec::new();
    let mut index = first_index;
    let max_iterations = 2_000_000usize;
    let mut iterations = 0usize;
    while index <= last_index && iterations < max_iterations {
        iterations += 1;
        let beat = index * step;
        let time_sec = beat_to_seconds(tempo, beat);
        index += stride;
        if time_sec < start_sec - 1e-6 || time_sec > end_sec + 1e-6 {
            continue;
        }
        let rounded_beat = js_round(beat);
        let is_whole_beat = (beat - rounded_beat).abs() < 1e-6;
        let is_bar = is_whole_beat && (rounded_beat as i64) % numerator == 0;
        let bar_index = if is_bar {
            Some((rounded_beat / numerator as f64).floor() as i64)
        } else {
            None
        };
        lines.push(TimelineGridLine {
            time_sec,
            kind: if is_bar {
                "bar".to_owned()
            } else if is_whole_beat {
                "beat".to_owned()
            } else {
                "sub".to_owned()
            },
            bar_number: bar_index.map(|value| (value + 1) as usize),
            beat,
        });
    }
    lines
}

/// Zero-based bar index containing timeSec.
pub fn get_bar_index_at_time(tempo: &ChartTempo, time_sec: f64) -> i64 {
    let numerator = (tempo.time_signature[0] as f64).floor().max(1.0);
    let beat = seconds_to_beat(tempo, time_sec.max(0.0));
    (beat / numerator).floor().max(0.0) as i64
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BarBounds {
    pub start_sec: f64,
    pub end_sec: f64,
}

pub fn get_bar_bounds(tempo: &ChartTempo, bar_index: f64) -> BarBounds {
    let numerator = (tempo.time_signature[0] as f64).floor().max(1.0);
    BarBounds {
        start_sec: beat_to_seconds(tempo, bar_index * numerator),
        end_sec: beat_to_seconds(tempo, (bar_index + 1.0) * numerator),
    }
}

pub fn count_bars(tempo: &ChartTempo, duration_sec: f64) -> f64 {
    let numerator = (tempo.time_signature[0] as f64).floor().max(1.0);
    (seconds_to_beat(tempo, duration_sec.max(0.0)) / numerator)
        .ceil()
        .max(1.0)
}

pub fn filter_chart_by_pad(chart: &Chart, pad: Option<DrumPad>) -> Chart {
    match pad {
        None => chart.clone(),
        Some(target) => {
            let mut next = chart.clone();
            next.notes.retain(|note| note.pad == target);
            next
        }
    }
}

pub fn estimate_chart_duration(notes: &[ChartNote], bpm: f64, trailing_bars: f64) -> f64 {
    let last_note = notes
        .iter()
        .fold(0.0_f64, |max, note| max.max(note.time_sec));
    (last_note + trailing_bars * 4.0 * (60.0 / bpm.max(1.0))).max(2.0)
}

/// Creates a collision-free note id for editor-created notes.
pub fn create_note_id<S: AsRef<str>>(
    existing: &[S],
    time_sec: f64,
    pad: DrumPad,
    seed: i64,
) -> String {
    let taken: HashSet<&str> = existing.iter().map(|id| id.as_ref()).collect();
    let base = format!(
        "{}-{}",
        pad.as_str().replace('_', "-"),
        js_number_to_string(js_round(time_sec * 1000.0))
    );
    let mut id = if seed > 0 {
        format!("{base}-{seed}")
    } else {
        base.clone()
    };
    let mut suffix: i64 = 1;
    while taken.contains(id.as_str()) {
        id = format!("{base}-{}", seed + suffix);
        suffix += 1;
    }
    id
}

/// Convenience wrapper matching the default `seed = 0`.
pub fn create_note_id_default<S: AsRef<str>>(
    existing: &[S],
    time_sec: f64,
    pad: DrumPad,
) -> String {
    create_note_id(existing, time_sec, pad, 0)
}

/// Validates a raw JSON string through the chart boundary and returns its canonical form.
pub fn parse_chart_json(text: &str) -> Result<Chart, String> {
    let value: Value = serde_json::from_str(text).map_err(|error| error.to_string())?;
    crate::validate::parse_chart(&value).map_err(|issues| {
        let formatted: Vec<String> = format_chart_issues(&issues)
            .into_iter()
            .map(|issue| format!("{}: {}", issue.path, issue.message))
            .collect();
        formatted.join("; ")
    })
}

/// Re-export used by starter groove construction and downstream tools.
pub fn finalize_chart(chart: &Chart) -> Result<Chart, Vec<ZodIssue>> {
    let value = chart_value(chart);
    normalize_chart(&value)
}

/// Used by UI layers that need a guaranteed id base.
pub fn note_id_base(time_sec: f64, pad: DrumPad) -> String {
    build_note_id(pad, time_sec)
}
