//! WebAssembly boundary.
//!
//! Every export returns a JSON envelope so JavaScript callers never have to interpret
//! opaque `JsValue` exceptions:
//! - success: `{ "ok": true, "data": ... }`
//! - failure: `{ "ok": false, "error": { "code": "...", "message": "..." } }`

use crate::midi::midi_to_chart;
use crate::onset::transcribe_to_json;
use crate::validate::validate_json;
use serde::Serialize;
use wasm_bindgen::prelude::*;

#[derive(Serialize)]
struct OkEnvelope<'a, T: Serialize> {
    ok: bool,
    data: &'a T,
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

fn error_json(code: &str, message: &str) -> String {
    serde_json::to_string(&ErrorEnvelope {
        ok: false,
        error: ErrorBody { code, message },
    })
    .unwrap_or_else(|_| {
        "{\"ok\":false,\"error\":{\"code\":\"SERIALIZATION\",\"message\":\"failed to serialize error\"}}"
            .to_owned()
    })
}

fn ok_json<T: Serialize>(value: &T) -> String {
    serde_json::to_string(&OkEnvelope {
        ok: true,
        data: value,
    })
    .unwrap_or_else(|_| error_json("SERIALIZATION", "failed to serialize response"))
}

/// Validates a VeloKit Chart v1 JSON document. Malformed JSON and invalid charts both
/// produce a structured `{ok:false,error}` or `{ok:true,data:{valid:false,errors:[...]}}`.
#[wasm_bindgen]
pub fn validate_chart_json(json: &str) -> String {
    match validate_json(json) {
        Ok(report) => ok_json(&report),
        Err(error) => error_json("INVALID_JSON", &error.to_string()),
    }
}

/// Converts a Standard MIDI File (Format 0/1, channel 10) to a Chart v1 document plus
/// its `{ok,data}` envelope.
#[wasm_bindgen]
pub fn midi_to_chart_json(midi: &[u8], title: &str) -> String {
    match midi_to_chart(midi, title) {
        Ok(chart) => ok_json(&chart),
        Err(error) => error_json("MIDI_PARSE_ERROR", &error.to_string()),
    }
}

/// Runs experimental spectral-flux onset detection and returns quantized candidates.
/// `samples` is mono PCM in roughly [-1, 1]; `steps_per_beat` of 0 disables snapping.
#[wasm_bindgen]
pub fn detect_onsets_json(
    samples: &[f32],
    sample_rate: u32,
    bpm: f32,
    steps_per_beat: u32,
) -> String {
    transcribe_to_json(samples, sample_rate, bpm, steps_per_beat)
}
