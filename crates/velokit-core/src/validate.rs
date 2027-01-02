//! Chart v1 validation with Zod-compatible issue generation and ordering.
//!
//! The TypeScript boundary schema is enforced with Zod 3. This module reproduces the
//! observable contract: issue codes, messages, paths, ordering, coercion (title/artist/
//! license trimming, numeric MIDI keys) and the superRefine pass for cross-field rules.

use crate::jsnum::{js_round, js_to_fixed};
use crate::schema::{
    default_kit_mapping, AudioMode, Chart, ChartAudio, ChartNote, ChartTempo, Difficulty, DrumPad,
    Hand, TempoChange, MAX_BPM, MAX_CHART_DURATION_SEC, MAX_NOTES_PER_CHART, MIN_BPM,
    MIN_SAME_PAD_GAP_SEC, SCHEMA_VERSION,
};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::collections::{BTreeMap, HashMap, HashSet};

const MAX_TEMPO_CHANGES: usize = 4_096;
const MAX_NOTES: usize = MAX_NOTES_PER_CHART;

const DRUM_PAD_OPTIONS: &str =
    "'kick' | 'snare' | 'hihat_closed' | 'hihat_open' | 'tom_high' | 'tom_mid' | 'tom_floor' | 'crash_left' | 'crash_right' | 'ride'";
const HAND_OPTIONS: &str = "'L' | 'R' | 'ANY'";
const DIFFICULTY_OPTIONS: &str = "'beginner' | 'intermediate' | 'advanced'";
const AUDIO_MODE_OPTIONS: &str = "'synth' | 'local' | 'url'";

/// Internal Zod-style issue with structured path segments.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ZodIssue {
    pub code: String,
    pub path: Vec<PathPart>,
    pub message: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum PathPart {
    Key(String),
    Index(usize),
}

impl ZodIssue {
    pub fn formatted_path(&self) -> String {
        if self.path.is_empty() {
            return "(root)".to_owned();
        }
        self.path
            .iter()
            .map(|part| match part {
                PathPart::Key(key) => key.clone(),
                PathPart::Index(index) => index.to_string(),
            })
            .collect::<Vec<_>>()
            .join(".")
    }
}

/// Public boundary issue, field order matches `ValidationIssue` JSON (`code`,`message`,`path`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ValidationIssue {
    pub code: String,
    pub message: String,
    pub path: String,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ValidationResult {
    pub valid: bool,
    pub chart: Option<Chart>,
    pub errors: Vec<ValidationIssue>,
    pub normalized: bool,
}

/// Note overlap report, matching `NoteOverlap`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NoteOverlap {
    pub first_id: String,
    pub second_id: String,
    pub pad: DrumPad,
    pub gap_sec: f64,
    pub gap_ms: f64,
}

type Path = Vec<PathPart>;
type Issues = Vec<ZodIssue>;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Status {
    Valid,
    Dirty,
    Aborted,
}

#[derive(Debug, Clone)]
struct Parsed<T> {
    status: Status,
    value: Option<T>,
}

impl<T> Parsed<T> {
    fn valid(value: T) -> Self {
        Self {
            status: Status::Valid,
            value: Some(value),
        }
    }
    fn dirty(value: T) -> Self {
        Self {
            status: Status::Dirty,
            value: Some(value),
        }
    }
    fn aborted() -> Self {
        Self {
            status: Status::Aborted,
            value: None,
        }
    }
    fn is_aborted(&self) -> bool {
        self.status == Status::Aborted
    }
}

fn key_path(path: &Path, key: &str) -> Path {
    let mut next = path.clone();
    next.push(PathPart::Key(key.to_owned()));
    next
}

fn index_path(path: &Path, index: usize) -> Path {
    let mut next = path.clone();
    next.push(PathPart::Index(index));
    next
}

fn push_issue(issues: &mut Issues, code: &str, path: &Path, message: String) {
    issues.push(ZodIssue {
        code: code.to_owned(),
        path: path.clone(),
        message,
    });
}

/// Label used by `getParsedType` in Zod messages.
fn parsed_type(value: &Value) -> &'static str {
    match value {
        Value::Null => "null",
        Value::Bool(_) => "boolean",
        Value::Number(_) => "number",
        Value::String(_) => "string",
        Value::Array(_) => "array",
        Value::Object(_) => "object",
    }
}

fn stringify_received_string(value: &str) -> String {
    format!("'{value}'")
}

fn invalid_type(issues: &mut Issues, path: &Path, expected: &str, value: &Value) -> Parsed<()> {
    push_issue(
        issues,
        "invalid_type",
        path,
        format!("Expected {expected}, received {}", parsed_type(value)),
    );
    Parsed::aborted()
}

fn json_number(value: f64) -> String {
    crate::jsnum::js_number_to_string(value)
}

/// Parses a finite Zod number with min/max checks.
fn parse_number(
    value: &Value,
    path: &Path,
    issues: &mut Issues,
    min: Option<f64>,
    max: Option<f64>,
    integer: bool,
) -> Parsed<f64> {
    let Value::Number(number) = value else {
        return invalid_type(issues, path, "number", value).cast();
    };
    let Some(parsed) = number.as_f64() else {
        return invalid_type(issues, path, "number", value).cast();
    };
    if parsed.is_nan() {
        push_issue(
            issues,
            "invalid_type",
            path,
            "Expected number, received nan".to_owned(),
        );
        return Parsed::aborted();
    }
    let mut dirty = false;
    if !parsed.is_finite() {
        push_issue(
            issues,
            "not_finite",
            path,
            "Number must be finite".to_owned(),
        );
        dirty = true;
    }
    if integer && parsed.is_finite() && parsed.fract() != 0.0 {
        push_issue(
            issues,
            "invalid_type",
            path,
            "Expected integer, received float".to_owned(),
        );
        dirty = true;
    }
    if let Some(minimum) = min {
        if parsed < minimum {
            push_issue(
                issues,
                "too_small",
                path,
                format!(
                    "Number must be greater than or equal to {}",
                    json_number(minimum)
                ),
            );
            dirty = true;
        }
    }
    if let Some(maximum) = max {
        if parsed > maximum {
            push_issue(
                issues,
                "too_big",
                path,
                format!(
                    "Number must be less than or equal to {}",
                    json_number(maximum)
                ),
            );
            dirty = true;
        }
    }
    if dirty {
        Parsed::dirty(parsed)
    } else {
        Parsed::valid(parsed)
    }
}

