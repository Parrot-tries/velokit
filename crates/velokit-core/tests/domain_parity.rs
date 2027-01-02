use serde_json::{Map, Value};
use std::cell::RefCell;
use std::collections::BTreeMap;
use std::fs;
use std::path::PathBuf;
use std::rc::Rc;
use velokit_core::coach::{
    build_coach_view, describe_group, find_active_block_index, find_part_at, format_part_chip,
    CoachInput, TransportState,
};
use velokit_core::hit_detector::{
    create_empty_summary, effective_press_time, grade_for_delta, timing_delta_ms, DetectorEvent,
    DetectorOffsets, HitDetector, TimingGrade,
};
use velokit_core::schema::{Chart, ChartNote, DrumPad, Hand};
use velokit_core::song_parts::{
    build_song_parts, build_strum_groups, find_strum_group, format_part_time, StrumGroup,
};
use velokit_core::starter::{get_starter_groove, starter_grooves};
use velokit_core::validate::parse_chart;
use velokit_core::validators::js_json_compact;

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

fn canonicalize(value: &Value) -> Value {
    match value {
        Value::Object(map) => {
            let mut sorted: BTreeMap<String, Value> = BTreeMap::new();
            for (key, item) in map {
                sorted.insert(key.clone(), canonicalize(item));
            }
            let mut out = Map::new();
            for (key, item) in sorted {
                out.insert(key, item);
            }
            Value::Object(out)
        }
        Value::Array(items) => Value::Array(items.iter().map(canonicalize).collect()),
        other => other.clone(),
    }
}

fn canon(value: &Value) -> String {
    js_json_compact(&canonicalize(value))
}

fn f64_of(value: &Value) -> f64 {
    value.as_f64().expect("number")
}

fn grade_from_str(value: &str) -> TimingGrade {
    match value {
        "perfect" => TimingGrade::Perfect,
        "great" => TimingGrade::Great,
        "good" => TimingGrade::Good,
        "miss" => TimingGrade::Miss,
        other => panic!("grade {other}"),
    }
}

fn transport_from_str(value: &str) -> TransportState {
    match value {
        "stopped" => TransportState::Stopped,
        "playing" => TransportState::Playing,
        "paused" => TransportState::Paused,
        other => panic!("transport {other}"),
    }
}

#[test]
fn hit_detector_helpers_match_oracle() {
    let root = read_fixture("detector.json");
    let helpers = &root["helpers"];
    for probe in helpers["grades"].as_array().unwrap() {
        let delta = f64_of(&probe["delta"]);
        assert_eq!(
            grade_for_delta(delta),
            grade_from_str(probe["grade"].as_str().unwrap()),
            "gradeForDelta({delta})"
        );
    }
    for probe in helpers["offsets"].as_array().unwrap() {
        let offsets = DetectorOffsets {
            audio_offset_ms: probe["offsets"]["audioOffsetMs"].as_f64().unwrap_or(0.0),
            input_offset_ms: probe["offsets"]["inputOffsetMs"].as_f64().unwrap_or(0.0),
        };
        let press = f64_of(&probe["press"]);
        let note = f64_of(&probe["note"]);
        assert_eq!(
            effective_press_time(press, offsets).to_bits(),
            f64_of(&probe["effective"]).to_bits()
        );
        assert_eq!(
            timing_delta_ms(press, note, offsets).to_bits(),
            f64_of(&probe["delta"]).to_bits()
        );
    }
    assert_eq!(
        canon(&serde_json::to_value(create_empty_summary(4)).unwrap()),
        canon(&helpers["empty"])
    );
    assert_eq!(
        canon(&serde_json::to_value(create_empty_summary(0)).unwrap()),
        canon(&helpers["empty0"])
    );
}

