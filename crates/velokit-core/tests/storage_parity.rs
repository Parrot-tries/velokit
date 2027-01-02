use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::fs;
use std::path::PathBuf;
use velokit_core::storage::{
    migrate_stored_state, migrate_v0_state, CalibrationInput, CalibrationSample, MemoryStorage,
    StorageError, VeloKitStorage,
};
use velokit_core::validators::js_json_compact;

fn fixture_path() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("..")
        .join("..")
        .join("tools")
        .join("parity")
        .join("fixtures")
        .join("storage.json")
}

fn compact(value: &Value) -> String {
    js_json_compact(value)
}

fn run_scenario(scenario: &Value) {
    let name = scenario["name"].as_str().expect("scenario name");
    let initial = scenario["initial"].as_object().expect("initial map");
    let entries: Vec<(&str, &str)> = initial
        .iter()
        .map(|(key, value)| (key.as_str(), value.as_str().expect("initial value")))
        .collect();
    let backing: MemoryStorage = velokit_core::storage::memory_storage_with(&entries);
    let clock_mode = scenario["clock"].as_str().unwrap_or("normal");
    let start_ms = 1_767_225_600_000.0_f64;
    let storage = if clock_mode == "nan" {
        VeloKitStorage::with_clock(backing, || f64::NAN)
    } else {
        let mut tick = start_ms;
        VeloKitStorage::with_clock(backing, move || {
            tick += 1000.0;
            tick
        })
    };
    let mut storage = storage;

    for (index, step) in scenario["steps"]
        .as_array()
        .expect("steps")
        .iter()
        .enumerate()
    {
        let op = step["op"].as_str().expect("op");
        let args = step["args"].as_array().cloned().unwrap_or_default();
        let arg = |position: usize| -> &Value { args.get(position).unwrap_or(&Value::Null) };
        let outcome: Result<Value, StorageError> = match op {
            "load" => storage
                .load()
                .map(|state| serde_json::to_value(state).expect("state value")),
            "getSettings" => storage
                .get_settings()
                .map(|settings| serde_json::to_value(settings).expect("settings value")),
            "getCalibration" => storage
                .get_calibration()
                .map(|calibration| serde_json::to_value(calibration).expect("calibration value")),
            "getCustomCharts" => storage
                .get_custom_charts()
                .map(|charts| serde_json::to_value(charts).expect("charts value")),
            "getHistory" => storage
                .get_history()
                .map(|history| serde_json::to_value(history).expect("history value")),
            "exportStateJson" => storage.export_state_json().map(Value::String),
            "updateSettings" => storage
                .update_settings(arg(0))
                .map(|settings| serde_json::to_value(settings).expect("settings value")),
            "saveCalibration" => {
                let input = arg(0);
                let sound = |key: &str| -> f64 {
                    match input.get(key) {
                        Some(Value::Number(number)) => number.as_f64().unwrap_or(f64::NAN),
                        _ => f64::NAN,
                    }
                };
                let samples = match input.get("samples") {
                    Some(Value::Array(items)) => Some(
                        items
                            .iter()
                            .map(|item| CalibrationSample {
                                delta_ms: item["deltaMs"].as_f64().unwrap_or(f64::NAN),
                                captured_at: item["capturedAt"].as_str().unwrap_or("").to_owned(),
                            })
                            .collect(),
                    ),
                    _ => None,
                };
                let calibration_input = CalibrationInput {
                    audio_offset_ms: sound("audioOffsetMs"),
                    input_offset_ms: sound("inputOffsetMs"),
                    samples,
                };
                storage
                    .save_calibration(&calibration_input)
                    .map(|state| serde_json::to_value(state).expect("calibration value"))
            }
            "saveCustomChart" => storage
                .save_custom_chart(arg(0))
                .map(|chart| serde_json::to_value(chart).expect("chart value")),
            "deleteCustomChart" => storage
                .delete_custom_chart(arg(0).as_str().unwrap_or(""))
                .map(Value::Bool),
            "setActiveChartId" => {
                let id = arg(0).as_str().map(str::to_owned);
                storage
                    .set_active_chart_id(id.as_deref())
                    .map(|()| Value::Null)
            }
            "addPracticeSession" => storage
                .add_practice_session(arg(0))
                .map(|history| serde_json::to_value(history).expect("history value")),
            "importStateJson" => storage
                .import_state_json(arg(0).as_str().unwrap_or(""))
                .map(|state| serde_json::to_value(state).expect("state value")),
            "resetAll" => storage
                .reset_all()
                .map(|state| serde_json::to_value(state).expect("state value")),
            "snapshot" => {
                let entries: BTreeMap<String, String> = storage.backing().entries();
                let mut map = serde_json::Map::new();
                for (key, value) in entries {
                    map.insert(key, Value::String(value));
                }
                Ok(Value::Object(map))
            }
            other => panic!("{name}: unknown op {other}"),
        };

        let expect_ok = step["ok"].as_bool().expect("ok flag");
        let context = format!("{name} step {index} ({op})");
        if expect_ok {
            let actual = outcome.unwrap_or_else(|error| {
                panic!(
                    "{context}: expected success, got {}: {}",
                    error.name, error.message
                )
            });
            if step["recorded"].as_bool().unwrap_or(true) {
                let expected = &step["result"];
                assert_eq!(
                    compact(&actual),
                    compact(expected),
                    "{context}: result mismatch"
                );
            }
        } else {
            let error = match outcome {
                Ok(value) => panic!("{context}: expected error, got {value:?}"),
                Err(error) => error,
            };
            let expected_error = &step["error"];
            let expected_name = expected_error["name"].as_str().unwrap_or("Error");
            assert_eq!(error.name, expected_name, "{context}: error name");
            if expected_name != "ZodError" {
                assert_eq!(
                    error.message,
                    expected_error["message"].as_str().unwrap_or(""),
                    "{context}: error message"
                );
            } else {
                assert!(
                    error
                        .issues
                        .as_ref()
                        .is_some_and(|issues| !issues.is_empty()),
                    "{context}: ZodError should carry issues"
                );
            }
        }
    }
}