impl Parsed<()> {
    fn cast<T>(self) -> Parsed<T> {
        Parsed::aborted()
    }
}

/// JavaScript `String.prototype.trim` whitespace set.
fn js_is_whitespace(ch: char) -> bool {
    matches!(
        ch,
        '\u{0009}'
            | '\u{000A}'
            | '\u{000B}'
            | '\u{000C}'
            | '\u{000D}'
            | '\u{0020}'
            | '\u{00A0}'
            | '\u{1680}'
            | '\u{2000}'
            ..='\u{200A}'
                | '\u{2028}'
                | '\u{2029}'
                | '\u{202F}'
                | '\u{205F}'
                | '\u{3000}'
                | '\u{FEFF}'
    )
}

pub fn js_trim(value: &str) -> &str {
    value.trim_matches(js_is_whitespace)
}

/// Length in UTF-16 code units, matching JavaScript string `.length`.
fn js_length(value: &str) -> usize {
    value.encode_utf16().count()
}

#[derive(Default)]
struct StringRules {
    trim: bool,
    min: Option<usize>,
    max: Option<usize>,
    regex: Option<(&'static str, &'static str)>,
    url: bool,
}

fn parse_string(
    value: &Value,
    path: &Path,
    issues: &mut Issues,
    rules: StringRules,
) -> Parsed<String> {
    let Value::String(raw) = value else {
        return invalid_type(issues, path, "string", value).cast();
    };
    let text: String = if rules.trim {
        js_trim(raw).to_owned()
    } else {
        raw.clone()
    };
    let len = js_length(&text);
    let mut dirty = false;
    if rules.url && url::Url::parse(&text).is_err() {
        push_issue(issues, "invalid_string", path, "Invalid url".to_owned());
        dirty = true;
    }
    if let Some(minimum) = rules.min {
        if len < minimum {
            push_issue(
                issues,
                "too_small",
                path,
                format!("String must contain at least {minimum} character(s)"),
            );
            dirty = true;
        }
    }
    if let Some(maximum) = rules.max {
        if len > maximum {
            push_issue(
                issues,
                "too_big",
                path,
                format!("String must contain at most {maximum} character(s)"),
            );
            dirty = true;
        }
    }
    if let Some((pattern, message)) = rules.regex {
        let valid = match pattern {
            "normalized_id" => is_normalized_id(&text),
            "midi_key" => {
                let bytes = text.as_bytes();
                !bytes.is_empty() && bytes.len() <= 3 && bytes.iter().all(u8::is_ascii_digit)
            }
            _ => true,
        };
        if !valid {
            push_issue(issues, "invalid_string", path, message.to_owned());
            dirty = true;
        }
    }
    if dirty {
        Parsed::dirty(text)
    } else {
        Parsed::valid(text)
    }
}

fn is_normalized_id(value: &str) -> bool {
    let bytes = value.as_bytes();
    if bytes.is_empty() || bytes.len() > 128 {
        return false;
    }
    let first_ok = bytes[0].is_ascii_alphanumeric();
    let rest_ok = bytes[1..]
        .iter()
        .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b':' | b'-'));
    first_ok && rest_ok
}

fn parse_enum<T: Copy>(
    value: &Value,
    path: &Path,
    issues: &mut Issues,
    options: &[(&str, T)],
    expected_join: &'static str,
    invalid_label: &'static str,
) -> Parsed<T> {
    let Value::String(text) = value else {
        push_issue(
            issues,
            "invalid_type",
            path,
            format!("Expected {expected_join}, received {}", parsed_type(value)),
        );
        return Parsed::aborted();
    };
    for (name, item) in options {
        if name == text {
            return Parsed::valid(*item);
        }
    }
    let shown = match invalid_label {
        "raw" => stringify_received_string(text),
        _ => stringify_received_string(text),
    };
    push_issue(
        issues,
        "invalid_enum_value",
        path,
        format!("Invalid enum value. Expected {expected_join}, received {shown}"),
    );
    Parsed::aborted()
}

fn parse_drum_pad(value: &Value, path: &Path, issues: &mut Issues) -> Parsed<DrumPad> {
    let options: Vec<(&str, DrumPad)> = DrumPad::ALL
        .iter()
        .map(|pad| (pad.as_str(), *pad))
        .collect();
    parse_enum(value, path, issues, &options, DRUM_PAD_OPTIONS, "raw")
}

fn parse_hand(value: &Value, path: &Path, issues: &mut Issues) -> Parsed<Hand> {
    let options = [("L", Hand::L), ("R", Hand::R), ("ANY", Hand::Any)];
    parse_enum(value, path, issues, &options, HAND_OPTIONS, "raw")
}

