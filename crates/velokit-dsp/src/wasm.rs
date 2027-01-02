//! WebAssembly boundary.
//!
//! Every export returns a JSON envelope so JavaScript callers never have to interpret
//! opaque `JsValue` exceptions:
//! - success: `{ "ok": true, "data": ... }`
//! - failure: `{ "ok": false, "error": { "code": "...", "message": "..." } }`

use serde::Serialize;
use serde_json::Value;
use velokit_core::auto_chart::{
    finalize_model_analysis, run_fallback_analysis, AutoChartResult, EXPERIMENTAL_WARNING,
};
use velokit_core::drum_model::{pick_drum_model_hits, DrumModelHit, PickDrumHitsOptions};
use velokit_core::midi_file::import_midi;
use velokit_core::schema::DrumPad;
use velokit_core::validate::format_chart_issues;
use velokit_core::validators::validate_chart;
use wasm_bindgen::prelude::*;

#[derive(Serialize)]
struct OkEnvelope<T: Serialize> {
    ok: bool,
    data: T,
}

#[derive(Serialize)]
struct ErrorBody<'a> {
    code: &'a str,
    message: &'a str,
}

#[derive(Serialize)]
struct ErrorEnvelope<'a> {
    ok: bool,
    error: ErrorBody<'a>,
}

pub(crate) fn error_json(code: &str, message: &str) -> String {
    serde_json::to_string(&ErrorEnvelope {
        ok: false,
        error: ErrorBody { code, message },
    })
    .unwrap_or_else(|_| {
        "{\"ok\":false,\"error\":{\"code\":\"SERIALIZATION\",\"message\":\"failed to serialize error\"}}"
            .to_owned()
    })
}

pub(crate) fn ok_json<T: Serialize>(value: &T) -> String {
    serde_json::to_string(&OkEnvelope {
        ok: true,
        data: value,
    })
    .unwrap_or_else(|_| error_json("SERIALIZATION", "failed to serialize response"))
}

/// Validates a VeloKit Chart v1 JSON document and returns the full `ValidationResult`
/// (`valid`, `chart`, `errors`, `normalized`) matching `validateChart` in chart-schema.
/// Malformed JSON produces an `{ok:false,error}` envelope.
#[wasm_bindgen]
pub fn validate_chart_json(json: &str) -> String {
    let value: Value = match serde_json::from_str(json) {
        Ok(value) => value,
        Err(error) => return error_json("INVALID_JSON", &error.to_string()),
    };
    ok_json(&validate_chart(&value))
}

/// Returns the parser-level Chart v1 errors for a JSON document (Zod-order issues with
/// lowercase Zod codes and dotted paths), matching `parseChart`'s thrown issue list.
#[wasm_bindgen]
pub fn parse_chart_json(json: &str) -> String {
    let value: Value = match serde_json::from_str(json) {
        Ok(value) => value,
        Err(error) => return error_json("INVALID_JSON", &error.to_string()),
    };
    match velokit_core::validate::parse_chart(&value) {
        Ok(chart) => ok_json(&chart),
        Err(issues) => {
            let formatted = format_chart_issues(&issues);
            ok_json(&serde_json::json!({ "valid": false, "errors": formatted }))
        }
    }
}

/// Converts a Standard MIDI File (Format 0/1, channel 10) to a Chart v1 document plus
/// its `{ok,data}` envelope.
#[wasm_bindgen]
pub fn midi_to_chart_json(midi: &[u8], title: &str) -> String {
    match import_midi(midi, title) {
        Ok(chart) => ok_json(&chart),
        Err(error) => error_json(error.code.as_str(), &error.message),
    }
}

#[derive(Serialize)]
struct WasmOnset {
    time_sec: f64,
    pad: DrumPad,
    velocity: f64,
    strength: f64,
}

#[derive(Serialize)]
struct WasmOnsetResult {
    experimental: bool,
    warning: String,
    onsets: Vec<WasmOnset>,
    estimated_bpm: Option<f64>,
    analyzed_sec: f64,
    frame_size: f64,
    hop_size: f64,
    sample_rate: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    grid_origin_sec: Option<f64>,
}

fn onset_envelope(result: AutoChartResult) -> String {
    let payload = WasmOnsetResult {
        experimental: result.experimental,
        warning: if result.warning.is_empty() {
            EXPERIMENTAL_WARNING.to_owned()
        } else {
            result.warning
        },
        onsets: result
            .onsets
            .into_iter()
            .map(|onset| WasmOnset {
                time_sec: onset.time_sec,
                pad: onset.pad,
                velocity: onset.velocity,
                strength: onset.strength,
            })
            .collect(),
        estimated_bpm: result.estimated_bpm,
        analyzed_sec: result.analyzed_sec,
        frame_size: result.frame_size,
        hop_size: result.hop_size,
        sample_rate: result.sample_rate,
        grid_origin_sec: result.grid_origin_sec,
    };
    ok_json(&payload)
}