#[test]
fn migrate_cases_match_typescript_oracle() {
    let text = fs::read_to_string(fixture_path()).expect("storage fixture");
    let root: Value = serde_json::from_str(&text).expect("fixture json");
    let cases = root["migrateCases"].as_array().expect("migrate cases");
    assert!(cases.len() >= 120, "expected broad migration coverage");
    for case in cases {
        let name = case["name"].as_str().expect("case name");
        let raw = &case["raw"];
        let stored = migrate_stored_state(raw);
        let stored_value = serde_json::to_value(&stored).expect("stored value");
        assert_eq!(
            compact(&stored_value),
            compact(&case["stored"]),
            "{name}: migrateStoredState mismatch"
        );
        let v0 = migrate_v0_state(raw);
        let v0_value = serde_json::to_value(&v0).expect("v0 value");
        assert_eq!(
            compact(&v0_value),
            compact(&case["v0"]),
            "{name}: migrateV0State mismatch"
        );
    }
}

#[test]
fn storage_scenarios_match_typescript_oracle() {
    let text = fs::read_to_string(fixture_path()).expect("storage fixture");
    let root: Value = serde_json::from_str(&text).expect("fixture json");
    let scenarios = root["scenarios"].as_array().expect("scenarios");
    assert!(scenarios.len() >= 30, "expected broad storage coverage");
    for scenario in scenarios {
        run_scenario(scenario);
    }
}

#[test]
fn parse_round_trip_helpers_and_clock() {
    use velokit_core::storage::{create_default_state, js_iso_string};
    let state = create_default_state();
    let value = serde_json::to_value(&state).unwrap();
    assert_eq!(value["version"], json!(1));
    assert_eq!(js_iso_string(0.0).unwrap(), "1970-01-01T00:00:00.000Z");
    assert_eq!(
        js_iso_string(1_767_225_601_000.0).unwrap(),
        "2026-01-01T00:00:01.000Z"
    );
    assert_eq!(js_iso_string(-1.0).unwrap(), "1969-12-31T23:59:59.999Z");
    assert_eq!(
        js_iso_string(253_402_300_800_000.0).unwrap(),
        "+010000-01-01T00:00:00.000Z"
    );
    assert!(js_iso_string(f64::NAN).is_err());
}