fn parse_difficulty(value: &Value, path: &Path, issues: &mut Issues) -> Parsed<Difficulty> {
    let options = [
        ("beginner", Difficulty::Beginner),
        ("intermediate", Difficulty::Intermediate),
        ("advanced", Difficulty::Advanced),
    ];
    parse_enum(value, path, issues, &options, DIFFICULTY_OPTIONS, "raw")
}

fn parse_audio_mode(value: &Value, path: &Path, issues: &mut Issues) -> Parsed<AudioMode> {
    let options = [
        ("synth", AudioMode::Synth),
        ("local", AudioMode::Local),
        ("url", AudioMode::Url),
    ];
    parse_enum(value, path, issues, &options, AUDIO_MODE_OPTIONS, "raw")
}

fn expect_object<'a>(
    value: &'a Value,
    path: &Path,
    issues: &mut Issues,
) -> Option<&'a Map<String, Value>> {
    match value {
        Value::Object(map) => Some(map),
        other => {
            invalid_type(issues, path, "object", other);
            None
        }
    }
}

fn field<'a>(map: &'a Map<String, Value>, key: &str) -> Option<&'a Value> {
    map.get(key)
}

fn required<'a>(
    map: &'a Map<String, Value>,
    key: &str,
    path: &Path,
    issues: &mut Issues,
) -> Result<&'a Value, ()> {
    match map.get(key) {
        Some(value) => Ok(value),
        None => {
            push_issue(
                issues,
                "invalid_type",
                &key_path(path, key),
                "Required".to_owned(),
            );
            Err(())
        }
    }
}

/// Reports unknown keys in JavaScript own-property enumeration order.
fn check_unknown_keys(
    map: &Map<String, Value>,
    shape: &[&str],
    path: &Path,
    issues: &mut Issues,
) -> bool {
    let mut unknown = Vec::new();
    for key in js_object_keys(map) {
        if !shape.contains(&key.as_str()) {
            unknown.push(key);
        }
    }
    if unknown.is_empty() {
        return false;
    }
    let listed = unknown
        .iter()
        .map(|key| format!("'{key}'"))
        .collect::<Vec<_>>()
        .join(", ");
    push_issue(
        issues,
        "unrecognized_keys",
        path,
        format!("Unrecognized key(s) in object: {listed}"),
    );
    true
}

/// JavaScript `Object.keys` ordering: array-index keys ascending, then strings in insert order.
fn js_object_keys(map: &Map<String, Value>) -> Vec<String> {
    let mut index_keys: Vec<(u32, String)> = Vec::new();
    let mut string_keys: Vec<String> = Vec::new();
    for key in map.keys() {
        if let Some(index) = canonical_array_index(key) {
            index_keys.push((index, key.clone()));
        } else {
            string_keys.push(key.clone());
        }
    }
    index_keys.sort_by_key(|(index, _)| *index);
    let mut out: Vec<String> = index_keys.into_iter().map(|(_, key)| key).collect();
    out.extend(string_keys);
    out
}

fn canonical_array_index(key: &str) -> Option<u32> {
    if key.is_empty() || key.len() > 10 {
        return None;
    }
    let bytes = key.as_bytes();
    if bytes.len() > 1 && bytes[0] == b'0' {
        return None;
    }
    if !bytes.iter().all(u8::is_ascii_digit) {
        return None;
    }
    let value: u64 = key.parse().ok()?;
    if value < u32::MAX as u64 {
        Some(value as u32)
    } else {
        None
    }
}

fn combine_status(statuses: &[Status]) -> Status {
    let mut result = Status::Valid;
    for status in statuses {
        match status {
            Status::Aborted => return Status::Aborted,
            Status::Dirty => result = Status::Dirty,
            Status::Valid => {}
        }
    }
    result
}

fn parse_chart_note(value: &Value, path: &Path, issues: &mut Issues) -> Parsed<ChartNote> {
    let Some(map) = expect_object(value, path, issues) else {
        return Parsed::aborted();
    };
    let mut statuses = Vec::new();

    let id = match required(map, "id", path, issues) {
        Ok(v) => parse_string(
            v,
            &key_path(path, "id"),
            issues,
            StringRules {
                min: Some(1),
                max: Some(128),
                regex: Some(("normalized_id", "Invalid note id")),
                ..Default::default()
            },
        ),
        Err(()) => Parsed::aborted(),
    };
    statuses.push(id.status);

    let time_sec = match required(map, "timeSec", path, issues) {
        Ok(v) => parse_number(
            v,
            &key_path(path, "timeSec"),
            issues,
            Some(0.0),
            Some(MAX_CHART_DURATION_SEC),
            false,
        ),
        Err(()) => Parsed::aborted(),
    };
    statuses.push(time_sec.status);

    let pad = match required(map, "pad", path, issues) {
        Ok(v) => parse_drum_pad(v, &key_path(path, "pad"), issues),
        Err(()) => Parsed::aborted(),
    };
    statuses.push(pad.status);

    let hand = match required(map, "hand", path, issues) {
        Ok(v) => parse_hand(v, &key_path(path, "hand"), issues),
        Err(()) => Parsed::aborted(),
    };
    statuses.push(hand.status);

    let velocity = match required(map, "velocity", path, issues) {
        Ok(v) => parse_number(
            v,
            &key_path(path, "velocity"),
            issues,
            Some(0.0),
            Some(1.0),
            false,
        ),
        Err(()) => Parsed::aborted(),
    };
    statuses.push(velocity.status);

    let accent = match field(map, "accent") {
        None => Parsed::valid(None),
        Some(v) => {
            let p = parse_boolean(v, &key_path(path, "accent"), issues);
            statuses.push(p.status);
            match p.value {
                Some(flag) => Parsed {
                    status: p.status,
                    value: Some(Some(flag)),
                },
                None => Parsed {
                    status: p.status,
                    value: Some(None),
                },
            }
        }
    };

    let unknown = check_unknown_keys(
        map,
        &["id", "timeSec", "pad", "hand", "velocity", "accent"],
        path,
        issues,
    );
    if unknown {
        statuses.push(Status::Dirty);
    }

    let status = combine_status(&statuses);
    if status == Status::Aborted {
        return Parsed::aborted();
    }
    let (Some(id), Some(time_sec), Some(pad), Some(hand), Some(velocity)) = (
        id.value,
        time_sec.value,
        pad.value,
        hand.value,
        velocity.value,
    ) else {
        return Parsed::aborted();
    };
    let note = ChartNote {
        id,
        time_sec,
        pad,
        hand,
        velocity,
        accent: accent.value.flatten(),
    };
    if status == Status::Dirty {
        Parsed::dirty(note)
    } else {
        Parsed::valid(note)
    }
}

