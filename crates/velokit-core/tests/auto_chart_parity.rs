use serde_json::Value;
use std::fs;
use std::path::PathBuf;
use velokit_core::auto_chart::{
    build_model_windows, filter_model_window_hits, finalize_model_analysis, model_threshold,
    model_window_frame_count, parse_wasm_result_json, run_fallback_analysis_with_progress,
    sanitize_request, suppress_across_windows, with_grid_origin, AutoChartInput,
    AutoChartRequestParams, AutoChartResult, ModelWindow,
};
use velokit_core::drum_model::{pick_drum_model_hits, DrumModelHit, PickDrumHitsOptions};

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

/// Decodes plain numbers plus the `{ "$num": "NaN" | "Infinity" | "-Infinity" | "-0" }`
/// tags used for values JSON cannot carry.
fn decode_num(value: &Value) -> f64 {
    if let Some(tag) = value.get("$num").and_then(Value::as_str) {
        return match tag {
            "NaN" => f64::NAN,
            "Infinity" => f64::INFINITY,
            "-Infinity" => f64::NEG_INFINITY,
            "-0" => -0.0,
            other => panic!("unknown numeric tag {other}"),
        };
    }
    value
        .as_f64()
        .unwrap_or_else(|| panic!("expected number, got {value}"))
}

fn assert_value_eq(actual: &Value, expected: &Value, path: &str, tol: f64) {
    match (actual, expected) {
        (Value::Number(a), Value::Number(e)) => {
            let a = a.as_f64().expect("actual f64");
            let e = e.as_f64().expect("expected f64");
            if a.to_bits() == e.to_bits() {
                return;
            }
            let diff = (a - e).abs();
            let allowed = tol + tol * e.abs();
            assert!(
                diff <= allowed,
                "{path}: expected {e:?} got {a:?} (diff {diff:e}, bits {:x} vs {:x})",
                a.to_bits(),
                e.to_bits()
            );
        }
        (Value::Array(a), Value::Array(e)) => {
            assert_eq!(a.len(), e.len(), "{path}: array length");
            for (index, (actual_item, expected_item)) in a.iter().zip(e).enumerate() {
                assert_value_eq(actual_item, expected_item, &format!("{path}[{index}]"), tol);
            }
        }
        (Value::Object(a), Value::Object(e)) => {
            assert_eq!(a.len(), e.len(), "{path}: object key count");
            for (key, expected_item) in e {
                let actual_item = a
                    .get(key)
                    .unwrap_or_else(|| panic!("{path}: missing key {key}"));
                assert_value_eq(actual_item, expected_item, &format!("{path}.{key}"), tol);
            }
        }
        _ => assert_eq!(actual, expected, "{path}"),
    }
}

fn assert_result_eq(actual: &AutoChartResult, expected: &Value, context: &str, tol: f64) {
    let actual = serde_json::to_value(actual).expect("serialize result");
    assert_value_eq(&actual, expected, context, tol);
}

fn samples_of(value: &Value) -> Vec<f32> {
    value
        .as_array()
        .expect("samples array")
        .iter()
        .map(|sample| sample.as_f64().expect("sample number") as f32)
        .collect()
}

fn hits_of(value: &Value) -> Vec<DrumModelHit> {
    serde_json::from_value(value.clone()).expect("drum model hits")
}

