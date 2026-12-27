//! Structural and timing validation mirroring `packages/chart-schema`.

use crate::schema::{
    Chart, DrumPad, MAX_BPM, MAX_CHART_DURATION_SEC, MAX_NOTES_PER_CHART, MIN_BPM,
    MIN_SAME_PAD_GAP_SEC, SCHEMA_VERSION,
};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};
use std::fmt;

const NORMALIZED_ID_CHARS: usize = 128;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ValidationIssue {
    pub code: String,
    pub message: String,
    pub path: String,
}

impl ValidationIssue {
    fn new(code: &str, path: &str, message: impl Into<String>) -> Self {
        Self {
            code: code.to_owned(),
            message: message.into(),
            path: path.to_owned(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ValidationReport {
    pub valid: bool,
    pub errors: Vec<ValidationIssue>,
}

#[derive(Debug)]
pub enum ValidationError {
    Parse(serde_json::Error),
    Invalid(Vec<ValidationIssue>),
}

impl fmt::Display for ValidationError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            ValidationError::Parse(error) => write!(formatter, "invalid chart JSON: {error}"),
            ValidationError::Invalid(issues) => {
                let first = issues
                    .first()
                    .map(|issue| format!("{}: {}", issue.path, issue.message))
                    .unwrap_or_else(|| "chart is invalid".to_owned());
                write!(formatter, "{first} ({} issue(s))", issues.len())
            }
        }
    }
}

impl std::error::Error for ValidationError {}

impl From<serde_json::Error> for ValidationError {
    fn from(error: serde_json::Error) -> Self {
        ValidationError::Parse(error)
    }
}

fn is_valid_id(value: &str) -> bool {
    let mut chars = value.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    if !first.is_ascii_alphanumeric() {
        return false;
    }
    let mut count = 1usize;
    for ch in chars {
        count += 1;
        if count > NORMALIZED_ID_CHARS {
            return false;
        }
        if !(ch.is_ascii_alphanumeric() || matches!(ch, '.' | '_' | ':' | '-')) {
            return false;
        }
    }
    true
}

fn validate_identifier(value: &str, label: &str, path: &str, issues: &mut Vec<ValidationIssue>) {
    if value.is_empty() {
        issues.push(ValidationIssue::new(
            "INVALID_ID",
            path,
            format!("{label} must not be empty"),
        ));
    } else if !is_valid_id(value) {
        issues.push(ValidationIssue::new(
            "INVALID_ID",
            path,
            format!("{label} must match ^[A-Za-z0-9][A-Za-z0-9._:-]{{0,127}}$"),
        ));
    }
}

fn validate_text(
    value: &str,
    label: &str,
    max_len: usize,
    path: &str,
    issues: &mut Vec<ValidationIssue>,
) {
    let trimmed = value.trim();
    if trimmed.is_empty() {
        issues.push(ValidationIssue::new(
            "EMPTY_TEXT",
            path,
            format!("{label} must not be empty"),
        ));
    } else if trimmed.chars().count() > max_len {
        issues.push(ValidationIssue::new(
            "TEXT_TOO_LONG",
            path,
            format!("{label} exceeds {max_len} characters"),
        ));
    }
}

fn check_finite(value: f64, path: &str, label: &str, issues: &mut Vec<ValidationIssue>) -> bool {
    if value.is_finite() {
        true
    } else {
        issues.push(ValidationIssue::new(
            "NON_FINITE",
            path,
            format!("{label} must be a finite number"),
        ));
        false
    }
}

/// Runs every Chart v1 invariant on an already-parsed chart.
pub fn validate_chart(chart: &Chart) -> Vec<ValidationIssue> {
    let mut issues = Vec::new();

    if chart.schema_version != SCHEMA_VERSION {
        issues.push(ValidationIssue::new(
            "UNSUPPORTED_SCHEMA_VERSION",
            "schemaVersion",
            format!(
                "schemaVersion must be {SCHEMA_VERSION}, received {}",
                chart.schema_version
            ),
        ));
    }

    validate_identifier(&chart.id, "chart id", "id", &mut issues);
    validate_text(&chart.title, "title", 160, "title", &mut issues);
    validate_text(&chart.artist, "artist", 160, "artist", &mut issues);
    validate_text(&chart.license, "license", 120, "license", &mut issues);

    // Audio block.
    let duration_ok = check_finite(
        chart.audio.duration_sec,
        "audio.durationSec",
        "durationSec",
        &mut issues,
    );
    if duration_ok && !(0.5..=MAX_CHART_DURATION_SEC).contains(&chart.audio.duration_sec) {
        issues.push(ValidationIssue::new(
            "DURATION_RANGE",
            "audio.durationSec",
            format!("durationSec must be between 0.5 and {MAX_CHART_DURATION_SEC}"),
        ));
    }
    if check_finite(
        chart.audio.offset_ms,
        "audio.offsetMs",
        "offsetMs",
        &mut issues,
    ) && !(-5000.0..=5000.0).contains(&chart.audio.offset_ms)
    {
        issues.push(ValidationIssue::new(
            "OFFSET_RANGE",
            "audio.offsetMs",
            "offsetMs must be between -5000 and 5000",
        ));
    }
    let audio_duration = if duration_ok {
        chart.audio.duration_sec
    } else {
        f64::INFINITY
    };
    if let Some(url) = &chart.audio.url {
        if url.len() > 2048 {
            issues.push(ValidationIssue::new(
                "URL_TOO_LONG",
                "audio.url",
                "audio.url exceeds 2048 characters",
            ));
        }
        if !(url.starts_with("https://") || url.starts_with("http://")) {
            issues.push(ValidationIssue::new(
                "URL_SCHEME",
                "audio.url",
                "audio.url must use http:// or https://",
            ));
        }
    }
    if matches!(chart.audio.mode, crate::schema::AudioMode::Url)
        && chart
            .audio
            .url
            .as_deref()
            .map(str::trim)
            .unwrap_or("")
            .is_empty()
    {
        issues.push(ValidationIssue::new(
            "MISSING_AUDIO_URL",
            "audio.url",
            "audio.url is required when audio.mode is 'url'",
        ));
    }

    // Tempo block.
    let bpm_valid = check_finite(chart.tempo.bpm, "tempo.bpm", "bpm", &mut issues)
        && (MIN_BPM..=MAX_BPM).contains(&chart.tempo.bpm);
    if !bpm_valid {
        issues.push(ValidationIssue::new(
            "BPM_RANGE",
            "tempo.bpm",
            format!("tempo.bpm must be between {MIN_BPM} and {MAX_BPM}"),
        ));
    }
    let [numerator, denominator] = chart.tempo.time_signature;
    if !(1..=16).contains(&numerator) {
        issues.push(ValidationIssue::new(
            "TIME_SIGNATURE",
            "tempo.timeSignature[0]",
            "time signature numerator must be between 1 and 16",
        ));
    }
    if !matches!(denominator, 1 | 2 | 4 | 8 | 16 | 32) {
        issues.push(ValidationIssue::new(
            "TIME_SIGNATURE",
            "tempo.timeSignature[1]",
            "time signature denominator must be a power of two between 1 and 32",
        ));
    }
    if chart.tempo.beats.len() > 4096 {
        issues.push(ValidationIssue::new(
            "TOO_MANY_TEMPO_CHANGES",
            "tempo.beats",
            "tempo.beats may contain at most 4096 entries",
        ));
    }
    let mut previous_beat_us: Option<i128> = None;
    for (index, beat) in chart.tempo.beats.iter().enumerate() {
        let path = format!("tempo.beats[{index}]");
        if check_finite(
            beat.time_sec,
            &format!("{path}.timeSec"),
            "timeSec",
            &mut issues,
        ) {
            if beat.time_sec < 0.0 {
                issues.push(ValidationIssue::new(
                    "NEGATIVE_TIME",
                    &format!("{path}.timeSec"),
                    "tempo change timeSec must be non-negative",
                ));
            }
            if beat.time_sec > audio_duration + 1e-6 {
                issues.push(ValidationIssue::new(
                    "TEMPO_AFTER_END",
                    &format!("{path}.timeSec"),
                    "tempo change occurs after the chart duration",
                ));
            }
            let micros = (beat.time_sec * 1_000_000.0).round() as i128;
            if previous_beat_us.is_some_and(|previous| micros < previous) {
                issues.push(ValidationIssue::new(
                    "UNSORTED_TEMPO",
                    &format!("{path}.timeSec"),
                    "tempo changes must be sorted by timeSec",
                ));
            }
            previous_beat_us = Some(micros);
        }
        if check_finite(beat.bpm, &format!("{path}.bpm"), "bpm", &mut issues)
            && !(MIN_BPM..=MAX_BPM).contains(&beat.bpm)
        {
            issues.push(ValidationIssue::new(
                "BPM_RANGE",
                &format!("{path}.bpm"),
                format!("tempo change bpm must be between {MIN_BPM} and {MAX_BPM}"),
            ));
        }
    }

    // Kit mapping must define a label for every canonical pad.
    for pad in DrumPad::ALL {
        let path = format!("kitMapping.{}", pad.as_str());
        match chart.kit_mapping.get(&pad) {
            None => issues.push(ValidationIssue::new(
                "MISSING_KIT_MAPPING",
                &path,
                format!("kitMapping is missing '{}'", pad.as_str()),
            )),
            Some(label) => validate_text(label, "kit label", 64, &path, &mut issues),
        }
    }

    // MIDI mapping keys must be valid 7-bit notes.
    for note in chart.midi_mapping.keys() {
        if *note > 127 {
            issues.push(ValidationIssue::new(
                "INVALID_MIDI_NOTE",
                "midiMapping",
                format!("MIDI note {note} is outside 0..=127"),
            ));
        }
    }

    // Notes.
    if chart.notes.len() > MAX_NOTES_PER_CHART {
        issues.push(ValidationIssue::new(
            "TOO_MANY_NOTES",
            "notes",
            format!("charts may contain at most {MAX_NOTES_PER_CHART} notes"),
        ));
    }
    let mut seen_ids = BTreeSet::new();
    let mut sorted_notes: Vec<(usize, f64, DrumPad, &str)> = Vec::with_capacity(chart.notes.len());
    for (index, note) in chart.notes.iter().enumerate() {
        let path = format!("notes[{index}]");
        if note.id.is_empty() || note.id.chars().count() > 128 || !is_valid_id(&note.id) {
            issues.push(ValidationIssue::new(
                "INVALID_NOTE_ID",
                &format!("{path}.id"),
                "note id must match ^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$",
            ));
        }
        if !seen_ids.insert(note.id.as_str()) {
            issues.push(ValidationIssue::new(
                "DUPLICATE_NOTE_ID",
                &format!("{path}.id"),
                format!("duplicate note id '{}'", note.id),
            ));
        }
        let time_ok = check_finite(
            note.time_sec,
            &format!("{path}.timeSec"),
            "timeSec",
            &mut issues,
        );
        if time_ok {
            if note.time_sec < 0.0 {
                issues.push(ValidationIssue::new(
                    "NEGATIVE_TIME",
                    &format!("{path}.timeSec"),
                    "note timeSec must be non-negative",
                ));
            }
            if note.time_sec > audio_duration + 1e-6 {
                issues.push(ValidationIssue::new(
                    "NOTE_AFTER_END",
                    &format!("{path}.timeSec"),
                    format!("note '{}' starts after the chart duration", note.id),
                ));
            }
            sorted_notes.push((index, note.time_sec, note.pad, note.id.as_str()));
        }
        let velocity_ok = check_finite(
            note.velocity,
            &format!("{path}.velocity"),
            "velocity",
            &mut issues,
        );
        if velocity_ok && !(0.0..=1.0).contains(&note.velocity) {
            issues.push(ValidationIssue::new(
                "VELOCITY_RANGE",
                &format!("{path}.velocity"),
                "velocity must be between 0 and 1",
            ));
        }
    }

    // Overlap check on a time-sorted view, matching the TypeScript superRefine.
    sorted_notes.sort_by(|a, b| {
        a.1.total_cmp(&b.1)
            .then_with(|| a.2.lane_index().cmp(&b.2.lane_index()))
            .then_with(|| a.3.cmp(b.3))
    });
    let mut last_by_pad: BTreeMap<DrumPad, (usize, f64, String)> = BTreeMap::new();
    for (index, time_sec, pad, id) in sorted_notes {
        if let Some((_, previous_time, previous_id)) = last_by_pad.get(&pad) {
            let gap = time_sec - previous_time;
            if gap < MIN_SAME_PAD_GAP_SEC - 1e-9 {
                issues.push(ValidationIssue::new(
                    "NOTE_OVERLAP",
                    &format!("notes[{index}].timeSec"),
                    format!(
                        "pad '{}' notes '{}' and '{}' overlap ({:.1} ms apart; minimum is {:.0} ms)",
                        pad.as_str(),
                        id,
                        previous_id,
                        gap * 1000.0,
                        MIN_SAME_PAD_GAP_SEC * 1000.0
                    ),
                ));
            }
        }
        last_by_pad.insert(pad, (index, time_sec, id.to_owned()));
    }

    issues
}

pub fn validation_report(chart: &Chart) -> ValidationReport {
    let errors = validate_chart(chart);
    ValidationReport {
        valid: errors.is_empty(),
        errors,
    }
}

/// Parses chart JSON and returns a validation report. Malformed JSON is an error; a
/// well-formed but invalid chart produces `Ok(report)` with `valid == false`.
pub fn validate_json(json: &str) -> Result<ValidationReport, serde_json::Error> {
    let chart: Chart = serde_json::from_str(json)?;
    Ok(validation_report(&chart))
}

/// Parses and validates in one step, returning structured errors.
pub fn parse_and_validate(json: &str) -> Result<Chart, ValidationError> {
    let chart: Chart = serde_json::from_str(json)?;
    let issues = validate_chart(&chart);
    if issues.is_empty() {
        Ok(chart)
    } else {
        Err(ValidationError::Invalid(issues))
    }
}