fn parse_boolean(value: &Value, path: &Path, issues: &mut Issues) -> Parsed<bool> {
    match value {
        Value::Bool(flag) => Parsed::valid(*flag),
        other => invalid_type(issues, path, "boolean", other).cast(),
    }
}

fn parse_tempo_change(value: &Value, path: &Path, issues: &mut Issues) -> Parsed<TempoChange> {
    let Some(map) = expect_object(value, path, issues) else {
        return Parsed::aborted();
    };
    let mut statuses = Vec::new();
    let time_sec = match required(map, "timeSec", path, issues) {
        Ok(v) => parse_number(
            v,
            &key_path(path, "timeSec"),
            issues,
            Some(0.0),
            Some(MAX_CHART_DURATION_SEC),
            false,
        ),
        Err(()) => Parsed::aborted(),
    };
    statuses.push(time_sec.status);
    let bpm = match required(map, "bpm", path, issues) {
        Ok(v) => parse_number(
            v,
            &key_path(path, "bpm"),
            issues,
            Some(MIN_BPM),
            Some(MAX_BPM),
            false,
        ),
        Err(()) => Parsed::aborted(),
    };
    statuses.push(bpm.status);
    let unknown = check_unknown_keys(map, &["timeSec", "bpm"], path, issues);
    if unknown {
        statuses.push(Status::Dirty);
    }
    let status = combine_status(&statuses);
    if status == Status::Aborted {
        return Parsed::aborted();
    }
    match (time_sec.value, bpm.value) {
        (Some(time_sec), Some(bpm)) => {
            let change = TempoChange { time_sec, bpm };
            if status == Status::Dirty {
                Parsed::dirty(change)
            } else {
                Parsed::valid(change)
            }
        }
        _ => Parsed::aborted(),
    }
}

fn parse_chart_tempo(value: &Value, path: &Path, issues: &mut Issues) -> Parsed<ChartTempo> {
    let Some(map) = expect_object(value, path, issues) else {
        return Parsed::aborted();
    };
    let mut statuses = Vec::new();
    let bpm = match required(map, "bpm", path, issues) {
        Ok(v) => parse_number(
            v,
            &key_path(path, "bpm"),
            issues,
            Some(MIN_BPM),
            Some(MAX_BPM),
            false,
        ),
        Err(()) => Parsed::aborted(),
    };
    statuses.push(bpm.status);

    let time_signature = match required(map, "timeSignature", path, issues) {
        Ok(v) => parse_time_signature(v, &key_path(path, "timeSignature"), issues),
        Err(()) => Parsed::aborted(),
    };
    statuses.push(time_signature.status);

    let beats = match required(map, "beats", path, issues) {
        Ok(v) => parse_beats(v, &key_path(path, "beats"), issues),
        Err(()) => Parsed::aborted(),
    };
    statuses.push(beats.status);

    let origin = match field(map, "originSec") {
        None => Parsed::valid(None),
        Some(v) => {
            let p = parse_number(
                v,
                &key_path(path, "originSec"),
                issues,
                Some(0.0),
                Some(MAX_CHART_DURATION_SEC),
                false,
            );
            statuses.push(p.status);
            Parsed {
                status: p.status,
                value: Some(p.value),
            }
        }
    };

    let unknown = check_unknown_keys(
        map,
        &["bpm", "timeSignature", "beats", "originSec"],
        path,
        issues,
    );
    if unknown {
        statuses.push(Status::Dirty);
    }
    let status = combine_status(&statuses);
    if status == Status::Aborted {
        return Parsed::aborted();
    }
    let (Some(bpm), Some(time_signature), Some(beats)) =
        (bpm.value, time_signature.value, beats.value)
    else {
        return Parsed::aborted();
    };
    let tempo = ChartTempo {
        bpm,
        time_signature,
        beats,
        origin_sec: origin.value.flatten(),
    };
    if status == Status::Dirty {
        Parsed::dirty(tempo)
    } else {
        Parsed::valid(tempo)
    }
}