#[test]
fn fallback_analysis_matches_worker_oracle() {
    let root = read_fixture("auto_chart_fallback.json");
    let cases = root["cases"].as_array().expect("cases");
    assert_eq!(cases.len(), 16);
    let mut max_diff = 0.0_f64;
    for case in cases {
        let name = case["name"].as_str().expect("case name");
        let request = &case["request"];
        let samples = samples_of(&case["samples"]);
        let input = AutoChartInput {
            samples: &samples,
            sample_rate: decode_num(&request["sampleRate"]),
            bpm: decode_num(&request["bpm"]),
            steps_per_beat: decode_num(&request["stepsPerBeat"]),
            sensitivity: decode_num(&request["sensitivity"]),
            min_gap_sec: decode_num(&request["minGapSec"]),
        };
        let mut progress: Vec<(f64, String)> = Vec::new();
        let result = run_fallback_analysis_with_progress(&input, &mut |value, stage| {
            progress.push((value, stage.to_owned()));
        });
        assert_result_eq(&result, &case["result"], &format!("fallback/{name}"), 0.0);

        let expected_progress = case["progress"].as_array().expect("progress");
        assert_eq!(
            progress.len(),
            expected_progress.len(),
            "fallback/{name}: progress count"
        );
        for (index, ((value, stage), expected)) in
            progress.iter().zip(expected_progress).enumerate()
        {
            let expected_value = decode_num(&expected["progress"]);
            if value.to_bits() != expected_value.to_bits() {
                max_diff = max_diff.max((value - expected_value).abs());
            }
            assert_eq!(
                value.to_bits(),
                expected_value.to_bits(),
                "fallback/{name}: progress[{index}] expected {expected_value:?} got {value:?}"
            );
            assert_eq!(
                stage,
                expected["stage"].as_str().expect("stage"),
                "fallback/{name}: stage[{index}]"
            );
        }
    }
    assert_eq!(max_diff, 0.0);
}

#[test]
fn model_windows_match_worker_oracle() {
    let root = read_fixture("auto_chart_model.json");
    let cases = root["windows"].as_array().expect("window cases");
    assert_eq!(cases.len(), 42);
    for case in cases {
        let duration = decode_num(&case["durationSec"]);
        let windows = build_model_windows(duration);
        let actual = serde_json::to_value(&windows).expect("serialize windows");
        assert_value_eq(
            &actual,
            &case["windows"],
            &format!("windows/{duration:?}"),
            0.0,
        );
    }
}

#[test]
fn window_suppression_matches_worker_oracle() {
    let root = read_fixture("auto_chart_model.json");
    let cases = root["suppress"].as_array().expect("suppress cases");
    assert_eq!(cases.len(), 6);
    for case in cases {
        let name = case["name"].as_str().expect("name");
        let hits = hits_of(&case["hits"]);
        let min_gap = decode_num(&case["minGapSec"]);
        let result = suppress_across_windows(&hits, min_gap);
        let actual = serde_json::to_value(&result).expect("serialize hits");
        assert_value_eq(&actual, &case["result"], &format!("suppress/{name}"), 0.0);
    }
}

#[test]
fn with_grid_origin_matches_worker_oracle() {
    let root = read_fixture("auto_chart_model.json");
    let cases = root["withGridOrigin"]
        .as_array()
        .expect("withGridOrigin cases");
    assert_eq!(cases.len(), 7);
    for case in cases {
        let name = case["name"].as_str().expect("name");
        let input: AutoChartResult =
            serde_json::from_value(case["input"].clone()).expect("input result");
        let result = with_grid_origin(input);
        assert_result_eq(
            &result,
            &case["result"],
            &format!("withGridOrigin/{name}"),
            0.0,
        );
    }
}

