//! Versioned local persistence, ported from `apps/web/src/engine/Storage.ts`.
//!
//! Every read validates through Zod-equivalent schemas; malformed, unknown or future
//! payloads fall back to defaults instead of failing. Legacy v0 payloads migrate and
//! clamp into the v1 shape, and saved model auto-charts without a beat origin are
//! aligned once on load.

use crate::auto_chart_post::{has_model_auto_chart, with_grid_origin_from_notes, KeyValueStorage};
use crate::jsnum::{js_number_to_string, js_round};
use crate::schema::{default_keybinds, default_midi_mapping, Chart, DrumPad};
use crate::validate::{
    format_chart_issues, js_string_to_number, parse_chart_issues, validate_midi_mapping_at,
    PathPart, ZodIssue,
};
use crate::validators::{js_json_compact, js_json_pretty};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Number, Value};
use std::collections::{BTreeMap, HashMap};

pub const STORAGE_VERSION: u32 = 1;
pub const STORAGE_KEY: &str = "velokit.state.v1";
pub const LEGACY_STATE_KEY: &str = "velokit:v0:state";
pub const LEGACY_SETTINGS_KEY: &str = "velokit:v0:settings";
pub const LEGACY_CHARTS_KEY: &str = "velokit:v0:charts";

pub const MAX_HISTORY: usize = 100;
pub const MAX_CUSTOM_CHARTS: usize = 100;
pub const MAX_CALIBRATION_SAMPLES: usize = 100;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CalibrationSample {
    pub delta_ms: f64,
    pub captured_at: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CalibrationState {
    pub audio_offset_ms: f64,
    pub input_offset_ms: f64,
    pub samples: Vec<CalibrationSample>,
    pub updated_at: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct VeloKitSettings {
    pub audio_offset_ms: f64,
    pub input_offset_ms: f64,
    pub keybinds: BTreeMap<DrumPad, Vec<String>>,
    #[serde(with = "crate::schema::midi_map")]
    pub midi_mapping: BTreeMap<u8, DrumPad>,
    pub midi_velocity_scale: f64,
    pub metronome: bool,
    pub guide: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PracticeCounts {
    pub perfect: f64,
    pub great: f64,
    pub good: f64,
    pub miss: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PracticeSessionRecord {
    pub id: String,
    pub chart_id: String,
    pub chart_title: String,
    pub started_at: String,
    pub ended_at: String,
    pub speed: f64,
    pub score: f64,
    pub accuracy_pct: f64,
    pub max_combo: f64,
    pub counts: PracticeCounts,
    pub average_delta_ms: Option<f64>,
    pub rushing_ms: Option<f64>,
    pub dragging_ms: Option<f64>,
    pub stray_presses: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct StorageStateV1 {
    pub version: u32,
    pub settings: VeloKitSettings,
    pub calibration: CalibrationState,
    pub custom_charts: Vec<Chart>,
    pub history: Vec<PracticeSessionRecord>,
    pub active_chart_id: Option<String>,
}

/// Argument for `saveCalibration`, matching the TypeScript input shape.
#[derive(Debug, Clone, PartialEq)]
pub struct CalibrationInput {
    pub audio_offset_ms: f64,
    pub input_offset_ms: f64,
    pub samples: Option<Vec<CalibrationSample>>,
}

impl CalibrationInput {
    pub fn new(audio_offset_ms: f64, input_offset_ms: f64) -> Self {
        Self {
            audio_offset_ms,
            input_offset_ms,
            samples: None,
        }
    }

    pub fn with_samples(mut self, samples: Vec<CalibrationSample>) -> Self {
        self.samples = Some(samples);
        self
    }
}

/// Error surface for storage operations: backing-store failures, thrown parse errors
/// (with structured Zod-style issues) and plain `Error` messages.
#[derive(Debug, Clone, PartialEq)]
pub struct StorageError {
    pub name: &'static str,
    pub message: String,
    pub issues: Option<Vec<ZodIssue>>,
}

impl StorageError {
    fn message(message: impl Into<String>) -> Self {
        Self {
            name: "Error",
            message: message.into(),
            issues: None,
        }
    }

    fn range(message: impl Into<String>) -> Self {
        Self {
            name: "RangeError",
            message: message.into(),
            issues: None,
        }
    }

    fn zod(issues: Vec<ZodIssue>) -> Self {
        let message = zod_error_message(&issues);
        Self {
            name: "ZodError",
            message,
            issues: Some(issues),
        }
    }
}

impl std::fmt::Display for StorageError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str(&self.message)
    }
}

impl std::error::Error for StorageError {}

fn zod_error_message(issues: &[ZodIssue]) -> String {
    let value = serde_json::to_value(issues).unwrap_or(Value::Null);
    js_json_pretty(&value)
}

/// Web Storage-like backing store used by `VeloKitStorage`.
pub trait StorageLike: KeyValueStorage {
    fn remove_item(&mut self, key: &str) -> Result<(), String>;
}

#[derive(Debug, Clone, Default)]
pub struct MemoryStorage {
    values: HashMap<String, String>,
}

impl MemoryStorage {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn entry(&self, key: &str) -> Option<&str> {
        self.values.get(key).map(String::as_str)
    }

    pub fn entries(&self) -> BTreeMap<String, String> {
        self.values
            .iter()
            .map(|(k, v)| (k.clone(), v.clone()))
            .collect()
    }
}

impl KeyValueStorage for MemoryStorage {
    fn set_item(&mut self, key: &str, value: &str) -> Result<(), String> {
        self.values.insert(key.to_owned(), value.to_owned());
        Ok(())
    }

    fn get_item(&self, key: &str) -> Result<Option<String>, String> {
        Ok(self.values.get(key).cloned())
    }
}

impl StorageLike for MemoryStorage {
    fn remove_item(&mut self, key: &str) -> Result<(), String> {
        self.values.remove(key);
        Ok(())
    }
}

pub fn create_memory_storage() -> MemoryStorage {
    MemoryStorage::new()
}

pub fn create_default_settings() -> VeloKitSettings {
    VeloKitSettings {
        audio_offset_ms: 0.0,
        input_offset_ms: 0.0,
        keybinds: default_keybinds(),
        midi_mapping: default_midi_mapping(),
        midi_velocity_scale: 1.0,
        metronome: true,
        guide: true,
    }
}

pub fn create_default_calibration() -> CalibrationState {
    CalibrationState {
        audio_offset_ms: 0.0,
        input_offset_ms: 0.0,
        samples: Vec::new(),
        updated_at: None,
    }
}

pub fn create_default_state() -> StorageStateV1 {
    StorageStateV1 {
        version: STORAGE_VERSION,
        settings: create_default_settings(),
        calibration: create_default_calibration(),
        custom_charts: Vec::new(),
        history: Vec::new(),
        active_chart_id: None,
    }
}

// ---------------------------------------------------------------------------
// Zod-compatible schema parsers for the storage shapes
// ---------------------------------------------------------------------------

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

fn push_issue(issues: &mut Issues, code: &str, path: &Path, message: impl Into<String>) {
    issues.push(ZodIssue {
        code: code.to_owned(),
        path: path.clone(),
        message: message.into(),
    });
}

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

fn invalid_type<T>(issues: &mut Issues, path: &Path, expected: &str, value: &Value) -> Parsed<T> {
    push_issue(
        issues,
        "invalid_type",
        path,
        format!("Expected {expected}, received {}", parsed_type(value)),
    );
    Parsed::aborted()
}

fn json_number(value: f64) -> String {
    js_number_to_string(value)
}

fn js_length(value: &str) -> usize {
    value.encode_utf16().count()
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

fn parse_string(
    value: &Value,
    path: &Path,
    issues: &mut Issues,
    min: Option<usize>,
    max: Option<usize>,
) -> Parsed<String> {
    let Value::String(text) = value else {
        return invalid_type(issues, path, "string", value);
    };
    let len = js_length(text);
    let mut dirty = false;
    if let Some(minimum) = min {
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
    if let Some(maximum) = max {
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
    if dirty {
        Parsed::dirty(text.clone())
    } else {
        Parsed::valid(text.clone())
    }
}

#[derive(Clone, Copy)]
struct NumberRules {
    finite: bool,
    min: Option<f64>,
    max: Option<f64>,
    integer: bool,
}

fn parse_number(
    value: &Value,
    path: &Path,
    issues: &mut Issues,
    rules: NumberRules,
) -> Parsed<f64> {
    let Value::Number(number) = value else {
        return invalid_type(issues, path, "number", value);
    };
    let Some(parsed) = number.as_f64() else {
        return invalid_type(issues, path, "number", value);
    };
    if parsed.is_nan() {
        push_issue(
            issues,
            "invalid_type",
            path,
            "Expected number, received nan",
        );
        return Parsed::aborted();
    }
    let mut dirty = false;
    if rules.finite && !parsed.is_finite() {
        push_issue(issues, "not_finite", path, "Number must be finite");
        dirty = true;
    }
    if rules.integer && parsed.fract() != 0.0 {
        push_issue(
            issues,
            "invalid_type",
            path,
            "Expected integer, received float",
        );
        dirty = true;
    }
    if let Some(minimum) = rules.min {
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
    if let Some(maximum) = rules.max {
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

fn finite_number_rules(min: Option<f64>, max: Option<f64>) -> NumberRules {
    NumberRules {
        finite: true,
        min,
        max,
        integer: false,
    }
}

fn non_negative_int_rules() -> NumberRules {
    NumberRules {
        finite: false,
        min: Some(0.0),
        max: None,
        integer: true,
    }
}

fn parse_bool(value: &Value, path: &Path, issues: &mut Issues) -> Parsed<bool> {
    match value {
        Value::Bool(flag) => Parsed::valid(*flag),
        other => invalid_type(issues, path, "boolean", other),
    }
}

fn parse_nullable_string(
    value: &Value,
    path: &Path,
    issues: &mut Issues,
    min: Option<usize>,
    max: Option<usize>,
) -> Parsed<Option<String>> {
    if value.is_null() {
        return Parsed::valid(None);
    }
    let Parsed { status, value } = parse_string(value, path, issues, min, max);
    Parsed {
        status,
        value: value.map(Some),
    }
}

fn parse_nullable_finite_number(
    value: &Value,
    path: &Path,
    issues: &mut Issues,
) -> Parsed<Option<f64>> {
    if value.is_null() {
        return Parsed::valid(None);
    }
    let Parsed { status, value } =
        parse_number(value, path, issues, finite_number_rules(None, None));
    Parsed {
        status,
        value: value.map(Some),
    }
}

fn expect_object<'a>(
    value: &'a Value,
    path: &Path,
    issues: &mut Issues,
) -> Option<&'a Map<String, Value>> {
    match value {
        Value::Object(map) => Some(map),
        other => {
            invalid_type::<()>(issues, path, "object", other);
            None
        }
    }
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
            push_issue(issues, "invalid_type", &key_path(path, key), "Required");
            Err(())
        }
    }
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

fn parse_keybind_list(value: &Value, path: &Path, issues: &mut Issues) -> Parsed<Vec<String>> {
    let Value::Array(items) = value else {
        return invalid_type(issues, path, "array", value);
    };
    let mut dirty = false;
    if items.len() > 8 {
        push_issue(
            issues,
            "too_big",
            path,
            "Array must contain at most 8 element(s)",
        );
        dirty = true;
    }
    let mut out = Vec::with_capacity(items.len());
    let mut aborted = false;
    for (index, item) in items.iter().enumerate() {
        let parsed = parse_string(item, &index_path(path, index), issues, Some(1), Some(32));
        if parsed.is_aborted() {
            aborted = true;
        } else if parsed.status == Status::Dirty {
            dirty = true;
        }
        if let Some(text) = parsed.value {
            out.push(text);
        }
    }
    if aborted {
        return Parsed::aborted();
    }
    if dirty {
        Parsed::dirty(out)
    } else {
        Parsed::valid(out)
    }
}

fn parse_keybind_map(
    value: &Value,
    path: &Path,
    issues: &mut Issues,
) -> Parsed<BTreeMap<DrumPad, Vec<String>>> {
    let Some(map) = expect_object(value, path, issues) else {
        return Parsed::aborted();
    };
    let mut statuses = Vec::new();
    let mut out = BTreeMap::new();
    let mut aborted = false;
    for pad in DrumPad::ALL {
        let field_path = key_path(path, pad.as_str());
        let parsed = match map.get(pad.as_str()) {
            Some(field) => parse_keybind_list(field, &field_path, issues),
            None => {
                push_issue(issues, "invalid_type", &field_path, "Required");
                Parsed::aborted()
            }
        };
        statuses.push(parsed.status);
        if parsed.is_aborted() {
            aborted = true;
        } else if let Some(keys) = parsed.value {
            out.insert(pad, keys);
        }
    }
    if check_unknown_keys(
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
    ) {
        statuses.push(Status::Dirty);
    }
    if aborted {
        return Parsed::aborted();
    }
    match combine_status(&statuses) {
        Status::Dirty => Parsed::dirty(out),
        _ => Parsed::valid(out),
    }
}

fn parse_settings(value: &Value, path: &Path, issues: &mut Issues) -> Parsed<VeloKitSettings> {
    let Some(map) = expect_object(value, path, issues) else {
        return Parsed::aborted();
    };
    let mut statuses = Vec::new();

    let audio_offset = match required(map, "audioOffsetMs", path, issues) {
        Ok(v) => parse_number(
            v,
            &key_path(path, "audioOffsetMs"),
            issues,
            finite_number_rules(Some(-500.0), Some(500.0)),
        ),
        Err(()) => Parsed::aborted(),
    };
    statuses.push(audio_offset.status);

    let input_offset = match required(map, "inputOffsetMs", path, issues) {
        Ok(v) => parse_number(
            v,
            &key_path(path, "inputOffsetMs"),
            issues,
            finite_number_rules(Some(-500.0), Some(500.0)),
        ),
        Err(()) => Parsed::aborted(),
    };
    statuses.push(input_offset.status);

    let keybinds = match required(map, "keybinds", path, issues) {
        Ok(v) => parse_keybind_map(v, &key_path(path, "keybinds"), issues),
        Err(()) => Parsed::aborted(),
    };
    statuses.push(keybinds.status);

    let midi_mapping = match required(map, "midiMapping", path, issues) {
        Ok(v) => match validate_midi_mapping_at(v, path) {
            Ok(mapping) => Parsed::valid(mapping),
            Err(mut midi_issues) => {
                issues.append(&mut midi_issues);
                Parsed::aborted()
            }
        },
        Err(()) => Parsed::aborted(),
    };
    statuses.push(midi_mapping.status);

    let velocity_scale = match required(map, "midiVelocityScale", path, issues) {
        Ok(v) => parse_number(
            v,
            &key_path(path, "midiVelocityScale"),
            issues,
            finite_number_rules(Some(0.25), Some(2.0)),
        ),
        Err(()) => Parsed::aborted(),
    };
    statuses.push(velocity_scale.status);

    let metronome = match required(map, "metronome", path, issues) {
        Ok(v) => parse_bool(v, &key_path(path, "metronome"), issues),
        Err(()) => Parsed::aborted(),
    };
    statuses.push(metronome.status);

    let guide = match required(map, "guide", path, issues) {
        Ok(v) => parse_bool(v, &key_path(path, "guide"), issues),
        Err(()) => Parsed::aborted(),
    };
    statuses.push(guide.status);

    if check_unknown_keys(
        map,
        &[
            "audioOffsetMs",
            "inputOffsetMs",
            "keybinds",
            "midiMapping",
            "midiVelocityScale",
            "metronome",
            "guide",
        ],
        path,
        issues,
    ) {
        statuses.push(Status::Dirty);
    }

    let status = combine_status(&statuses);
    if status == Status::Aborted {
        return Parsed::aborted();
    }
    let (
        Some(audio_offset_ms),
        Some(input_offset_ms),
        Some(keybinds),
        Some(midi_mapping),
        Some(midi_velocity_scale),
        Some(metronome),
        Some(guide),
    ) = (
        audio_offset.value,
        input_offset.value,
        keybinds.value,
        midi_mapping.value,
        velocity_scale.value,
        metronome.value,
        guide.value,
    )
    else {
        return Parsed::aborted();
    };
    let settings = VeloKitSettings {
        audio_offset_ms,
        input_offset_ms,
        keybinds,
        midi_mapping,
        midi_velocity_scale,
        metronome,
        guide,
    };
    if status == Status::Dirty {
        Parsed::dirty(settings)
    } else {
        Parsed::valid(settings)
    }
}

fn parse_calibration_sample(
    value: &Value,
    path: &Path,
    issues: &mut Issues,
) -> Parsed<CalibrationSample> {
    let Some(map) = expect_object(value, path, issues) else {
        return Parsed::aborted();
    };
    let mut statuses = Vec::new();
    let delta = match required(map, "deltaMs", path, issues) {
        Ok(v) => parse_number(
            v,
            &key_path(path, "deltaMs"),
            issues,
            finite_number_rules(Some(-500.0), Some(500.0)),
        ),
        Err(()) => Parsed::aborted(),
    };
    statuses.push(delta.status);
    let captured = match required(map, "capturedAt", path, issues) {
        Ok(v) => parse_string(v, &key_path(path, "capturedAt"), issues, Some(1), Some(64)),
        Err(()) => Parsed::aborted(),
    };
    statuses.push(captured.status);
    if check_unknown_keys(map, &["deltaMs", "capturedAt"], path, issues) {
        statuses.push(Status::Dirty);
    }
    let status = combine_status(&statuses);
    if status == Status::Aborted {
        return Parsed::aborted();
    }
    let (Some(delta_ms), Some(captured_at)) = (delta.value, captured.value) else {
        return Parsed::aborted();
    };
    let sample = CalibrationSample {
        delta_ms,
        captured_at,
    };
    if status == Status::Dirty {
        Parsed::dirty(sample)
    } else {
        Parsed::valid(sample)
    }
}

fn parse_calibration_state(
    value: &Value,
    path: &Path,
    issues: &mut Issues,
) -> Parsed<CalibrationState> {
    let Some(map) = expect_object(value, path, issues) else {
        return Parsed::aborted();
    };
    let mut statuses = Vec::new();

    let audio_offset = match required(map, "audioOffsetMs", path, issues) {
        Ok(v) => parse_number(
            v,
            &key_path(path, "audioOffsetMs"),
            issues,
            finite_number_rules(Some(-500.0), Some(500.0)),
        ),
        Err(()) => Parsed::aborted(),
    };
    statuses.push(audio_offset.status);

    let input_offset = match required(map, "inputOffsetMs", path, issues) {
        Ok(v) => parse_number(
            v,
            &key_path(path, "inputOffsetMs"),
            issues,
            finite_number_rules(Some(-500.0), Some(500.0)),
        ),
        Err(()) => Parsed::aborted(),
    };
    statuses.push(input_offset.status);

    let samples = match required(map, "samples", path, issues) {
        Ok(Value::Array(items)) => {
            let samples_path = key_path(path, "samples");
            let mut dirty = false;
            if items.len() > MAX_CALIBRATION_SAMPLES {
                push_issue(
                    issues,
                    "too_big",
                    &samples_path,
                    format!("Array must contain at most {MAX_CALIBRATION_SAMPLES} element(s)"),
                );
                dirty = true;
            }
            let mut list = Vec::with_capacity(items.len());
            let mut aborted = false;
            for (index, item) in items.iter().enumerate() {
                let parsed =
                    parse_calibration_sample(item, &index_path(&samples_path, index), issues);
                if parsed.is_aborted() {
                    aborted = true;
                } else if parsed.status == Status::Dirty {
                    dirty = true;
                }
                if let Some(sample) = parsed.value {
                    list.push(sample);
                }
            }
            if aborted {
                Parsed::aborted()
            } else if dirty {
                Parsed::dirty(list)
            } else {
                Parsed::valid(list)
            }
        }
        Ok(other) => invalid_type(issues, &key_path(path, "samples"), "array", other),
        Err(()) => Parsed::aborted(),
    };
    statuses.push(samples.status);

    let updated_at = match required(map, "updatedAt", path, issues) {
        Ok(v) => parse_nullable_string(v, &key_path(path, "updatedAt"), issues, Some(1), Some(64)),
        Err(()) => Parsed::aborted(),
    };
    statuses.push(updated_at.status);

    if check_unknown_keys(
        map,
        &["audioOffsetMs", "inputOffsetMs", "samples", "updatedAt"],
        path,
        issues,
    ) {
        statuses.push(Status::Dirty);
    }

    let status = combine_status(&statuses);
    if status == Status::Aborted {
        return Parsed::aborted();
    }
    let (Some(audio_offset_ms), Some(input_offset_ms), Some(samples), Some(updated_at)) = (
        audio_offset.value,
        input_offset.value,
        samples.value,
        updated_at.value,
    ) else {
        return Parsed::aborted();
    };
    let state = CalibrationState {
        audio_offset_ms,
        input_offset_ms,
        samples,
        updated_at,
    };
    if status == Status::Dirty {
        Parsed::dirty(state)
    } else {
        Parsed::valid(state)
    }
}

fn parse_practice_counts(
    value: &Value,
    path: &Path,
    issues: &mut Issues,
) -> Parsed<PracticeCounts> {
    let Some(map) = expect_object(value, path, issues) else {
        return Parsed::aborted();
    };
    let mut statuses = Vec::new();
    let fields = ["perfect", "great", "good", "miss"];
    let mut values: [Option<f64>; 4] = [None; 4];
    for (index, name) in fields.iter().enumerate() {
        let parsed = match required(map, name, path, issues) {
            Ok(v) => parse_number(v, &key_path(path, name), issues, non_negative_int_rules()),
            Err(()) => Parsed::aborted(),
        };
        statuses.push(parsed.status);
        values[index] = parsed.value;
    }
    if check_unknown_keys(map, &fields, path, issues) {
        statuses.push(Status::Dirty);
    }
    let status = combine_status(&statuses);
    if status == Status::Aborted {
        return Parsed::aborted();
    }
    let (Some(perfect), Some(great), Some(good), Some(miss)) =
        (values[0], values[1], values[2], values[3])
    else {
        return Parsed::aborted();
    };
    let counts = PracticeCounts {
        perfect,
        great,
        good,
        miss,
    };
    if status == Status::Dirty {
        Parsed::dirty(counts)
    } else {
        Parsed::valid(counts)
    }
}

fn parse_practice_session(
    value: &Value,
    path: &Path,
    issues: &mut Issues,
) -> Parsed<PracticeSessionRecord> {
    let Some(map) = expect_object(value, path, issues) else {
        return Parsed::aborted();
    };
    let mut statuses = Vec::new();

    let id = match required(map, "id", path, issues) {
        Ok(v) => parse_string(v, &key_path(path, "id"), issues, Some(1), Some(128)),
        Err(()) => Parsed::aborted(),
    };
    statuses.push(id.status);
    let chart_id = match required(map, "chartId", path, issues) {
        Ok(v) => parse_string(v, &key_path(path, "chartId"), issues, Some(1), Some(128)),
        Err(()) => Parsed::aborted(),
    };
    statuses.push(chart_id.status);
    let chart_title = match required(map, "chartTitle", path, issues) {
        Ok(v) => parse_string(v, &key_path(path, "chartTitle"), issues, Some(1), Some(160)),
        Err(()) => Parsed::aborted(),
    };
    statuses.push(chart_title.status);
    let started_at = match required(map, "startedAt", path, issues) {
        Ok(v) => parse_string(v, &key_path(path, "startedAt"), issues, Some(1), Some(64)),
        Err(()) => Parsed::aborted(),
    };
    statuses.push(started_at.status);
    let ended_at = match required(map, "endedAt", path, issues) {
        Ok(v) => parse_string(v, &key_path(path, "endedAt"), issues, Some(1), Some(64)),
        Err(()) => Parsed::aborted(),
    };
    statuses.push(ended_at.status);
    let speed = match required(map, "speed", path, issues) {
        Ok(v) => parse_number(
            v,
            &key_path(path, "speed"),
            issues,
            finite_number_rules(Some(0.25), Some(2.0)),
        ),
        Err(()) => Parsed::aborted(),
    };
    statuses.push(speed.status);
    let score = match required(map, "score", path, issues) {
        Ok(v) => parse_number(
            v,
            &key_path(path, "score"),
            issues,
            non_negative_int_rules(),
        ),
        Err(()) => Parsed::aborted(),
    };
    statuses.push(score.status);
    let accuracy = match required(map, "accuracyPct", path, issues) {
        Ok(v) => parse_number(
            v,
            &key_path(path, "accuracyPct"),
            issues,
            finite_number_rules(Some(0.0), Some(100.0)),
        ),
        Err(()) => Parsed::aborted(),
    };
    statuses.push(accuracy.status);
    let max_combo = match required(map, "maxCombo", path, issues) {
        Ok(v) => parse_number(
            v,
            &key_path(path, "maxCombo"),
            issues,
            non_negative_int_rules(),
        ),
        Err(()) => Parsed::aborted(),
    };
    statuses.push(max_combo.status);
    let counts = match required(map, "counts", path, issues) {
        Ok(v) => parse_practice_counts(v, &key_path(path, "counts"), issues),
        Err(()) => Parsed::aborted(),
    };
    statuses.push(counts.status);
    let average_delta = match required(map, "averageDeltaMs", path, issues) {
        Ok(v) => parse_nullable_finite_number(v, &key_path(path, "averageDeltaMs"), issues),
        Err(()) => Parsed::aborted(),
    };
    statuses.push(average_delta.status);
    let rushing = match required(map, "rushingMs", path, issues) {
        Ok(v) => parse_nullable_finite_number(v, &key_path(path, "rushingMs"), issues),
        Err(()) => Parsed::aborted(),
    };
    statuses.push(rushing.status);
    let dragging = match required(map, "draggingMs", path, issues) {
        Ok(v) => parse_nullable_finite_number(v, &key_path(path, "draggingMs"), issues),
        Err(()) => Parsed::aborted(),
    };
    statuses.push(dragging.status);
    let stray = match required(map, "strayPresses", path, issues) {
        Ok(v) => parse_number(
            v,
            &key_path(path, "strayPresses"),
            issues,
            non_negative_int_rules(),
        ),
        Err(()) => Parsed::aborted(),
    };
    statuses.push(stray.status);

    if check_unknown_keys(
        map,
        &[
            "id",
            "chartId",
            "chartTitle",
            "startedAt",
            "endedAt",
            "speed",
            "score",
            "accuracyPct",
            "maxCombo",
            "counts",
            "averageDeltaMs",
            "rushingMs",
            "draggingMs",
            "strayPresses",
        ],
        path,
        issues,
    ) {
        statuses.push(Status::Dirty);
    }

    let status = combine_status(&statuses);
    if status == Status::Aborted {
        return Parsed::aborted();
    }
    let (
        Some(id),
        Some(chart_id),
        Some(chart_title),
        Some(started_at),
        Some(ended_at),
        Some(speed),
        Some(score),
        Some(accuracy_pct),
        Some(max_combo),
        Some(counts),
        Some(average_delta_ms),
        Some(rushing_ms),
        Some(dragging_ms),
        Some(stray_presses),
    ) = (
        id.value,
        chart_id.value,
        chart_title.value,
        started_at.value,
        ended_at.value,
        speed.value,
        score.value,
        accuracy.value,
        max_combo.value,
        counts.value,
        average_delta.value,
        rushing.value,
        dragging.value,
        stray.value,
    )
    else {
        return Parsed::aborted();
    };
    let record = PracticeSessionRecord {
        id,
        chart_id,
        chart_title,
        started_at,
        ended_at,
        speed,
        score,
        accuracy_pct,
        max_combo,
        counts,
        average_delta_ms,
        rushing_ms,
        dragging_ms,
        stray_presses,
    };
    if status == Status::Dirty {
        Parsed::dirty(record)
    } else {
        Parsed::valid(record)
    }
}

fn parse_storage_state(value: &Value, path: &Path, issues: &mut Issues) -> Parsed<StorageStateV1> {
    let Some(map) = expect_object(value, path, issues) else {
        return Parsed::aborted();
    };
    let mut statuses = Vec::new();

    let version = match required(map, "version", path, issues) {
        Ok(Value::Number(number)) if number.as_f64() == Some(1.0) => Parsed::valid(STORAGE_VERSION),
        Ok(_) => {
            push_issue(
                issues,
                "invalid_literal",
                &key_path(path, "version"),
                "Invalid literal value, expected 1",
            );
            Parsed::aborted()
        }
        Err(()) => Parsed::aborted(),
    };
    statuses.push(version.status);

    let settings = match required(map, "settings", path, issues) {
        Ok(v) => parse_settings(v, &key_path(path, "settings"), issues),
        Err(()) => Parsed::aborted(),
    };
    statuses.push(settings.status);

    let calibration = match required(map, "calibration", path, issues) {
        Ok(v) => parse_calibration_state(v, &key_path(path, "calibration"), issues),
        Err(()) => Parsed::aborted(),
    };
    statuses.push(calibration.status);

    let custom_charts = match required(map, "customCharts", path, issues) {
        Ok(Value::Array(items)) => {
            let charts_path = key_path(path, "customCharts");
            let mut dirty = false;
            if items.len() > MAX_CUSTOM_CHARTS {
                push_issue(
                    issues,
                    "too_big",
                    &charts_path,
                    format!("Array must contain at most {MAX_CUSTOM_CHARTS} element(s)"),
                );
                dirty = true;
            }
            let mut charts = Vec::with_capacity(items.len());
            let mut aborted = false;
            for (index, item) in items.iter().enumerate() {
                match parse_chart_issues(item) {
                    Ok(chart) => charts.push(chart),
                    Err(mut chart_issues) => {
                        for issue in &mut chart_issues {
                            let mut next = vec![
                                PathPart::Key("customCharts".to_owned()),
                                PathPart::Index(index),
                            ];
                            next.append(&mut issue.path);
                            issue.path = next;
                        }
                        issues.append(&mut chart_issues);
                        dirty = true;
                        let _ = &mut aborted;
                    }
                }
            }
            if aborted {
                Parsed::aborted()
            } else if dirty {
                Parsed::dirty(charts)
            } else {
                Parsed::valid(charts)
            }
        }
        Ok(other) => invalid_type(issues, &key_path(path, "customCharts"), "array", other),
        Err(()) => Parsed::aborted(),
    };
    statuses.push(custom_charts.status);

    let history = match required(map, "history", path, issues) {
        Ok(Value::Array(items)) => {
            let history_path = key_path(path, "history");
            let mut dirty = false;
            if items.len() > MAX_HISTORY {
                push_issue(
                    issues,
                    "too_big",
                    &history_path,
                    format!("Array must contain at most {MAX_HISTORY} element(s)"),
                );
                dirty = true;
            }
            let mut records = Vec::with_capacity(items.len());
            let mut aborted = false;
            for (index, item) in items.iter().enumerate() {
                let parsed =
                    parse_practice_session(item, &index_path(&history_path, index), issues);
                if parsed.is_aborted() {
                    aborted = true;
                } else if parsed.status == Status::Dirty {
                    dirty = true;
                }
                if let Some(record) = parsed.value {
                    records.push(record);
                }
            }
            if aborted {
                Parsed::aborted()
            } else if dirty {
                Parsed::dirty(records)
            } else {
                Parsed::valid(records)
            }
        }
        Ok(other) => invalid_type(issues, &key_path(path, "history"), "array", other),
        Err(()) => Parsed::aborted(),
    };
    statuses.push(history.status);

    let active_chart_id = match required(map, "activeChartId", path, issues) {
        Ok(v) => parse_nullable_string(
            v,
            &key_path(path, "activeChartId"),
            issues,
            Some(1),
            Some(128),
        ),
        Err(()) => Parsed::aborted(),
    };
    statuses.push(active_chart_id.status);

    if check_unknown_keys(
        map,
        &[
            "version",
            "settings",
            "calibration",
            "customCharts",
            "history",
            "activeChartId",
        ],
        path,
        issues,
    ) {
        statuses.push(Status::Dirty);
    }

    let status = combine_status(&statuses);
    if status == Status::Aborted {
        return Parsed::aborted();
    }
    let (
        Some(version),
        Some(settings),
        Some(calibration),
        Some(custom_charts),
        Some(history),
        Some(active_chart_id),
    ) = (
        version.value,
        settings.value,
        calibration.value,
        custom_charts.value,
        history.value,
        active_chart_id.value,
    )
    else {
        return Parsed::aborted();
    };
    let state = StorageStateV1 {
        version,
        settings,
        calibration,
        custom_charts,
        history,
        active_chart_id,
    };
    if status == Status::Dirty {
        Parsed::dirty(state)
    } else {
        Parsed::valid(state)
    }
}

fn finish<T>(parsed: Parsed<T>, issues: Issues) -> Result<T, Vec<ZodIssue>> {
    if issues.is_empty() && !parsed.is_aborted() {
        if let Some(value) = parsed.value {
            return Ok(value);
        }
    }
    Err(issues)
}

fn parse_settings_value(value: &Value) -> Result<VeloKitSettings, Vec<ZodIssue>> {
    let mut issues = Issues::new();
    let parsed = parse_settings(value, &Vec::new(), &mut issues);
    finish(parsed, issues)
}

fn parse_calibration_value(value: &Value) -> Result<CalibrationState, Vec<ZodIssue>> {
    let mut issues = Issues::new();
    let parsed = parse_calibration_state(value, &Vec::new(), &mut issues);
    finish(parsed, issues)
}

fn parse_practice_session_value(value: &Value) -> Result<PracticeSessionRecord, Vec<ZodIssue>> {
    let mut issues = Issues::new();
    let parsed = parse_practice_session(value, &Vec::new(), &mut issues);
    finish(parsed, issues)
}

fn parse_storage_state_value(value: &Value) -> Result<StorageStateV1, Vec<ZodIssue>> {
    let mut issues = Issues::new();
    let parsed = parse_storage_state(value, &Vec::new(), &mut issues);
    finish(parsed, issues)
}

fn parse_practice_session_safe(value: &Value) -> Option<PracticeSessionRecord> {
    parse_practice_session_value(value).ok()
}

// ---------------------------------------------------------------------------
// JavaScript value helpers
// ---------------------------------------------------------------------------

fn is_record(value: &Value) -> bool {
    value.is_object()
}

fn finite_or(value: Option<&Value>, fallback: f64) -> f64 {
    match value {
        Some(Value::Number(number)) => match number.as_f64() {
            Some(parsed) if parsed.is_finite() => parsed,
            _ => fallback,
        },
        _ => fallback,
    }
}

fn finite_or_f64(value: f64, fallback: f64) -> f64 {
    if value.is_finite() {
        value
    } else {
        fallback
    }
}

fn clamp(value: f64, minimum: f64, maximum: f64) -> f64 {
    value.max(minimum).min(maximum)
}

fn coalesce<'a>(
    map: &'a Map<String, Value>,
    primary: &str,
    secondary: Option<&str>,
) -> Option<&'a Value> {
    match map.get(primary) {
        Some(Value::Null) | None => secondary.and_then(|key| map.get(key)),
        Some(value) => Some(value),
    }
}

fn migrate_keybinds(value: Option<&Value>) -> BTreeMap<DrumPad, Vec<String>> {
    let mut defaults = default_keybinds();
    let Some(Value::Object(map)) = value else {
        return defaults;
    };
    for pad in DrumPad::ALL {
        let Some(candidate) = map.get(pad.as_str()) else {
            continue;
        };
        let Value::Array(items) = candidate else {
            continue;
        };
        if items.is_empty() {
            continue;
        }
        let all_valid = items.iter().all(|item| match item {
            Value::String(text) => {
                let len = js_length(text);
                (1..=32).contains(&len)
            }
            _ => false,
        });
        if all_valid {
            defaults.insert(
                pad,
                items
                    .iter()
                    .take(8)
                    .filter_map(|item| item.as_str().map(str::to_owned))
                    .collect(),
            );
        }
    }
    defaults
}

fn raw_to_midi_mapping(value: Option<&Value>) -> Option<Value> {
    let Some(Value::Object(map)) = value else {
        return None;
    };
    let mut output = Map::new();
    for key in js_object_keys(map) {
        let Some(Value::String(pad)) = map.get(&key) else {
            continue;
        };
        let bytes = key.as_bytes();
        if !bytes.is_empty() && bytes.len() <= 3 && bytes.iter().all(u8::is_ascii_digit) {
            output.insert(key, Value::String(pad.clone()));
        }
    }
    Some(Value::Object(output))
}

fn migrate_midi_mapping(value: Option<&Value>) -> Option<BTreeMap<u8, DrumPad>> {
    let mapping = raw_to_midi_mapping(value)?;
    validate_midi_mapping_at(&mapping, &[]).ok()
}

// ---------------------------------------------------------------------------
// Migration
// ---------------------------------------------------------------------------

/// Migrates the v0 prototype shape into the v1 state.
pub fn migrate_v0_state(raw: &Value) -> StorageStateV1 {
    let mut state = create_default_state();
    let Value::Object(raw_map) = raw else {
        return state;
    };
    let settings = match raw_map.get("settings") {
        Some(Value::Object(map)) => map,
        _ => raw_map,
    };
    let audio_offset_ms = clamp(
        finite_or(coalesce(settings, "audioMs", Some("audioOffsetMs")), 0.0),
        -500.0,
        500.0,
    );
    let input_offset_ms = clamp(
        finite_or(coalesce(settings, "inputMs", Some("inputOffsetMs")), 0.0),
        -500.0,
        500.0,
    );
    state.settings.audio_offset_ms = audio_offset_ms;
    state.settings.input_offset_ms = input_offset_ms;
    state.settings.keybinds = migrate_keybinds(settings.get("keybinds"));
    if let Some(mapping) = migrate_midi_mapping(coalesce(settings, "midiMap", Some("midiMapping")))
    {
        state.settings.midi_mapping = mapping;
    }
    state.settings.midi_velocity_scale = clamp(
        finite_or(coalesce(settings, "velocity", None), 1.0),
        0.25,
        2.0,
    );
    if let Some(Value::Bool(flag)) = settings.get("metronome") {
        state.settings.metronome = *flag;
    }
    if let Some(Value::Bool(flag)) = settings.get("guide") {
        state.settings.guide = *flag;
    }
    state.calibration.audio_offset_ms = audio_offset_ms;
    state.calibration.input_offset_ms = input_offset_ms;

    if let Some(Value::Array(charts)) = raw_map.get("charts") {
        for candidate in charts {
            if state.custom_charts.len() >= MAX_CUSTOM_CHARTS {
                break;
            }
            if let Ok(chart) = parse_chart_issues(candidate) {
                state.custom_charts.push(chart);
            }
        }
    }
    if let Some(Value::Array(history)) = raw_map.get("history") {
        for item in history.iter().take(MAX_HISTORY) {
            if let Some(record) = parse_practice_session_safe(item) {
                state.history.push(record);
            }
        }
    }
    state
}

/// Validates and migrates any persisted payload into the current schema.
pub fn migrate_stored_state(raw: &Value) -> StorageStateV1 {
    if !is_record(raw) {
        return create_default_state();
    }
    let Value::Object(map) = raw else {
        return create_default_state();
    };
    let version = map.get("version").and_then(Value::as_f64);
    if version == Some(0.0) {
        return migrate_v0_state(raw);
    }
    if version != Some(1.0) {
        return create_default_state();
    }
    parse_storage_state_value(raw).unwrap_or_else(|_| create_default_state())
}

fn parse_json(raw: Option<&str>) -> Value {
    let Some(text) = raw else {
        return Value::Null;
    };
    serde_json::from_str::<Value>(text).unwrap_or(Value::Null)
}

// ---------------------------------------------------------------------------
// Storage engine
// ---------------------------------------------------------------------------

fn backing_error(message: String) -> StorageError {
    StorageError::message(message)
}

fn js_truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(flag) => *flag,
        Value::Number(number) => number.as_f64().is_some_and(|n| n != 0.0 && !n.is_nan()),
        Value::String(text) => !text.is_empty(),
        Value::Array(_) | Value::Object(_) => true,
    }
}

fn keybinds_to_value(keybinds: &BTreeMap<DrumPad, Vec<String>>) -> Value {
    let mut map = Map::new();
    for pad in DrumPad::ALL {
        let keys = keybinds.get(&pad).cloned().unwrap_or_default();
        map.insert(
            pad.as_str().to_owned(),
            Value::Array(keys.into_iter().map(Value::String).collect()),
        );
    }
    Value::Object(map)
}

fn midi_mapping_to_value(mapping: &BTreeMap<u8, DrumPad>) -> Value {
    let mut map = Map::new();
    for (note, pad) in mapping {
        map.insert(note.to_string(), Value::String(pad.as_str().to_owned()));
    }
    Value::Object(map)
}

fn clone_keybinds_from_value(value: &Value) -> Result<Value, StorageError> {
    let mut next = Map::new();
    for pad in DrumPad::ALL {
        let raw = match value {
            Value::Object(map) => map.get(pad.as_str()),
            Value::Array(_) => None,
            _ => None,
        };
        let items: Vec<Value> = match raw {
            None | Some(Value::Null) => Vec::new(),
            Some(Value::Array(items)) => items.clone(),
            Some(Value::String(text)) => text
                .chars()
                .map(|ch| Value::String(ch.to_string()))
                .collect(),
            Some(_) => {
                return Err(StorageError::message(format!(
                    "keybinds.{} is not iterable",
                    pad.as_str()
                )))
            }
        };
        next.insert(pad.as_str().to_owned(), Value::Array(items));
    }
    Ok(Value::Object(next))
}

fn clone_midi_mapping_from_value(value: &Value) -> Result<Value, StorageError> {
    let entries: Vec<(String, Value)> = match value {
        Value::Object(map) => js_object_keys(map)
            .into_iter()
            .filter_map(|key| map.get(&key).map(|item| (key, item.clone())))
            .collect(),
        Value::Array(items) => items
            .iter()
            .enumerate()
            .map(|(index, item)| (index.to_string(), item.clone()))
            .collect(),
        Value::String(text) => text
            .chars()
            .enumerate()
            .map(|(index, ch)| (index.to_string(), Value::String(ch.to_string())))
            .collect(),
        _ => Vec::new(),
    };
    let mut next = Map::new();
    for (note, pad) in entries {
        let numeric = js_string_to_number(&note);
        let Some(pad_id) = pad.as_str().and_then(DrumPad::from_id) else {
            continue;
        };
        if numeric.is_finite() && numeric.fract() == 0.0 {
            next.insert(
                js_number_to_string(numeric),
                Value::String(pad_id.as_str().to_owned()),
            );
        }
    }
    Ok(Value::Object(next))
}

fn civil_from_days(days: i64) -> (i64, i64, i64) {
    let z = days + 719468;
    let era = if z >= 0 { z } else { z - 146096 } / 146097;
    let doe = z - era * 146097;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = if m <= 2 { y + 1 } else { y };
    (year, m, d)
}

/// ECMAScript `new Date(ms).toISOString()` with TimeClip range validation.
pub fn js_iso_string(milliseconds: f64) -> Result<String, StorageError> {
    if !milliseconds.is_finite() || milliseconds.abs() > 8.64e15 {
        return Err(StorageError::range("Invalid time value"));
    }
    let clipped = milliseconds.trunc();
    let day_ms = 86_400_000.0_f64;
    let days = (clipped / day_ms).floor() as i64;
    let time_in_day = clipped - days as f64 * day_ms;
    let total_ms = time_in_day.trunc() as i64;
    let hours = total_ms / 3_600_000;
    let minutes = (total_ms / 60_000) % 60;
    let seconds = (total_ms / 1000) % 60;
    let millis = total_ms % 1000;
    let (year, month, day) = civil_from_days(days);
    let year_text = if (0..=9999).contains(&year) {
        format!("{year:04}")
    } else if year > 9999 {
        format!("+{:06}", year)
    } else {
        format!("-{:06}", -year)
    };
    Ok(format!(
        "{year_text}-{month:02}-{day:02}T{hours:02}:{minutes:02}:{seconds:02}.{millis:03}Z"
    ))
}

fn now_ms() -> f64 {
    use std::time::{SystemTime, UNIX_EPOCH};
    match SystemTime::now().duration_since(UNIX_EPOCH) {
        Ok(duration) => duration.as_millis() as f64,
        Err(_) => 0.0,
    }
}

/// Versioned localStorage persistence with Zod-equivalent reads and JS JSON output.
pub struct VeloKitStorage<S: StorageLike> {
    backing: S,
    now: Box<dyn FnMut() -> f64>,
}

impl<S: StorageLike> VeloKitStorage<S> {
    pub fn new(backing: S) -> Self {
        Self {
            backing,
            now: Box::new(now_ms),
        }
    }

    pub fn with_clock(backing: S, now: impl FnMut() -> f64 + 'static) -> Self {
        Self {
            backing,
            now: Box::new(now),
        }
    }

    pub fn backing(&self) -> &S {
        &self.backing
    }

    pub fn backing_mut(&mut self) -> &mut S {
        &mut self.backing
    }

    fn get(&self, key: &str) -> Result<Option<String>, StorageError> {
        self.backing.get_item(key).map_err(backing_error)
    }

    fn now_iso(&mut self) -> Result<String, StorageError> {
        js_iso_string((self.now)())
    }

    fn persist(&mut self, state: &StorageStateV1) -> Result<(), StorageError> {
        let value = serde_json::to_value(state)
            .map_err(|error| StorageError::message(error.to_string()))?;
        let text = js_json_compact(&value);
        self.backing
            .set_item(STORAGE_KEY, &text)
            .map_err(backing_error)
    }

    fn clone_checked(&self, state: StorageStateV1) -> Result<StorageStateV1, StorageError> {
        let value = serde_json::to_value(&state)
            .map_err(|error| StorageError::message(error.to_string()))?;
        parse_storage_state_value(&value).map_err(StorageError::zod)
    }

    pub fn load(&mut self) -> Result<StorageStateV1, StorageError> {
        let current_raw = self.get(STORAGE_KEY)?;
        if let Some(raw) = current_raw {
            let parsed = parse_json(Some(&raw));
            let mut state = migrate_stored_state(&parsed);
            let mut aligned = false;
            for index in 0..state.custom_charts.len() {
                let chart = state.custom_charts[index].clone();
                if chart.tempo.origin_sec.is_some() {
                    continue;
                }
                if !has_model_auto_chart(&self.backing, &chart.id) {
                    continue;
                }
                let next = with_grid_origin_from_notes(&chart);
                if next != chart {
                    state.custom_charts[index] = next;
                    aligned = true;
                }
            }
            if aligned {
                let _ = self.persist(&state);
            }
            return Ok(state);
        }

        let legacy_state_raw = self.get(LEGACY_STATE_KEY)?;
        let legacy_settings_raw = self.get(LEGACY_SETTINGS_KEY)?;
        let legacy_charts_raw = self.get(LEGACY_CHARTS_KEY)?;
        if legacy_state_raw.is_some()
            || legacy_settings_raw.is_some()
            || legacy_charts_raw.is_some()
        {
            let legacy_state = parse_json(legacy_state_raw.as_deref());
            let legacy_settings = parse_json(legacy_settings_raw.as_deref());
            let legacy_charts = parse_json(legacy_charts_raw.as_deref());
            let mut merged = match legacy_state {
                Value::Object(map) => map,
                _ => Map::new(),
            };
            if is_record(&legacy_settings) {
                merged.insert("settings".to_owned(), legacy_settings.clone());
            }
            if legacy_charts.is_array() {
                merged.insert("charts".to_owned(), legacy_charts.clone());
            }
            let migrated = migrate_v0_state(&Value::Object(merged));
            self.persist(&migrated)?;
            for key in [LEGACY_STATE_KEY, LEGACY_SETTINGS_KEY, LEGACY_CHARTS_KEY] {
                self.backing.remove_item(key).map_err(backing_error)?;
            }
            return self.clone_checked(migrated);
        }

        Ok(create_default_state())
    }

    pub fn save(&mut self, state: &StorageStateV1) -> Result<(), StorageError> {
        let mut value = serde_json::to_value(state)
            .map_err(|error| StorageError::message(error.to_string()))?;
        if let Value::Object(map) = &mut value {
            map.insert(
                "version".to_owned(),
                Value::Number(Number::from(STORAGE_VERSION)),
            );
        }
        let validated = parse_storage_state_value(&value).map_err(StorageError::zod)?;
        self.persist(&validated)
    }

    pub fn get_settings(&mut self) -> Result<VeloKitSettings, StorageError> {
        Ok(self.load()?.settings)
    }

    pub fn update_settings(&mut self, patch: &Value) -> Result<VeloKitSettings, StorageError> {
        let Value::Object(patch_map) = patch else {
            return Err(StorageError::message("Invalid settings patch"));
        };
        let state = self.load()?;
        let current_settings = serde_json::to_value(&state.settings)
            .map_err(|e| StorageError::message(e.to_string()))?;
        let mut next = current_settings.as_object().cloned().unwrap_or_default();
        for (key, value) in patch_map {
            next.insert(key.clone(), value.clone());
        }
        match patch_map.get("keybinds") {
            Some(value) if js_truthy(value) => {
                let cloned = clone_keybinds_from_value(value)?;
                next.insert("keybinds".to_owned(), cloned);
            }
            _ => {
                next.insert(
                    "keybinds".to_owned(),
                    keybinds_to_value(&state.settings.keybinds),
                );
            }
        }
        match patch_map.get("midiMapping") {
            Some(value) if js_truthy(value) => {
                let cloned = clone_midi_mapping_from_value(value)?;
                next.insert("midiMapping".to_owned(), cloned);
            }
            _ => {
                next.insert(
                    "midiMapping".to_owned(),
                    midi_mapping_to_value(&state.settings.midi_mapping),
                );
            }
        }
        let validated = parse_settings_value(&Value::Object(next)).map_err(StorageError::zod)?;
        let offsets_touched =
            patch_map.contains_key("audioOffsetMs") || patch_map.contains_key("inputOffsetMs");
        let mut state = state;
        state.settings = validated;
        if offsets_touched {
            state.calibration.audio_offset_ms = state.settings.audio_offset_ms;
            state.calibration.input_offset_ms = state.settings.input_offset_ms;
        }
        self.save(&state)?;
        Ok(state.settings)
    }

    pub fn get_calibration(&mut self) -> Result<CalibrationState, StorageError> {
        Ok(self.load()?.calibration)
    }

    pub fn save_calibration(
        &mut self,
        input: &CalibrationInput,
    ) -> Result<CalibrationState, StorageError> {
        let state = self.load()?;
        let audio_offset_ms = clamp(finite_or_f64(input.audio_offset_ms, 0.0), -500.0, 500.0);
        let input_offset_ms = clamp(finite_or_f64(input.input_offset_ms, 0.0), -500.0, 500.0);
        let mut samples = input.samples.clone().unwrap_or_default();
        if samples.len() > MAX_CALIBRATION_SAMPLES {
            samples = samples.split_off(samples.len() - MAX_CALIBRATION_SAMPLES);
        }
        let updated_at = self.now_iso()?;
        let calibration = CalibrationState {
            audio_offset_ms,
            input_offset_ms,
            samples,
            updated_at: Some(updated_at),
        };
        let value = serde_json::to_value(&calibration)
            .map_err(|error| StorageError::message(error.to_string()))?;
        let validated = parse_calibration_value(&value).map_err(StorageError::zod)?;
        let mut state = state;
        state.calibration = validated.clone();
        state.settings.audio_offset_ms = validated.audio_offset_ms;
        state.settings.input_offset_ms = validated.input_offset_ms;
        self.save(&state)?;
        Ok(validated)
    }

    pub fn get_custom_charts(&mut self) -> Result<Vec<Chart>, StorageError> {
        Ok(self.load()?.custom_charts)
    }

    pub fn save_custom_chart(&mut self, chart: &Value) -> Result<Chart, StorageError> {
        let parsed = parse_chart_issues(chart).map_err(|issues| {
            let _ = format_chart_issues(&issues);
            StorageError::zod(issues)
        })?;
        let mut state = self.load()?;
        match state
            .custom_charts
            .iter()
            .position(|item| item.id == parsed.id)
        {
            Some(index) => {
                state.custom_charts[index] = parsed.clone();
            }
            None => {
                if state.custom_charts.len() >= MAX_CUSTOM_CHARTS {
                    return Err(StorageError::message(format!(
                        "Custom chart limit reached ({MAX_CUSTOM_CHARTS})"
                    )));
                }
                state.custom_charts.push(parsed.clone());
            }
        }
        state.active_chart_id = Some(parsed.id.clone());
        self.save(&state)?;
        Ok(parsed)
    }

    pub fn delete_custom_chart(&mut self, id: &str) -> Result<bool, StorageError> {
        let mut state = self.load()?;
        let before = state.custom_charts.len();
        state.custom_charts.retain(|chart| chart.id != id);
        if state.custom_charts.len() == before {
            return Ok(false);
        }
        if state.active_chart_id.as_deref() == Some(id) {
            state.active_chart_id = None;
        }
        self.save(&state)?;
        Ok(true)
    }

    pub fn set_active_chart_id(&mut self, id: Option<&str>) -> Result<(), StorageError> {
        let mut state = self.load()?;
        state.active_chart_id = id.map(str::to_owned);
        self.save(&state)
    }

    pub fn get_history(&mut self) -> Result<Vec<PracticeSessionRecord>, StorageError> {
        Ok(self.load()?.history)
    }

    pub fn add_practice_session(
        &mut self,
        record: &Value,
    ) -> Result<Vec<PracticeSessionRecord>, StorageError> {
        let parsed = parse_practice_session_value(record).map_err(StorageError::zod)?;
        let mut state = self.load()?;
        state.history.insert(0, parsed);
        state.history.truncate(MAX_HISTORY);
        self.save(&state)?;
        Ok(state.history)
    }

    pub fn export_state_json(&mut self) -> Result<String, StorageError> {
        let state = self.load()?;
        let value = serde_json::to_value(&state)
            .map_err(|error| StorageError::message(error.to_string()))?;
        Ok(format!("{}\n", js_json_pretty(&value)))
    }

    pub fn import_state_json(&mut self, json: &str) -> Result<StorageStateV1, StorageError> {
        let parsed = parse_json(Some(json));
        if parsed.is_null() {
            return Err(StorageError::message("Backup is not valid JSON"));
        }
        let migrated = migrate_stored_state(&parsed);
        self.save(&migrated)?;
        self.clone_checked(migrated)
    }

    pub fn reset_all(&mut self) -> Result<StorageStateV1, StorageError> {
        let fresh = create_default_state();
        self.persist(&fresh)?;
        Ok(fresh)
    }
}

/// Convenience for callers that used the TS `createMemoryStorage` helper.
pub fn memory_storage_with(entries: &[(&str, &str)]) -> MemoryStorage {
    let mut storage = MemoryStorage::new();
    for (key, value) in entries {
        let _ = storage.set_item(key, value);
    }
    storage
}

/// Re-exported for tests and tools that need JS-compatible rounding of raw floats.
pub fn js_round_ms(value: f64) -> f64 {
    js_round(value)
}