fn parse_time_signature(value: &Value, path: &Path, issues: &mut Issues) -> Parsed<[u8; 2]> {
    let Value::Array(items) = value else {
        return invalid_type(issues, path, "array", value).cast();
    };
    let mut dirty = false;
    if items.len() < 2 {
        push_issue(
            issues,
            "too_small",
            path,
            "Array must contain at least 2 element(s)".to_owned(),
        );
        dirty = true;
    }
    if items.len() > 2 {
        push_issue(
            issues,
            "too_big",
            path,
            "Array must contain at most 2 element(s)".to_owned(),
        );
        dirty = true;
    }
    let mut item_dirty = false;
    let mut item_aborted = false;
    let first = if let Some(item) = items.first() {
        let p = parse_number(
            item,
            &index_path(path, 0),
            issues,
            Some(1.0),
            Some(16.0),
            true,
        );
        match p.status {
            Status::Aborted => item_aborted = true,
            Status::Dirty => item_dirty = true,
            Status::Valid => {}
        }
        p.value
    } else {
        None
    };
    let second = if let Some(item) = items.get(1) {
        let p = parse_time_sig_denominator(item, &index_path(path, 1), issues);
        match p.status {
            Status::Aborted => item_aborted = true,
            Status::Dirty => item_dirty = true,
            Status::Valid => {}
        }
        p.value
    } else {
        None
    };
    if item_aborted {
        return Parsed::aborted();
    }
    let pair = [first.unwrap_or(4.0) as u8, second.unwrap_or(4)];
    if dirty || item_dirty {
        Parsed::dirty(pair)
    } else {
        Parsed::valid(pair)
    }
}

fn parse_time_sig_denominator(value: &Value, path: &Path, issues: &mut Issues) -> Parsed<u8> {
    let Value::Number(number) = value else {
        push_issue(issues, "invalid_union", path, "Invalid input".to_owned());
        return Parsed::aborted();
    };
    let parsed = number.as_f64();
    match parsed {
        Some(v) if v == 1.0 || v == 2.0 || v == 4.0 || v == 8.0 || v == 16.0 || v == 32.0 => {
            Parsed::valid(v as u8)
        }
        _ => {
            push_issue(issues, "invalid_union", path, "Invalid input".to_owned());
            Parsed::aborted()
        }
    }
}

fn parse_beats(value: &Value, path: &Path, issues: &mut Issues) -> Parsed<Vec<TempoChange>> {
    let Value::Array(items) = value else {
        return invalid_type(issues, path, "array", value).cast();
    };
    let mut dirty = false;
    if items.len() > MAX_TEMPO_CHANGES {
        push_issue(
            issues,
            "too_big",
            path,
            format!("Array must contain at most {MAX_TEMPO_CHANGES} element(s)"),
        );
        dirty = true;
    }
    let mut parsed = Vec::with_capacity(items.len());
    let mut any_aborted = false;
    for (index, item) in items.iter().enumerate() {
        let result = parse_tempo_change(item, &index_path(path, index), issues);
        if result.is_aborted() {
            any_aborted = true;
        } else if result.status == Status::Dirty {
            dirty = true;
        }
        if let Some(value) = result.value {
            parsed.push(value);
        }
    }
    if any_aborted {
        return Parsed::aborted();
    }
    if dirty {
        Parsed::dirty(parsed)
    } else {
        Parsed::valid(parsed)
    }
}

fn parse_audio(value: &Value, path: &Path, issues: &mut Issues) -> Parsed<ChartAudio> {
    let Some(map) = expect_object(value, path, issues) else {
        return Parsed::aborted();
    };
    let mut statuses = Vec::new();
    let mode = match required(map, "mode", path, issues) {
        Ok(v) => parse_audio_mode(v, &key_path(path, "mode"), issues),
        Err(()) => Parsed::aborted(),
    };
    statuses.push(mode.status);

    let url = match field(map, "url") {
        None => Parsed::valid(None),
        Some(v) => {
            let p = parse_string(
                v,
                &key_path(path, "url"),
                issues,
                StringRules {
                    url: true,
                    max: Some(2048),
                    ..Default::default()
                },
            );
            statuses.push(p.status);
            Parsed {
                status: p.status,
                value: Some(p.value),
            }
        }
    };

    let duration_sec = match required(map, "durationSec", path, issues) {
        Ok(v) => parse_number(
            v,
            &key_path(path, "durationSec"),
            issues,
            Some(0.5),
            Some(MAX_CHART_DURATION_SEC),
            false,
        ),
        Err(()) => Parsed::aborted(),
    };
    statuses.push(duration_sec.status);

    let offset_ms = match required(map, "offsetMs", path, issues) {
        Ok(v) => parse_number(
            v,
            &key_path(path, "offsetMs"),
            issues,
            Some(-5000.0),
            Some(5000.0),
            false,
        ),
        Err(()) => Parsed::aborted(),
    };
    statuses.push(offset_ms.status);

    let unknown = check_unknown_keys(
        map,
        &["mode", "url", "durationSec", "offsetMs"],
        path,
        issues,
    );
    if unknown {
        statuses.push(Status::Dirty);
    }
    let status = combine_status(&statuses);
    if status == Status::Aborted {
        return Parsed::aborted();
    }
    let (Some(mode), Some(duration_sec), Some(offset_ms)) =
        (mode.value, duration_sec.value, offset_ms.value)
    else {
        return Parsed::aborted();
    };
    let audio = ChartAudio {
        mode,
        url: url.value.flatten(),
        duration_sec,
        offset_ms,
    };
    if status == Status::Dirty {
        Parsed::dirty(audio)
    } else {
        Parsed::valid(audio)
    }
}