#[test]
fn model_pipeline_matches_worker_oracle() {
    let root = read_fixture("auto_chart_model.json");
    let cases = root["model"].as_array().expect("model cases");
    assert_eq!(cases.len(), 15);
    for case in cases {
        let name = case["name"].as_str().expect("name");
        let request = &case["request"];
        let sample_rate = decode_num(&request["sampleRate"]);
        let duration_sec = decode_num(&request["durationSec"]);
        let bpm = decode_num(&request["bpm"]);
        let steps_per_beat = decode_num(&request["stepsPerBeat"]);
        let sensitivity = decode_num(&request["sensitivity"]);
        let min_gap_sec = decode_num(&request["minGapSec"]);

        let windows = build_model_windows(duration_sec);
        let windows_json = serde_json::to_value(&windows).expect("windows json");
        assert_value_eq(
            &windows_json,
            &case["windows"],
            &format!("model/{name}/windows"),
            0.0,
        );

        let expected_result = &case["result"];
        let runs = case["windowRuns"].as_array().expect("window runs");
        assert_eq!(
            runs.len(),
            windows.len(),
            "model/{name}: every window should have a run"
        );
        let mut collected: Vec<DrumModelHit> = Vec::new();
        let threshold = model_threshold(sensitivity);
        let expected_threshold = (0.5_f64 / sensitivity).clamp(0.15, 0.95);
        assert_eq!(
            threshold.to_bits(),
            expected_threshold.to_bits(),
            "model/{name}: threshold"
        );

        for (run, window) in runs.iter().zip(&windows) {
            let window: ModelWindow = window.clone();
            let frames = run["frames"].as_u64().expect("frames") as usize;
            let seg16_len = run["seg16Len"].as_u64().expect("seg16Len") as usize;
            let seg44_len = run["seg44Len"].as_u64().expect("seg44Len") as usize;
            assert_eq!(
                model_window_frame_count(seg16_len, seg44_len),
                frames,
                "model/{name}: frame count"
            );
            let seg_start_sec = decode_num(&run["segStartSec"]);

            let mut probs = vec![0.0_f32; frames * 61];
            let mut vels = vec![0.0_f32; frames * 61];
            for planted in run["planted"].as_array().expect("planted") {
                let key_index = planted["keyIndex"].as_u64().expect("keyIndex") as usize;
                let frame = planted["frame"].as_u64().expect("frame") as usize;
                assert!(key_index < 61 && frame < frames);
                probs[frame * 61 + key_index] = decode_num(&planted["prob"]) as f32;
                vels[frame * 61 + key_index] = decode_num(&planted["vel"]) as f32;
            }
            let local_hits = pick_drum_model_hits(
                &probs,
                &vels,
                frames,
                PickDrumHitsOptions {
                    threshold: Some(threshold),
                    min_gap_sec: Some(min_gap_sec),
                    peak_radius_frames: None,
                },
            );
            let local_json = serde_json::to_value(&local_hits).expect("local hits json");
            assert_value_eq(
                &local_json,
                &run["localHits"],
                &format!("model/{name}/{}:localHits", window.win_start),
                0.0,
            );

            let kept = filter_model_window_hits(&local_hits, seg_start_sec, &window, duration_sec);
            let kept_json = serde_json::to_value(&kept).expect("kept hits json");
            assert_value_eq(
                &kept_json,
                &run["keptHits"],
                &format!("model/{name}/{}:keptHits", window.win_start),
                0.0,
            );
            collected.extend(kept);
        }

        let collected_json = serde_json::to_value(&collected).expect("collected json");
        assert_value_eq(
            &collected_json,
            &case["collected"],
            &format!("model/{name}:collected"),
            0.0,
        );

        if expected_result.is_null() {
            assert_eq!(name, "too-short-0.05");
            assert!(collected.is_empty());
            continue;
        }
        let result = finalize_model_analysis(
            &collected,
            duration_sec,
            sample_rate,
            bpm,
            steps_per_beat,
            min_gap_sec,
        );
        assert_result_eq(
            &result,
            expected_result,
            &format!("model/{name}:result"),
            0.0,
        );
    }
}

#[test]
fn wasm_result_decoding_matches_worker_oracle() {
    let root = read_fixture("auto_chart_wasm.json");
    let cases = root["cases"].as_array().expect("wasm cases");
    assert_eq!(cases.len(), 21);
    for case in cases {
        let name = case["name"].as_str().expect("name");
        let raw = case["raw"].as_str().expect("raw");
        let sample_rate = decode_num(&case["sampleRate"]);
        let actual = parse_wasm_result_json(raw, sample_rate);
        match actual {
            None => assert!(
                case["result"].is_null(),
                "wasm/{name}: expected a result, got None (oracle {:?})",
                case["result"]
            ),
            Some(result) => {
                assert!(
                    !case["result"].is_null(),
                    "wasm/{name}: expected None, got {result:?}"
                );
                assert_result_eq(&result, &case["result"], &format!("wasm/{name}"), 0.0);
            }
        }
    }
}