fn validate_onset_args(
    samples: &[f32],
    sample_rate: f64,
    bpm: f64,
    steps_per_beat: f64,
    sensitivity: f64,
    min_gap_sec: f64,
) -> Result<(), String> {
    if !sample_rate.is_finite() || !(8_000.0..=384_000.0).contains(&sample_rate) {
        return Err(error_json(
            "INVALID_SAMPLE_RATE",
            "sampleRate must be between 8000 and 384000 Hz",
        ));
    }
    if samples.is_empty() {
        return Err(error_json("EMPTY_AUDIO", "audio buffer is empty"));
    }
    if !bpm.is_finite() || !(0.0..=400.0).contains(&bpm) {
        return Err(error_json(
            "INVALID_BPM",
            "bpm must be 0 (auto) or within 20-400",
        ));
    }
    if !steps_per_beat.is_finite() || !(0.0..=64.0).contains(&steps_per_beat) {
        return Err(error_json(
            "INVALID_SUBDIVISION",
            "stepsPerBeat must be between 0 and 64",
        ));
    }
    if !sensitivity.is_finite() || sensitivity == 0.0 {
        return Err(error_json(
            "INVALID_SENSITIVITY",
            "sensitivity must be a non-zero finite number",
        ));
    }
    if !min_gap_sec.is_finite() || min_gap_sec < 0.0 {
        return Err(error_json(
            "INVALID_MIN_GAP",
            "minGapSec must be a non-negative finite number",
        ));
    }
    Ok(())
}

fn detect_onsets_envelope(
    samples: &[f32],
    sample_rate: f64,
    bpm: f64,
    steps_per_beat: f64,
    sensitivity: f64,
    min_gap_sec: f64,
) -> String {
    if let Err(envelope) = validate_onset_args(
        samples,
        sample_rate,
        bpm,
        steps_per_beat,
        sensitivity,
        min_gap_sec,
    ) {
        return envelope;
    }
    let input = velokit_core::auto_chart::AutoChartInput {
        samples,
        sample_rate,
        bpm,
        steps_per_beat,
        sensitivity,
        min_gap_sec,
    };
    onset_envelope(run_fallback_analysis(&input))
}

/// Runs the spectral-flux fallback detector with default sensitivity and minimum gap.
/// `samples` is mono PCM in roughly [-1, 1]; `steps_per_beat` of 0 disables snapping.
#[wasm_bindgen]
pub fn detect_onsets_json(
    samples: &[f32],
    sample_rate: f64,
    bpm: f64,
    steps_per_beat: f64,
) -> String {
    detect_onsets_envelope(samples, sample_rate, bpm, steps_per_beat, 1.0, 0.06)
}

/// Runs the same detector with the sanitized request's sensitivity and minimum gap so
/// callers that supply them get identical results to the native/TypeScript fallback.
#[wasm_bindgen]
pub fn detect_onsets_params_json(
    samples: &[f32],
    sample_rate: f64,
    bpm: f64,
    steps_per_beat: f64,
    sensitivity: f64,
    min_gap_sec: f64,
) -> String {
    detect_onsets_envelope(
        samples,
        sample_rate,
        bpm,
        steps_per_beat,
        sensitivity,
        min_gap_sec,
    )
}

/// Picks per-key activations from the drum model's probability and velocity maps and
/// folds them onto the ten VeloKit pads. `probs` and `vels` are row-major `[frames][61]`.
#[wasm_bindgen]
pub fn pick_drum_model_hits_json(
    probs: &[f32],
    vels: &[f32],
    frames: usize,
    threshold: f64,
    min_gap_sec: f64,
    peak_radius_frames: f64,
) -> String {
    let hits = pick_drum_model_hits(
        probs,
        vels,
        frames,
        PickDrumHitsOptions {
            threshold: Some(threshold),
            min_gap_sec: Some(min_gap_sec),
            peak_radius_frames: Some(peak_radius_frames),
        },
    );
    ok_json(&hits)
}

/// Applies the model result post-processing to the collected window hits: cross-window
/// suppression, hi-hat conflict collapse, tempo/downbeat estimation, phase quantization
/// and result-envelope assembly. Returns the serialized `AutoChartResult`.
#[wasm_bindgen]
pub fn finalize_model_hits_json(
    hits_json: &str,
    duration_sec: f64,
    sample_rate: f64,
    bpm: f64,
    steps_per_beat: f64,
    min_gap_sec: f64,
) -> String {
    let hits: Vec<DrumModelHit> = match serde_json::from_str(hits_json) {
        Ok(hits) => hits,
        Err(error) => return error_json("INVALID_HITS", &error.to_string()),
    };
    let result = finalize_model_analysis(
        &hits,
        duration_sec,
        sample_rate,
        bpm,
        steps_per_beat,
        min_gap_sec,
    );
    ok_json(&result)
}