fn parse_kit_mapping(
    value: &Value,
    path: &Path,
    issues: &mut Issues,
) -> Parsed<BTreeMap<DrumPad, String>> {
    let Some(map) = expect_object(value, path, issues) else {
        return Parsed::aborted();
    };
    let mut statuses = Vec::new();
    let mut out = BTreeMap::new();
    let mut missing_abort = false;
    for pad in DrumPad::ALL {
        let pad_path = key_path(path, pad.as_str());
        let parsed = match map.get(pad.as_str()) {
            Some(v) => parse_string(
                v,
                &pad_path,
                issues,
                StringRules {
                    min: Some(1),
                    max: Some(64),
                    ..Default::default()
                },
            ),
            None => {
                push_issue(issues, "invalid_type", &pad_path, "Required".to_owned());
                Parsed::aborted()
            }
        };
        statuses.push(parsed.status);
        if parsed.is_aborted() {
            missing_abort = true;
        } else if let Some(text) = parsed.value {
            out.insert(pad, text);
        }
    }
    let unknown = check_unknown_keys(
        map,
        &[
            "kick",
            "snare",
            "hihat_closed",
            "hihat_open",
            "tom_high",
            "tom_mid",
            "tom_floor",
            "crash_left",
            "crash_right",
            "ride",
        ],
        path,
        issues,
    );
    if unknown {
        statuses.push(Status::Dirty);
    }
    if missing_abort {
        return Parsed::aborted();
    }
    if combine_status(&statuses) == Status::Dirty {
        Parsed::dirty(out)
    } else {
        Parsed::valid(out)
    }
}

fn parse_midi_mapping(
    value: &Value,
    path: &Path,
    issues: &mut Issues,
) -> Parsed<BTreeMap<u8, DrumPad>> {
    let Some(map) = expect_object(value, path, issues) else {
        return Parsed::aborted();
    };
    let mut key_statuses = Vec::new();
    let mut any_aborted = false;
    let mut pairs: Vec<(String, DrumPad)> = Vec::new();
    for key in js_object_keys(map) {
        let entry_path = key_path(path, &key);
        let key_string = Value::String(key.clone());
        let parsed_key = parse_midi_key(&key_string, &entry_path, issues);
        let parsed_pad = parse_drum_pad(map.get(&key).unwrap_or(&Value::Null), &entry_path, issues);
        key_statuses.push(parsed_key.status);
        key_statuses.push(parsed_pad.status);
        if parsed_key.is_aborted() || parsed_pad.is_aborted() {
            any_aborted = true;
        } else if let Some(pad) = parsed_pad.value {
            pairs.push((key.clone(), pad));
        }
    }
    if any_aborted || key_statuses.iter().any(|status| *status != Status::Valid) {
        // ZodEffects with a transform returns INVALID whenever the inner record is only
        // dirty (for example an invalid key refinement), which aborts the parent chart.
        return Parsed::aborted();
    }
    // Transform: mapping[Number(key)] = pad.
    let mut out = BTreeMap::new();
    for (key, pad) in pairs {
        if let Ok(note) = key.parse::<u8>() {
            out.insert(note, pad);
        }
    }
    Parsed::valid(out)
}

/// ECMAScript `Number(string)` for the subset that matters to MIDI key refinements.
pub(crate) fn js_string_to_number(text: &str) -> f64 {
    let trimmed = js_trim(text);
    if trimmed.is_empty() {
        return 0.0;
    }
    match trimmed {
        "Infinity" | "+Infinity" => return f64::INFINITY,
        "-Infinity" => return f64::NEG_INFINITY,
        _ => {}
    }
    let lower = trimmed.to_ascii_lowercase();
    let radix = if let Some(rest) = lower.strip_prefix("0x") {
        Some((rest, 16))
    } else if let Some(rest) = lower.strip_prefix("0o") {
        Some((rest, 8))
    } else {
        lower.strip_prefix("0b").map(|rest| (rest, 2))
    };
    if let Some((digits, radix)) = radix {
        if digits.is_empty() || digits.starts_with('+') || digits.starts_with('-') {
            return f64::NAN;
        }
        return match u128::from_str_radix(digits, radix) {
            Ok(value) => value as f64,
            Err(_) => f64::NAN,
        };
    }
    trimmed.parse::<f64>().unwrap_or(f64::NAN)
}

fn parse_midi_key(value: &Value, path: &Path, issues: &mut Issues) -> Parsed<String> {
    let parsed = parse_string(
        value,
        path,
        issues,
        StringRules {
            regex: Some(("midi_key", "MIDI note key must be an integer string")),
            ..Default::default()
        },
    );
    let Some(text) = parsed.value.clone() else {
        return Parsed::aborted();
    };
    // refine: Number(key) integer, 0..=127
    let numeric = js_string_to_number(&text);
    let has_integer = numeric.fract() == 0.0;
    if !(has_integer && (0.0..=127.0).contains(&numeric)) {
        push_issue(
            issues,
            "custom",
            path,
            "MIDI note must be between 0 and 127".to_owned(),
        );
        Parsed::dirty(text)
    } else if parsed.status == Status::Dirty {
        Parsed::dirty(text)
    } else {
        Parsed::valid(text)
    }
}

fn parse_notes(value: &Value, path: &Path, issues: &mut Issues) -> Parsed<Vec<ChartNote>> {
    let Value::Array(items) = value else {
        return invalid_type(issues, path, "array", value).cast();
    };
    let mut dirty = false;
    if items.len() > MAX_NOTES {
        push_issue(
            issues,
            "too_big",
            path,
            format!("Array must contain at most {MAX_NOTES} element(s)"),
        );
        dirty = true;
    }
    let mut notes = Vec::with_capacity(items.len());
    let mut any_aborted = false;
    for (index, item) in items.iter().enumerate() {
        let parsed = parse_chart_note(item, &index_path(path, index), issues);
        if parsed.status == Status::Aborted {
            any_aborted = true;
        } else if parsed.status == Status::Dirty {
            dirty = true;
        }
        if let Some(note) = parsed.value {
            notes.push(note);
        }
    }
    if any_aborted {
        return Parsed::aborted();
    }
    if dirty {
        Parsed::dirty(notes)
    } else {
        Parsed::valid(notes)
    }
}

