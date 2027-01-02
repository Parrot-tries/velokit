use serde_json::Value;
use std::fs;
use std::path::PathBuf;
use velokit_core::schema::{Chart, DrumPad};
use velokit_core::starter::starter_grooves;
use velokit_core::validate::ValidationIssue;
use velokit_core::validators::{
    beat_to_seconds, build_beat_grid, build_timeline_grid, chart_to_json, count_bars,
    create_note_id, estimate_chart_duration, find_overlaps_default, get_bar_bounds,
    get_bar_index_at_time, get_bpm_at_time, js_json_compact, normalize_beat_map, normalize_chart,
    seconds_to_beat, snap_beat_to_grid, snap_time_to_grid, step_time_by_grid, validate_chart as vc,
    SnapDivision,
};

fn fixture_dir() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("..")
        .join("..")
        .join("tools")
        .join("parity")
        .join("fixtures")
}

fn read_fixture(name: &str) -> Value {
    let text = fs::read_to_string(fixture_dir().join(name))
        .unwrap_or_else(|error| panic!("failed reading fixture {name}: {error}"));
    serde_json::from_str(&text).expect("fixture json")
}

fn chart_json(chart: &Chart) -> String {
    js_json_compact(&serde_json::to_value(chart).expect("chart value"))
}

fn assert_close(actual: f64, expected: f64, context: &str) {
    assert_eq!(
        actual.to_bits(),
        expected.to_bits(),
        "{context}: expected {expected:?} got {actual:?}"
    );
}

#[test]
fn validation_matches_typescript_oracle() {
    let root = read_fixture("validation.json");
    let cases = root["cases"].as_array().expect("cases");
    assert!(!cases.is_empty());
    for case in cases {
        let name = case["name"].as_str().unwrap();
        let input = &case["input"];
        let expected = &case["expected"];
        let actual = vc(input);
        assert_eq!(
            actual.valid,
            expected["valid"].as_bool().unwrap(),
            "{name}: valid"
        );
        assert_eq!(
            actual.normalized,
            expected["normalized"].as_bool().unwrap(),
            "{name}: normalized"
        );
        let expected_errors: Vec<ValidationIssue> =
            serde_json::from_value(expected["errors"].clone()).expect("expected errors");
        assert_eq!(actual.errors, expected_errors, "{name}: errors");
        match (&actual.chart, &expected["chart"]) {
            (None, Value::Null) => {}
            (Some(chart), Value::Object(_)) => {
                let actual_text = chart_json(chart);
                let expected_text = js_json_compact(&expected["chart"]);
                assert_eq!(actual_text, expected_text, "{name}: chart");
            }
            (actual, expected) => {
                panic!("{name}: chart presence mismatch {actual:?} vs {expected}")
            }
        }
    }
}

#[test]
fn normalization_and_json_export_match_typescript_oracle() {
    let root = read_fixture("normalization.json");
    let cases = root["cases"].as_array().expect("cases");
    for case in cases {
        let name = case["name"].as_str().unwrap();
        let input = &case["input"];
        let expected = &case["expected"];
        let actual_validation = vc(input);
        let expected_validation = &expected["validation"];
        assert_eq!(
            actual_validation.valid,
            expected_validation["valid"].as_bool().unwrap(),
            "{name}: valid"
        );
        assert_eq!(
            actual_validation.normalized,
            expected_validation["normalized"].as_bool().unwrap(),
            "{name}: normalized"
        );
        let expected_errors: Vec<ValidationIssue> =
            serde_json::from_value(expected_validation["errors"].clone()).unwrap();
        assert_eq!(actual_validation.errors, expected_errors, "{name}: errors");
        match &expected["normalized"] {
            Value::Null => {
                assert!(
                    normalize_chart(input).is_err(),
                    "{name}: expected normalize failure"
                );
                assert!(
                    chart_to_json(input).is_err(),
                    "{name}: expected json failure"
                );
            }
            normalized_expected => {
                let normalized =
                    normalize_chart(input).unwrap_or_else(|issues| panic!("{name}: {issues:?}"));
                assert_eq!(
                    chart_json(&normalized),
                    js_json_compact(normalized_expected),
                    "{name}: normalized chart"
                );
                let json =
                    chart_to_json(input).unwrap_or_else(|issues| panic!("{name}: {issues:?}"));
                assert_eq!(
                    json,
                    expected["json"].as_str().unwrap(),
                    "{name}: json export"
                );
            }
        }
    }
}

