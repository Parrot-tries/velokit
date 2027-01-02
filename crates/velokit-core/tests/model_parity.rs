use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::collections::BTreeMap;
use std::fs;
use std::path::PathBuf;
use velokit_core::auto_chart_post::{
    estimate_grid_phase_typed, merge_onsets_into_chart, phase_quantize_onsets_typed,
    with_estimated_tempo, with_grid_origin_from_notes, MergeMode, TypedOnsetLike,
};
use velokit_core::drum_model::{
    collapse_hi_hat_conflicts, estimate_downbeat_origin, estimate_drum_grid,
    estimate_tempo_from_hits, gm_drum_to_pad, pick_drum_model_hits, resample_audio, DrumModelHit,
    GridHit, PickDrumHitsOptions, TempoHit, TimedHit,
};
use velokit_core::jsnum::js_round;
use velokit_core::schema::{DrumPad, Hand};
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

fn pad_from_str(value: &str) -> DrumPad {
    DrumPad::from_id(value).unwrap_or_else(|| panic!("unknown pad {value}"))
}

fn parse_grid_hit(value: &Value) -> GridHit {
    let time_sec = match &value["timeSec"] {
        Value::Null => f64::NAN,
        other => f64_of(other),
    };
    let strength = match &value["strength"] {
        Value::Null => None,
        other => Some(f64_of(other)),
    };
    let velocity = match &value["velocity"] {
        Value::Null => None,
        other => Some(f64_of(other)),
    };
    GridHit {
        time_sec,
        pad: pad_from_str(value["pad"].as_str().unwrap()),
        strength,
        velocity,
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct TestHit {
    time_sec: f64,
    pad: DrumPad,
    strength: f64,
    velocity: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    tag: Option<String>,
}

impl TimedHit for TestHit {
    fn time_sec(&self) -> f64 {
        self.time_sec
    }
    fn pad(&self) -> DrumPad {
        self.pad
    }
    fn strength(&self) -> f64 {
        self.strength
    }
}

fn parse_typed_onset(value: &Value) -> TypedOnsetLike {
    let time_sec = match &value["timeSec"] {
        Value::Null => f64::NAN,
        other => f64_of(other),
    };
    TypedOnsetLike {
        time_sec,
        pad: pad_from_str(value["pad"].as_str().unwrap()),
        velocity: f64_of(&value["velocity"]),
        strength: f64_of(&value["strength"]),
    }
}

#[test]
fn gm_mapping_matches_oracle() {
    let root = read_fixture("drum_model.json");
    for entry in root["gmMap"].as_array().unwrap() {
        let key = entry["key"].as_i64().unwrap() as i32;
        let expected = match &entry["pad"] {
            Value::Null => None,
            Value::String(pad) => Some(pad_from_str(pad)),
            other => panic!("unexpected pad {other}"),
        };
        assert_eq!(gm_drum_to_pad(key), expected, "key {key}");
    }
}

#[test]
fn resampler_matches_oracle() {
    let root = read_fixture("drum_model.json");
    for case in root["resampleCases"].as_array().unwrap() {
        let name = case["name"].as_str().unwrap();
        let in_rate = f64_of(&case["inRate"]);
        let out_rate = f64_of(&case["outRate"]);
        let input: Vec<f32> = case["input"]
            .as_array()
            .unwrap()
            .iter()
            .map(|v| f64_of(v) as f32)
            .collect();
        if name == "tone-1k-long" {
            let mut tone = vec![0.0_f32; 48_000];
            for (i, item) in tone.iter_mut().enumerate() {
                *item = ((2.0 * std::f64::consts::PI * 1000.0 * i as f64) / 48_000.0).sin() as f32;
            }
            let out = resample_audio(&tone, in_rate, out_rate);
            assert_eq!(out.len() as u64, case["length"].as_u64().unwrap());
            let mut sum = 0.0_f64;
            for &sample in &out[2000..14_000] {
                sum += sample as f64 * sample as f64;
            }
            let rms = (sum / 12_000.0).sqrt();
            assert!(
                (rms - f64_of(&case["rms"])).abs() < 1e-5,
                "long tone rms {rms} vs {}",
                case["rms"]
            );
            for sample in case["sampleAt"].as_array().unwrap() {
                let index = sample["index"].as_u64().unwrap() as usize;
                let expected = f64_of(&sample["value"]);
                assert!(
                    (out[index] as f64 - expected).abs() < 1e-5,
                    "tone sample {index}: {} vs {expected}",
                    out[index]
                );
            }
            continue;
        }
        let out = resample_audio(&input, in_rate, out_rate);
        let expected: Vec<f64> = case["expected"]
            .as_array()
            .unwrap()
            .iter()
            .map(f64_of)
            .collect();
        assert_eq!(out.len(), expected.len(), "{name}: length");
        let mut max_diff = 0.0_f64;
        for (index, (actual, wanted)) in out.iter().zip(expected.iter()).enumerate() {
            let diff = (*actual as f64 - *wanted).abs();
            if diff > max_diff {
                max_diff = diff;
            }
            assert!(
                diff <= 1e-6,
                "{name}: sample {index}: actual {actual} expected {wanted} diff {diff}"
            );
        }
        if name != "same-rate" {
            // Down/up-sampling runs sin/cos; compare at f32 tolerance and log the worst delta.
            assert!(max_diff <= 1e-5, "{name}: max diff {max_diff}");
        }
    }
}

#[test]
fn drum_model_hit_picking_matches_oracle() {
    let root = read_fixture("drum_model.json");
    for scenario in root["activationScenarios"].as_array().unwrap() {
        let name = scenario["name"].as_str().unwrap();
        let frames = scenario["frames"].as_u64().unwrap() as usize;
        let total = frames * velokit_core::drum_model::DRUM_MODEL_KEY_COUNT;
        let mut probs = vec![0.0_f32; total];
        let vels_shorter = scenario["velsShorter"].as_bool().unwrap_or(false);
        let mut vels = vec![0.0_f32; if vels_shorter { 1 } else { total }];
        for item in scenario["sparse"].as_array().unwrap() {
            let frame = item["frame"].as_u64().unwrap() as usize;
            let key = item["key"].as_i64().unwrap() as i32;
            let offset = (key - velokit_core::drum_model::DRUM_MODEL_KEY_OFFSET) as usize;
            let index = frame * velokit_core::drum_model::DRUM_MODEL_KEY_COUNT + offset;
            probs[index] = f64_of(&item["prob"]) as f32;
            if !vels_shorter && index < vels.len() {
                vels[index] = match &item["vel"] {
                    Value::Null => f32::NAN,
                    other => f64_of(other) as f32,
                };
            }
        }
        let options_value = &scenario["options"];
        let options = PickDrumHitsOptions {
            threshold: options_value.get("threshold").and_then(Value::as_f64),
            min_gap_sec: options_value.get("minGapSec").and_then(Value::as_f64),
            peak_radius_frames: options_value
                .get("peakRadiusFrames")
                .and_then(Value::as_f64),
        };
        let hits = pick_drum_model_hits(&probs, &vels, frames, options);
        assert_eq!(
            canon(&serde_json::to_value(&hits).unwrap()),
            canon(&scenario["expected"]),
            "{name}"
        );
    }
}

#[test]
fn hihat_collapse_matches_oracle() {
    let root = read_fixture("drum_model.json");
    for scenario in root["collapseScenarios"].as_array().unwrap() {
        let name = scenario["name"].as_str().unwrap();
        let hits: Vec<TestHit> = scenario["hits"]
            .as_array()
            .unwrap()
            .iter()
            .map(|hit| TestHit {
                time_sec: f64_of(&hit["timeSec"]),
                pad: pad_from_str(hit["pad"].as_str().unwrap()),
                strength: f64_of(&hit["strength"]),
                velocity: f64_of(&hit["velocity"]),
                tag: hit.get("tag").and_then(Value::as_str).map(str::to_owned),
            })
            .collect();
        let window = scenario["windowSec"].as_f64().unwrap_or(0.035);
        let out = collapse_hi_hat_conflicts(&hits, window);
        assert_eq!(
            canon(&serde_json::to_value(&out).unwrap()),
            canon(&scenario["expected"]),
            "{name}"
        );
    }
}

fn compare_optional_number(actual: Option<f64>, expected: &Value, context: &str) {
    match (actual, expected) {
        (None, Value::Null) => {}
        (Some(a), Value::Number(_)) => {
            let e = expected.as_f64().unwrap();
            assert_eq!(a.to_bits(), e.to_bits(), "{context}: {a} vs {e}");
        }
        (a, e) => panic!("{context}: presence mismatch {a:?} vs {e}"),
    }
}

#[test]
fn tempo_and_grid_estimates_match_oracle() {
    let root = read_fixture("drum_model.json");
    for scenario in root["tempoScenarios"].as_array().unwrap() {
        let name = scenario["name"].as_str().unwrap();
        let hits: Vec<GridHit> = scenario["hits"]
            .as_array()
            .unwrap()
            .iter()
            .map(parse_grid_hit)
            .collect();
        let duration = f64_of(&scenario["duration"]);
        let tempo_hits: Vec<TempoHit> = hits
            .iter()
            .map(|hit| TempoHit {
                time_sec: hit.time_sec,
                strength: hit.strength,
            })
            .collect();
        let tempo = estimate_tempo_from_hits(&tempo_hits, duration);
        compare_optional_number(tempo, &scenario["tempo"], &format!("{name}: tempo"));
        let grid = estimate_drum_grid(&hits, duration);
        match (&grid, &scenario["grid"]) {
            (None, Value::Null) => {}
            (Some(actual), Value::Object(_)) => {
                assert_eq!(
                    actual.bpm.to_bits(),
                    f64_of(&scenario["grid"]["bpm"]).to_bits(),
                    "{name}: grid bpm {} vs {}",
                    actual.bpm,
                    scenario["grid"]["bpm"]
                );
                assert_eq!(
                    actual.origin_sec.to_bits(),
                    f64_of(&scenario["grid"]["originSec"]).to_bits(),
                    "{name}: grid origin {} vs {}",
                    actual.origin_sec,
                    scenario["grid"]["originSec"]
                );
            }
            (a, e) => panic!("{name}: grid mismatch {a:?} vs {e}"),
        }
    }
}

#[test]
fn downbeat_origin_matches_oracle() {
    let root = read_fixture("drum_model.json");
    for scenario in root["downbeatScenarios"].as_array().unwrap() {
        let name = scenario["name"].as_str().unwrap();
        let hits: Vec<GridHit> = scenario["hits"]
            .as_array()
            .unwrap()
            .iter()
            .map(parse_grid_hit)
            .collect();
        let bpm = f64_of(&scenario["bpm"]);
        let phase = match &scenario["phaseSec"] {
            Value::Null => None,
            other => Some(f64_of(other)),
        };
        let beats_per_bar = scenario["beatsPerBar"].as_f64().unwrap_or(4.0);
        let actual = estimate_downbeat_origin(&hits, bpm, phase, beats_per_bar);
        let expected = f64_of(&scenario["expected"]);
        assert_eq!(
            actual.to_bits(),
            expected.to_bits(),
            "{name}: {actual} vs {expected}"
        );
    }
}

#[test]
fn auto_chart_phase_and_quantize_match_oracle() {
    let root = read_fixture("auto_chart_post.json");
    for case in root["phaseCases"].as_array().unwrap() {
        let name = case["name"].as_str().unwrap();
        let onsets: Vec<TypedOnsetLike> = case["onsets"]
            .as_array()
            .unwrap()
            .iter()
            .map(parse_typed_onset)
            .collect();
        let actual = estimate_grid_phase_typed(&onsets, f64_of(&case["stepSec"]));
        let expected = f64_of(&case["expected"]);
        assert!(
            (actual - expected).abs() <= 1e-12,
            "{name}: {actual} vs {expected}"
        );
    }
    for case in root["quantizeCases"].as_array().unwrap() {
        let name = case["name"].as_str().unwrap();
        let onsets: Vec<TypedOnsetLike> = case["onsets"]
            .as_array()
            .unwrap()
            .iter()
            .map(parse_typed_onset)
            .collect();
        let max_time = match case["maxKind"].as_str().unwrap() {
            "undefined" => None,
            "nan" => Some(f64::NAN),
            "number" => Some(f64_of(&case["max"])),
            other => panic!("maxKind {other}"),
        };
        let actual = phase_quantize_onsets_typed(
            &onsets,
            f64_of(&case["bpm"]),
            f64_of(&case["steps"]),
            max_time,
        );
        assert_eq!(
            canon(&serde_json::to_value(&actual).unwrap()),
            canon(&case["expected"]),
            "{name}"
        );
    }
}

#[test]
fn merge_onsets_matches_oracle() {
    let root = read_fixture("auto_chart_post.json");
    for case in root["mergeCases"].as_array().unwrap() {
        let name = case["name"].as_str().unwrap();
        let chart = parse_chart(&case["chart"]).expect("merge chart");
        let onsets: Vec<TypedOnsetLike> = case["onsets"]
            .as_array()
            .unwrap()
            .iter()
            .map(parse_typed_onset)
            .collect();
        let mode = match case["mode"].as_str().unwrap() {
            "replace" => MergeMode::Replace,
            "append" => MergeMode::Append,
            other => panic!("mode {other}"),
        };
        let actual = merge_onsets_into_chart(&chart, &onsets, mode);
        assert_eq!(
            canon(&serde_json::to_value(&actual).unwrap()),
            canon(&case["expected"]),
            "{name}"
        );
    }
}

#[test]
fn tempo_updates_and_grid_origin_match_oracle() {
    let root = read_fixture("auto_chart_post.json");
    for case in root["tempoUpdateCases"].as_array().unwrap() {
        let name = case["name"].as_str().unwrap();
        let chart = parse_chart(&case["chart"]).expect("tempo chart");
        let estimated = match case["estimatedKind"].as_str().unwrap() {
            "null" => None,
            "nan" => Some(f64::NAN),
            "number" => Some(f64_of(&case["estimatedBpm"])),
            other => panic!("estimatedKind {other}"),
        };
        let origin = match case["originKind"].as_str().unwrap() {
            "null" => None,
            "nan" => Some(f64::NAN),
            "number" => Some(f64_of(&case["gridOriginSec"])),
            other => panic!("originKind {other}"),
        };
        let actual = with_estimated_tempo(&chart, estimated, origin);
        let actual_value = serde_json::to_value(&actual).unwrap();
        assert_eq!(
            canon(&actual_value),
            canon(&case["expected"]),
            "{name}: tempo update"
        );
    }
    for case in root["originCases"].as_array().unwrap() {
        let name = case["name"].as_str().unwrap();
        let chart = parse_chart(&case["chart"]).expect("origin chart");
        let actual = with_grid_origin_from_notes(&chart);
        assert_eq!(
            canon(&serde_json::to_value(&actual).unwrap()),
            canon(&case["expected"]),
            "{name}: origin update"
        );
    }
}

// Suppress an unused import warning when compiling with different feature sets.
#[allow(dead_code)]
fn _round_helper(value: f64) -> f64 {
    js_round(value)
}

#[allow(dead_code)]
fn _unused(_: Option<DrumModelHit>, _: Option<Hand>) {}