/// Inner Chart object schema without the superRefine effect.
fn parse_chart_object(value: &Value, path: &Path, issues: &mut Issues) -> Parsed<Chart> {
    let Some(map) = expect_object(value, path, issues) else {
        return Parsed::aborted();
    };
    let mut statuses = Vec::new();

    let schema_version = match required(map, "schemaVersion", path, issues) {
        Ok(v) => match v {
            Value::Number(number) if number.as_f64() == Some(1.0) => Parsed::valid(SCHEMA_VERSION),
            _ => {
                push_issue(
                    issues,
                    "invalid_literal",
                    &key_path(path, "schemaVersion"),
                    "Invalid literal value, expected 1".to_owned(),
                );
                Parsed::aborted()
            }
        },
        Err(()) => Parsed::aborted(),
    };
    statuses.push(schema_version.status);

    let id = match required(map, "id", path, issues) {
        Ok(v) => parse_string(
            v,
            &key_path(path, "id"),
            issues,
            StringRules {
                min: Some(1),
                max: Some(128),
                regex: Some(("normalized_id", "Invalid chart id")),
                ..Default::default()
            },
        ),
        Err(()) => Parsed::aborted(),
    };
    statuses.push(id.status);

    let title = match required(map, "title", path, issues) {
        Ok(v) => parse_string(
            v,
            &key_path(path, "title"),
            issues,
            StringRules {
                trim: true,
                min: Some(1),
                max: Some(160),
                ..Default::default()
            },
        ),
        Err(()) => Parsed::aborted(),
    };
    statuses.push(title.status);

    let artist = match required(map, "artist", path, issues) {
        Ok(v) => parse_string(
            v,
            &key_path(path, "artist"),
            issues,
            StringRules {
                trim: true,
                min: Some(1),
                max: Some(160),
                ..Default::default()
            },
        ),
        Err(()) => Parsed::aborted(),
    };
    statuses.push(artist.status);

    let license = match required(map, "license", path, issues) {
        Ok(v) => parse_string(
            v,
            &key_path(path, "license"),
            issues,
            StringRules {
                trim: true,
                min: Some(1),
                max: Some(120),
                ..Default::default()
            },
        ),
        Err(()) => Parsed::aborted(),
    };
    statuses.push(license.status);

    let difficulty = match required(map, "difficulty", path, issues) {
        Ok(v) => parse_difficulty(v, &key_path(path, "difficulty"), issues),
        Err(()) => Parsed::aborted(),
    };
    statuses.push(difficulty.status);

    let audio = match required(map, "audio", path, issues) {
        Ok(v) => parse_audio(v, &key_path(path, "audio"), issues),
        Err(()) => Parsed::aborted(),
    };
    statuses.push(audio.status);

    let tempo = match required(map, "tempo", path, issues) {
        Ok(v) => parse_chart_tempo(v, &key_path(path, "tempo"), issues),
        Err(()) => Parsed::aborted(),
    };
    statuses.push(tempo.status);

    let kit_mapping = match required(map, "kitMapping", path, issues) {
        Ok(v) => parse_kit_mapping(v, &key_path(path, "kitMapping"), issues),
        Err(()) => Parsed::aborted(),
    };
    statuses.push(kit_mapping.status);

    let midi_mapping = match required(map, "midiMapping", path, issues) {
        Ok(v) => parse_midi_mapping(v, &key_path(path, "midiMapping"), issues),
        Err(()) => Parsed::aborted(),
    };
    statuses.push(midi_mapping.status);

    let notes = match required(map, "notes", path, issues) {
        Ok(v) => parse_notes(v, &key_path(path, "notes"), issues),
        Err(()) => Parsed::aborted(),
    };
    statuses.push(notes.status);

    let unknown = check_unknown_keys(
        map,
        &[
            "schemaVersion",
            "id",
            "title",
            "artist",
            "license",
            "difficulty",
            "audio",
            "tempo",
            "kitMapping",
            "midiMapping",
            "notes",
        ],
        path,
        issues,
    );
    if unknown {
        statuses.push(Status::Dirty);
    }

    let status = combine_status(&statuses);
    if status == Status::Aborted {
        return Parsed::aborted();
    }
    let (
        Some(schema_version),
        Some(id),
        Some(title),
        Some(artist),
        Some(license),
        Some(difficulty),
        Some(audio),
        Some(tempo),
        Some(kit_mapping),
        Some(midi_mapping),
        Some(notes),
    ) = (
        schema_version.value,
        id.value,
        title.value,
        artist.value,
        license.value,
        difficulty.value,
        audio.value,
        tempo.value,
        kit_mapping.value,
        midi_mapping.value,
        notes.value,
    )
    else {
        return Parsed::aborted();
    };
    let chart = Chart {
        schema_version,
        id,
        title,
        artist,
        license,
        difficulty,
        audio,
        tempo,
        kit_mapping,
        midi_mapping,
        notes,
    };
    if status == Status::Dirty {
        Parsed::dirty(chart)
    } else {
        Parsed::valid(chart)
    }
}