#[test]
fn analyze_pipeline_matches_worker_oracle() {
    let root = read_fixture("auto_chart_analyze.json");
    let cases = root["cases"].as_array().expect("analyze cases");
    assert_eq!(cases.len(), 7);
    for case in cases {
        let name = case["name"].as_str().expect("name");
        let request = &case["request"];
        let sample_rate = decode_num(&request["sampleRate"]);
        let bpm = decode_num(&request["bpm"]);
        let steps_per_beat = decode_num(&request["stepsPerBeat"]);
        let sensitivity = decode_num(&request["sensitivity"]);
        let min_gap_sec = decode_num(&request["minGapSec"]);

        let params: AutoChartRequestParams =
            sanitize_request(bpm, steps_per_beat, sensitivity, min_gap_sec);
        let expected_params = &case["safeRequest"];
        assert_eq!(
            params.bpm.to_bits(),
            decode_num(&expected_params["bpm"]).to_bits(),
            "analyze/{name}: bpm"
        );
        assert_eq!(
            params.steps_per_beat.to_bits(),
            decode_num(&expected_params["stepsPerBeat"]).to_bits(),
            "analyze/{name}: stepsPerBeat"
        );
        assert_eq!(
            params.sensitivity.to_bits(),
            decode_num(&expected_params["sensitivity"]).to_bits(),
            "analyze/{name}: sensitivity"
        );
        assert_eq!(
            params.min_gap_sec.to_bits(),
            decode_num(&expected_params["minGapSec"]).to_bits(),
            "analyze/{name}: minGapSec"
        );

        let samples = samples_of(&case["samples"]);
        let input = AutoChartInput {
            samples: &samples,
            sample_rate,
            bpm: params.bpm,
            steps_per_beat: params.steps_per_beat,
            sensitivity: params.sensitivity,
            min_gap_sec: params.min_gap_sec,
        };
        let mut fallback_progress: Vec<(f64, String)> = Vec::new();
        let fallback = run_fallback_analysis_with_progress(&input, &mut |value, stage| {
            fallback_progress.push((value * 0.99, stage.to_owned()));
        });
        let result = with_grid_origin(fallback);
        assert_result_eq(
            &result,
            &case["result"],
            &format!("analyze/{name}:result"),
            0.0,
        );

        let messages = case["messages"].as_array().expect("messages");
        assert_eq!(
            messages.len(),
            fallback_progress.len() + 3,
            "analyze/{name}: message count"
        );
        let first = &messages[0];
        assert_eq!(first["type"], "progress");
        assert_eq!(first["stage"], "Loading drum model");
        assert_eq!(decode_num(&first["progress"]).to_bits(), 0.02_f64.to_bits());
        let second = &messages[1];
        assert_eq!(second["type"], "progress");
        assert_eq!(second["stage"], "Checking WASM module");
        assert_eq!(
            decode_num(&second["progress"]).to_bits(),
            0.05_f64.to_bits()
        );
        for (index, (value, stage)) in fallback_progress.iter().enumerate() {
            let message = &messages[index + 2];
            assert_eq!(message["type"], "progress");
            assert_eq!(
                message["stage"].as_str(),
                Some(stage.as_str()),
                "analyze/{name}: stage[{index}]"
            );
            let expected = decode_num(&message["progress"]);
            let allowed = 1e-15 + 1e-15 * expected.abs();
            assert!(
                (value - expected).abs() <= allowed,
                "analyze/{name}: progress[{index}] expected {expected:?} got {value:?}"
            );
        }
        let last = &messages[messages.len() - 1];
        assert_eq!(last["type"], "result");
        assert_eq!(
            last["requestId"].as_str(),
            Some(case["requestId"].as_str().unwrap())
        );
    }
}