#[test]
fn hit_detector_scenarios_match_oracle() {
    let root = read_fixture("detector.json");
    for entry in root["scenarios"].as_array().unwrap() {
        let scenario = &entry["scenario"];
        let name = scenario["name"].as_str().unwrap();
        let chart = parse_chart(&scenario["chart"]).expect("scenario chart");
        let offsets = DetectorOffsets {
            audio_offset_ms: scenario["offsets"]["audioOffsetMs"].as_f64().unwrap_or(0.0),
            input_offset_ms: scenario["offsets"]["inputOffsetMs"].as_f64().unwrap_or(0.0),
        };
        let mut detector = HitDetector::new(chart, offsets);
        let events: Rc<RefCell<Vec<DetectorEvent>>> = Rc::new(RefCell::new(Vec::new()));
        let sink = Rc::clone(&events);
        detector.subscribe(move |event, _summary| {
            sink.borrow_mut().push(event.clone());
        });

        for step in entry["steps"].as_array().unwrap() {
            events.borrow_mut().clear();
            let op = &step["op"];
            let mut output = Map::new();
            match op["op"].as_str().unwrap() {
                "press" => {
                    let pad = DrumPad::from_id(op["pad"].as_str().unwrap()).unwrap();
                    let result = detector.press(
                        pad,
                        f64_of(&op["pressCtx"]),
                        f64_of(&op["songTime"]),
                        op.get("velocity").and_then(Value::as_f64).unwrap_or(0.85),
                    );
                    output.insert("result".to_owned(), serde_json::to_value(&result).unwrap());
                }
                "advance" => {
                    let misses = detector.advance(f64_of(&op["songTime"]));
                    output.insert("misses".to_owned(), serde_json::to_value(&misses).unwrap());
                }
                "resetAt" => detector.reset_at(f64_of(&op["songTime"])),
                "reset" => detector.reset(),
                "resetRange" => {
                    detector.reset_range(f64_of(&op["start"]), f64_of(&op["end"]));
                }
                "setOffsets" => {
                    detector.set_offsets(DetectorOffsets {
                        audio_offset_ms: op["offsets"]["audioOffsetMs"].as_f64().unwrap_or(0.0),
                        input_offset_ms: op["offsets"]["inputOffsetMs"].as_f64().unwrap_or(0.0),
                    });
                    output.insert(
                        "offsets".to_owned(),
                        serde_json::to_value(detector.get_offsets()).unwrap(),
                    );
                }
                other => panic!("unknown op {other}"),
            }
            output.insert(
                "events".to_owned(),
                serde_json::to_value(events.borrow().clone()).unwrap(),
            );
            output.insert(
                "summary".to_owned(),
                serde_json::to_value(detector.get_summary()).unwrap(),
            );
            output.insert(
                "pending".to_owned(),
                Value::from(detector.count_pending() as u64),
            );
            output.insert(
                "offsets".to_owned(),
                serde_json::to_value(detector.get_offsets()).unwrap(),
            );
            let actual = Value::Object(output);
            assert_eq!(
                canon(&actual),
                canon(&step["output"]),
                "{name}: step {}",
                serde_json::to_string(op).unwrap()
            );
        }
    }
}

#[test]
fn song_parts_and_strum_helpers_match_oracle() {
    let root = read_fixture("song_parts.json");
    for probe in root["formatProbes"].as_array().unwrap() {
        let seconds = f64_of(&probe["seconds"]);
        assert_eq!(
            format_part_time(seconds),
            probe["text"].as_str().unwrap(),
            "formatPartTime({seconds})"
        );
    }
    let custom_charts: Vec<Chart> = root["partCustomCharts"]
        .as_array()
        .unwrap()
        .iter()
        .map(|chart| parse_chart(chart).expect("custom chart"))
        .collect();
    for fixture in root["partFixtures"].as_array().unwrap() {
        let name = fixture["name"].as_str().unwrap();
        let override_bars = fixture["override"].as_f64();
        let parts = if fixture["source"].as_str().unwrap() == "starter" {
            let chart = get_starter_groove(fixture["grooveId"].as_str().unwrap()).unwrap();
            build_song_parts(chart, override_bars)
        } else {
            let chart = &custom_charts[fixture["customIndex"].as_u64().unwrap() as usize];
            build_song_parts(chart, override_bars)
        };
        assert_eq!(
            canon(&serde_json::to_value(&parts).unwrap()),
            canon(&fixture["parts"]),
            "{name}"
        );
    }

    let strum_notes: Vec<ChartNote> =
        serde_json::from_value(root["strumNotes"].clone()).expect("strum notes");
    let mut group_cases: BTreeMap<String, Vec<StrumGroup>> = BTreeMap::new();
    for group_case in root["strumGroupCases"].as_array().unwrap() {
        let name = group_case["name"].as_str().unwrap();
        let groups = match name {
            "default" => build_strum_groups(&strum_notes, 0.048),
            "zero" => build_strum_groups(&strum_notes, 0.0),
            "negative" => build_strum_groups(&strum_notes, -1.0),
            "wide" => build_strum_groups(&strum_notes, 5.0),
            "empty" => build_strum_groups(&[], 0.048),
            other => panic!("unknown strum case {other}"),
        };
        assert_eq!(
            canon(&serde_json::to_value(&groups).unwrap()),
            canon(&group_case["groups"]),
            "strum {name}"
        );
        group_cases.insert(name.to_owned(), groups);
    }
    for query in root["strumQueries"].as_array().unwrap() {
        let groups = &group_cases[query["groupCase"].as_str().unwrap()];
        let song_time = f64_of(&query["songTime"]);
        let index = match query["windowSec"].as_f64() {
            Some(window) => find_strum_group(groups, song_time, window),
            None => find_strum_group(groups, song_time, 0.12),
        };
        assert_eq!(
            index,
            query["index"].as_i64().unwrap(),
            "findStrumGroup {} {} {}",
            query["groupCase"],
            song_time,
            query["windowSec"]
        );
    }
}