/// Cross-field `superRefine` pass, only invoked when the inner object did not abort.
fn refine_chart(chart: &Chart, issues: &mut Issues) {
    let root: Path = Vec::new();
    if chart.audio.mode == AudioMode::Url && chart.audio.url.as_deref().is_none_or(str::is_empty) {
        push_issue(
            issues,
            "custom",
            &vec![
                PathPart::Key("audio".to_owned()),
                PathPart::Key("url".to_owned()),
            ],
            "audio.url is required when audio.mode is 'url'".to_owned(),
        );
    }

    let mut seen: HashSet<&str> = HashSet::new();
    for (index, note) in chart.notes.iter().enumerate() {
        let note_path = index_path(&key_path(&root, "notes"), index);
        if seen.contains(note.id.as_str()) {
            push_issue(
                issues,
                "custom",
                &key_path(&note_path, "id"),
                format!("Duplicate note id '{}'", note.id),
            );
        }
        seen.insert(note.id.as_str());
        if note.time_sec > chart.audio.duration_sec + 0.000_001 {
            push_issue(
                issues,
                "custom",
                &key_path(&note_path, "timeSec"),
                format!("Note '{}' starts after the chart duration", note.id),
            );
        }
    }

    let mut previous_beat_ms: f64 = -1.0;
    for (index, beat) in chart.tempo.beats.iter().enumerate() {
        let beat_path = index_path(&key_path(&key_path(&root, "tempo"), "beats"), index);
        let beat_ms = js_round(beat.time_sec * 1_000_000.0);
        if beat_ms < previous_beat_ms {
            push_issue(
                issues,
                "custom",
                &key_path(&beat_path, "timeSec"),
                "Tempo changes must be sorted by timeSec".to_owned(),
            );
        }
        previous_beat_ms = beat_ms;
        if beat.time_sec > chart.audio.duration_sec + 0.000_001 {
            push_issue(
                issues,
                "custom",
                &key_path(&beat_path, "timeSec"),
                "Tempo change occurs after the chart duration".to_owned(),
            );
        }
    }

    let mut indexed: Vec<(usize, &ChartNote)> = chart.notes.iter().enumerate().collect();
    indexed.sort_by(|a, b| {
        a.1.time_sec
            .partial_cmp(&b.1.time_sec)
            .unwrap_or(std::cmp::Ordering::Equal)
    });
    let mut last_by_pad: HashMap<DrumPad, (f64, String)> = HashMap::new();
    for (index, note) in indexed {
        if let Some((previous_time, previous_id)) = last_by_pad.get(&note.pad) {
            let gap = note.time_sec - previous_time;
            if gap < MIN_SAME_PAD_GAP_SEC - 1e-9 {
                let gap_ms = js_to_fixed(gap * 1000.0, 1);
                let minimum_ms = js_to_fixed(MIN_SAME_PAD_GAP_SEC * 1000.0, 0);
                let note_path = index_path(&key_path(&root, "notes"), index);
                push_issue(
                    issues,
                    "custom",
                    &key_path(&note_path, "timeSec"),
                    format!(
                        "Pad '{}' notes '{}' and '{}' overlap ({gap_ms} ms apart; minimum is {minimum_ms} ms)",
                        note.pad.as_str(),
                        note.id,
                        previous_id
                    ),
                );
            }
        }
        last_by_pad.insert(note.pad, (note.time_sec, note.id.clone()));
    }
}

/// Parses with the Chart schema, returning Zod-style issues on failure.
pub fn parse_chart_issues(value: &Value) -> Result<Chart, Vec<ZodIssue>> {
    let mut issues = Vec::new();
    let root: Path = Vec::new();
    let inner = parse_chart_object(value, &root, &mut issues);
    let result = if inner.is_aborted() {
        inner
    } else {
        if let Some(chart) = &inner.value {
            refine_chart(chart, &mut issues);
        }
        if issues.is_empty() {
            inner
        } else {
            Parsed {
                status: Status::Dirty,
                value: inner.value,
            }
        }
    };
    if issues.is_empty() {
        match result.value {
            Some(chart) => Ok(chart),
            None => Err(issues),
        }
    } else {
        Err(issues)
    }
}

/// `parseChart` equivalent: returns the parsed chart or the formatted Zod-style issues.
pub fn parse_chart(value: &Value) -> Result<Chart, Vec<ZodIssue>> {
    parse_chart_issues(value)
}

/// Formats issues as `ChartIssue[]`, matching `formatChartIssues`.
pub fn format_chart_issues(issues: &[ZodIssue]) -> Vec<ValidationIssue> {
    issues
        .iter()
        .map(|issue| ValidationIssue {
            path: issue.formatted_path(),
            message: issue.message.clone(),
            code: issue.code.clone(),
        })
        .collect()
}

/// Isolated validation of `midiMapping` objects; exposed for workflow tooling.
pub fn validate_midi_mapping(value: &Value) -> Result<BTreeMap<u8, DrumPad>, Vec<ZodIssue>> {
    let mut issues = Vec::new();
    let path = vec![PathPart::Key("midiMapping".to_owned())];
    let parsed = parse_midi_mapping(value, &path, &mut issues);
    if issues.is_empty() && !parsed.is_aborted() {
        Ok(parsed.value.unwrap_or_default())
    } else {
        Err(issues)
    }
}

/// Validates a `midiMapping` object located under `path_prefix`, returning Zod-style
/// issues with fully-qualified paths.
pub fn validate_midi_mapping_at(
    value: &Value,
    path_prefix: &[PathPart],
) -> Result<BTreeMap<u8, DrumPad>, Vec<ZodIssue>> {
    let mut issues = Vec::new();
    let mut path = path_prefix.to_vec();
    path.push(PathPart::Key("midiMapping".to_owned()));
    let parsed = parse_midi_mapping(value, &path, &mut issues);
    if issues.is_empty() && !parsed.is_aborted() {
        Ok(parsed.value.unwrap_or_default())
    } else {
        Err(issues)
    }
}

/// Checks whether the default kit mapping is accepted by the schema.
pub fn default_kit_mapping_is_complete() -> bool {
    default_kit_mapping().len() == DrumPad::ALL.len()
}