#[test]
fn starter_grooves_match_typescript_oracle() {
    let root = read_fixture("starter.json");
    let expected = root["grooves"].as_array().expect("grooves");
    let actual = starter_grooves();
    assert_eq!(actual.len(), expected.len());
    for (index, (chart, expected_chart)) in actual.iter().zip(expected.iter()).enumerate() {
        assert_eq!(
            chart_json(chart),
            js_json_compact(expected_chart),
            "groove {index}"
        );
        let input = expected_chart.clone();
        let exported =
            chart_to_json(&input).unwrap_or_else(|issues| panic!("export {index}: {issues:?}"));
        let expected_json = root["json"][&chart.id].as_str().unwrap();
        assert_eq!(exported, expected_json, "groove {}: chartToJson", chart.id);
        let blurb = velokit_core::starter::starter_groove_blurb(&chart.id);
        assert_eq!(
            blurb,
            root["blurbs"][&chart.id].as_str(),
            "groove {}: blurb",
            chart.id
        );
    }
}

#[test]
fn normalize_beat_map_and_overlaps_match_oracle() {
    let root = read_fixture("beatmaps.json");
    for case in root["beatMaps"].as_array().unwrap() {
        let name = case["name"].as_str().unwrap();
        let tempo: velokit_core::schema::ChartTempo =
            serde_json::from_value(case["tempo"].clone()).unwrap();
        let actual = normalize_beat_map(&tempo);
        let actual_value = serde_json::to_value(&actual).unwrap();
        assert_eq!(
            js_json_compact(&actual_value),
            js_json_compact(&case["expected"]),
            "{name}"
        );
    }
    for case in root["overlaps"].as_array().unwrap() {
        let name = case["name"].as_str().unwrap();
        let notes: Vec<velokit_core::schema::ChartNote> = case["notes"]
            .as_array()
            .map(|items| {
                items
                    .iter()
                    .cloned()
                    .map(|value| serde_json::from_value(value).unwrap())
                    .collect()
            })
            .unwrap_or_default();
        if !case.get("notes").is_some() {
            continue;
        }
        let actual = find_overlaps_default(&notes);
        let actual_value = serde_json::to_value(&actual).unwrap();
        assert_eq!(
            js_json_compact(&actual_value),
            js_json_compact(&case["overlaps"]),
            "{name}"
        );
    }
}