#[test]
fn coach_views_match_oracle() {
    let root = read_fixture("coach.json");
    for fixture in root["fixtures"].as_array().unwrap() {
        let name = fixture["name"].as_str().unwrap();
        let chart = get_starter_groove(fixture["grooveId"].as_str().unwrap()).unwrap();
        let parts_mode = fixture["partsMode"].as_str().unwrap_or("normal");
        let (groups, parts) = match parts_mode {
            "normal" => {
                let groups = build_strum_groups(&chart.notes, 0.048);
                let parts = build_song_parts(chart, None);
                (groups, parts)
            }
            "empty" => (Vec::new(), Vec::new()),
            "with-parts" => (Vec::new(), build_song_parts(chart, None)),
            other => panic!("parts mode {other}"),
        };
        let input = CoachInput {
            groups,
            parts,
            song_time_sec: f64_of(&fixture["songTimeSec"]),
            transport_state: transport_from_str(fixture["transportState"].as_str().unwrap()),
            count_in_active: fixture["countInActive"].as_bool().unwrap(),
            count_in_beats_remaining: f64_of(&fixture["countInBeatsRemaining"]),
            count_in_beats_total: f64_of(&fixture["countInBeatsTotal"]),
            count_in_enabled: fixture["countInEnabled"].as_bool().unwrap(),
        };
        let view = build_coach_view(&input);
        assert_eq!(
            canon(&serde_json::to_value(&view).unwrap()),
            canon(&fixture["view"]),
            "{name}"
        );
    }

    let samples = &root["samples"];
    let chart = get_starter_groove("pocket-backbeat").unwrap();
    let groups = build_strum_groups(&chart.notes, 0.048);
    let parts = build_song_parts(chart, None);
    assert_eq!(
        canon(&serde_json::to_value(&groups).unwrap()),
        canon(&samples["groups"])
    );
    assert_eq!(
        canon(&serde_json::to_value(&parts).unwrap()),
        canon(&samples["parts"])
    );
    for probe in samples["activeProbes"].as_array().unwrap() {
        let t = f64_of(&probe["t"]);
        assert_eq!(
            find_active_block_index(&groups, t),
            probe["index"].as_i64().unwrap()
        );
        let part = find_part_at(&parts, t);
        assert_eq!(
            part.map(|item| item.index as i64),
            probe["partIndex"].as_i64()
        );
        assert_eq!(format_part_chip(part), probe["chip"].as_str().unwrap());
    }
    for (group, expected) in samples["describe"]
        .as_array()
        .unwrap()
        .iter()
        .zip(groups.iter())
    {
        // The fixture list preserves group order; locate by timeSec to be independent of ties.
        let time = f64_of(&group["group"]["timeSec"]);
        let found = groups
            .iter()
            .find(|candidate| candidate.time_sec == time)
            .unwrap();
        assert_eq!(describe_group(found), group["text"].as_str().unwrap());
        let _ = expected;
    }
    for (index, expected) in samples["chipAll"].as_array().unwrap().iter().enumerate() {
        assert_eq!(
            format_part_chip(parts.get(index)),
            expected.as_str().unwrap()
        );
    }
    assert_eq!(
        format_part_chip(None),
        samples["chipNull"].as_str().unwrap()
    );
}

#[test]
fn starter_helpers_expose_known_ids() {
    assert_eq!(starter_grooves().len(), 4);
    assert!(get_starter_groove("missing").is_none());
    let kick = ChartNote {
        id: "n".to_owned(),
        time_sec: 1.0,
        pad: DrumPad::Kick,
        hand: Hand::Any,
        velocity: 0.5,
        accent: None,
    };
    let groups = build_strum_groups(&[kick.clone(), kick], 0.048);
    assert_eq!(groups.len(), 1);
    assert_eq!(
        serde_json::to_value(&groups[0]).unwrap()["leadPad"],
        Value::String("kick".to_owned())
    );
}