#[test]
fn tempo_grid_math_matches_typescript_oracle() {
    let root = read_fixture("timing.json");
    let tempos = root["tempos"].as_object().unwrap();
    let tempo = |name: &str| -> velokit_core::schema::ChartTempo {
        serde_json::from_value(tempos[name].clone()).unwrap()
    };

    for entry in root["conversions"].as_array().unwrap() {
        let tempo = tempo(entry["tempo"].as_str().unwrap());
        let ctx = format!("{}", entry);
        if let Some(t) = entry.get("t").and_then(Value::as_f64) {
            assert_close(
                get_bpm_at_time(&tempo, t),
                entry["bpm"].as_f64().unwrap(),
                &format!("bpm {ctx}"),
            );
            assert_close(
                seconds_to_beat(&tempo, t),
                entry["secondsToBeat"].as_f64().unwrap(),
                &format!("secondsToBeat {ctx}"),
            );
            assert_close(
                beat_to_seconds(&tempo, t),
                entry["beatToSeconds"].as_f64().unwrap(),
                &format!("beatToSeconds(t) {ctx}"),
            );
        }
        if let Some(beat) = entry.get("beat").and_then(Value::as_f64) {
            assert_close(
                beat_to_seconds(&tempo, beat),
                entry["beatToSeconds"].as_f64().unwrap(),
                &format!("beatToSeconds {ctx}"),
            );
        }
    }

    for entry in root["grids"].as_array().unwrap() {
        let tempo = tempo(entry["tempo"].as_str().unwrap());
        let end = entry["end"].as_f64().unwrap();
        let grid = build_beat_grid(&tempo, end);
        let actual = js_json_compact(&serde_json::to_value(&grid).unwrap());
        assert_eq!(
            actual,
            js_json_compact(&entry["grid"]),
            "grid {} {end}",
            entry["tempo"]
        );
    }

    for entry in root["bars"].as_array().unwrap() {
        let tempo = tempo(entry["tempo"].as_str().unwrap());
        let end = entry["end"].as_f64().unwrap();
        let expected_count = entry["count"].as_f64().unwrap();
        assert_close(count_bars(&tempo, end), expected_count, "countBars");
        for item in entry["indexAt"].as_array().unwrap() {
            let t = item["t"].as_f64().unwrap();
            assert_eq!(
                get_bar_index_at_time(&tempo, t) as f64,
                item["index"].as_f64().unwrap(),
                "bar index at {t}"
            );
        }
        for item in entry["bounds"].as_array().unwrap() {
            let b = item["b"].as_f64().unwrap();
            let bounds = get_bar_bounds(&tempo, b);
            assert_close(
                bounds.start_sec,
                item["bounds"]["startSec"].as_f64().unwrap(),
                "bar start",
            );
            assert_close(
                bounds.end_sec,
                item["bounds"]["endSec"].as_f64().unwrap(),
                "bar end",
            );
        }
    }

    for entry in root["snaps"].as_array().unwrap() {
        let tempo = tempo(entry["tempo"].as_str().unwrap());
        let division = SnapDivision::parse(entry["division"].as_str().unwrap()).unwrap();
        let t = entry["t"].as_f64().unwrap();
        assert_close(
            snap_time_to_grid(&tempo, t, division),
            entry["snapTime"].as_f64().unwrap(),
            "snapTime",
        );
        assert_close(
            snap_beat_to_grid(t / 2.0 + 0.1, division),
            entry["snapBeat"].as_f64().unwrap(),
            "snapBeat",
        );
        assert_close(
            step_time_by_grid(&tempo, t, division, 1, 1.0),
            entry["stepFwd"].as_f64().unwrap(),
            "stepFwd",
        );
        assert_close(
            step_time_by_grid(&tempo, t, division, -1, 1.0),
            entry["stepBack"].as_f64().unwrap(),
            "stepBack",
        );
        assert_close(
            step_time_by_grid(&tempo, t, division, 1, 2.0),
            entry["stepDouble"].as_f64().unwrap(),
            "stepDouble",
        );
    }

    for entry in root["timeline"].as_array().unwrap() {
        let tempo = tempo(entry["tempo"].as_str().unwrap());
        let division = SnapDivision::parse(entry["division"].as_str().unwrap()).unwrap();
        let lines = build_timeline_grid(
            &tempo,
            entry["start"].as_f64().unwrap(),
            entry["end"].as_f64().unwrap(),
            division,
            entry["max"].as_f64().unwrap(),
        );
        assert_eq!(
            js_json_compact(&serde_json::to_value(&lines).unwrap()),
            js_json_compact(&entry["lines"]),
            "timeline {} {} {}",
            entry["tempo"],
            entry["start"],
            entry["end"]
        );
    }

    for entry in root["ids"].as_array().unwrap() {
        let existing: Vec<String> = entry["existing"]
            .as_array()
            .unwrap()
            .iter()
            .map(|item| item["id"].as_str().unwrap().to_owned())
            .collect();
        let pad = DrumPad::from_id(entry["pad"].as_str().unwrap()).unwrap();
        let id = create_note_id(
            &existing,
            entry["timeSec"].as_f64().unwrap(),
            pad,
            entry["seed"].as_i64().unwrap(),
        );
        assert_eq!(id, entry["id"].as_str().unwrap(), "note id");
    }

    for entry in root["estimates"].as_array().unwrap() {
        let notes: Vec<velokit_core::schema::ChartNote> = entry["notes"]
            .as_array()
            .unwrap()
            .iter()
            .map(|time| velokit_core::schema::ChartNote {
                id: "n".to_owned(),
                time_sec: time.as_f64().unwrap(),
                pad: DrumPad::Kick,
                hand: velokit_core::schema::Hand::Any,
                velocity: 0.5,
                accent: None,
            })
            .collect();
        let value = estimate_chart_duration(
            &notes,
            entry["bpm"].as_f64().unwrap(),
            entry["trailingBars"].as_f64().unwrap(),
        );
        assert_close(value, entry["value"].as_f64().unwrap(), "estimate");
    }
}

#[test]
fn unused_wrapper_remains_consistent() {
    // Keep the re-exported alias covered for downstream callers.
    let root = read_fixture("validation.json");
    let input = &root["cases"][0]["input"];
    assert!(vc(input).valid);
}
