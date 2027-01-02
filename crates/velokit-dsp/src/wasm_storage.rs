//! Browser-facing stateful storage adapter.
//!
//! `WasmVeloKitStorage` wraps `velokit_core::storage::VeloKitStorage` around three JS
//! callbacks (`getItem`, `setItem`, `removeItem`) supplied by the page, so the exact
//! migration, validation and action logic of the Rust core runs against browser storage.

use crate::wasm::{error_json, ok_json};
use js_sys::{Date, Function, Reflect};
use serde::Serialize;
use serde_json::Value;
use velokit_core::auto_chart_post::KeyValueStorage;
use velokit_core::storage::{
    CalibrationInput, CalibrationSample, StorageError, StorageLike, StorageStateV1, VeloKitStorage,
};
use velokit_core::validate::ZodIssue;
use wasm_bindgen::prelude::*;

struct JsStorage {
    get: Function,
    set: Function,
    remove: Function,
}

fn js_error_message(error: JsValue) -> String {
    if let Ok(message) = Reflect::get(&error, &JsValue::from_str("message")) {
        if let Some(text) = message.as_string() {
            return text;
        }
    }
    if let Some(text) = error.as_string() {
        return text;
    }
    "storage backend error".to_owned()
}

impl KeyValueStorage for JsStorage {
    fn set_item(&mut self, key: &str, value: &str) -> Result<(), String> {
        self.set
            .call2(
                &JsValue::UNDEFINED,
                &JsValue::from_str(key),
                &JsValue::from_str(value),
            )
            .map(|_| ())
            .map_err(js_error_message)
    }

    fn get_item(&self, key: &str) -> Result<Option<String>, String> {
        let value = self
            .get
            .call1(&JsValue::UNDEFINED, &JsValue::from_str(key))
            .map_err(js_error_message)?;
        if value.is_null() || value.is_undefined() {
            return Ok(None);
        }
        value
            .as_string()
            .map(Some)
            .ok_or_else(|| "storage getItem must return a string or null".to_owned())
    }
}

impl StorageLike for JsStorage {
    fn remove_item(&mut self, key: &str) -> Result<(), String> {
        self.remove
            .call1(&JsValue::UNDEFINED, &JsValue::from_str(key))
            .map(|_| ())
            .map_err(js_error_message)
    }
}

#[derive(Serialize)]
struct StorageErrorBody<'a> {
    name: &'a str,
    message: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    issues: Option<&'a Vec<ZodIssue>>,
}

#[derive(Serialize)]
struct StorageErrorEnvelope<'a> {
    ok: bool,
    error: StorageErrorBody<'a>,
}

fn storage_result<T: Serialize>(result: Result<T, StorageError>) -> String {
    match result {
        Ok(value) => ok_json(&value),
        Err(error) => serde_json::to_string(&StorageErrorEnvelope {
            ok: false,
            error: StorageErrorBody {
                name: error.name,
                message: &error.message,
                issues: error.issues.as_ref(),
            },
        })
        .unwrap_or_else(|_| error_json("SERIALIZATION", "failed to serialize storage error")),
    }
}

fn parse_json_input(text: &str) -> Result<Value, String> {
    serde_json::from_str(text).map_err(|error| error.to_string())
}

/// Stateful wrapper around `VeloKitStorage` using JS storage callbacks.
#[wasm_bindgen]
pub struct WasmVeloKitStorage {
    inner: VeloKitStorage<JsStorage>,
}

#[wasm_bindgen]
impl WasmVeloKitStorage {
    #[wasm_bindgen(constructor)]
    pub fn new(get: Function, set: Function, remove: Function, clock: Option<Function>) -> Self {
        let backing = JsStorage { get, set, remove };
        let inner = match clock {
            Some(clock) => VeloKitStorage::with_clock(backing, move || {
                clock
                    .call0(&JsValue::UNDEFINED)
                    .ok()
                    .and_then(|value| value.as_f64())
                    .unwrap_or(f64::NAN)
            }),
            None => VeloKitStorage::with_clock(backing, Date::now),
        };
        Self { inner }
    }

    pub fn load(&mut self) -> String {
        storage_result(self.inner.load())
    }

    pub fn save(&mut self, state_json: &str) -> String {
        match serde_json::from_str::<StorageStateV1>(state_json) {
            Ok(state) => storage_result(self.inner.save(&state)),
            Err(error) => error_json("INVALID_STATE", &error.to_string()),
        }
    }

    pub fn get_settings(&mut self) -> String {
        storage_result(self.inner.get_settings())
    }

    pub fn update_settings(&mut self, patch_json: &str) -> String {
        match parse_json_input(patch_json) {
            Ok(patch) => storage_result(self.inner.update_settings(&patch)),
            Err(error) => error_json("INVALID_JSON", &error),
        }
    }

    pub fn get_calibration(&mut self) -> String {
        storage_result(self.inner.get_calibration())
    }

    /// `samples_json` is an optional JSON array of `{ deltaMs, capturedAt }` samples; pass an
    /// empty string or `"null"` to keep the default empty sample list.
    pub fn save_calibration(
        &mut self,
        audio_offset_ms: f64,
        input_offset_ms: f64,
        samples_json: Option<String>,
    ) -> String {
        let mut input = CalibrationInput::new(audio_offset_ms, input_offset_ms);
        if let Some(text) = samples_json {
            let trimmed = text.trim();
            if !trimmed.is_empty() && trimmed != "null" {
                match serde_json::from_str::<Vec<CalibrationSample>>(trimmed) {
                    Ok(samples) => input = input.with_samples(samples),
                    Err(error) => return error_json("INVALID_JSON", &error.to_string()),
                }
            }
        }
        storage_result(self.inner.save_calibration(&input))
    }

    pub fn get_custom_charts(&mut self) -> String {
        storage_result(self.inner.get_custom_charts())
    }

    pub fn save_custom_chart(&mut self, chart_json: &str) -> String {
        match parse_json_input(chart_json) {
            Ok(chart) => storage_result(self.inner.save_custom_chart(&chart)),
            Err(error) => error_json("INVALID_JSON", &error),
        }
    }

    pub fn delete_custom_chart(&mut self, id: &str) -> String {
        storage_result(self.inner.delete_custom_chart(id))
    }

    pub fn set_active_chart_id(&mut self, id: Option<String>) -> String {
        storage_result(self.inner.set_active_chart_id(id.as_deref()))
    }

    pub fn get_history(&mut self) -> String {
        storage_result(self.inner.get_history())
    }

    pub fn add_practice_session(&mut self, record_json: &str) -> String {
        match parse_json_input(record_json) {
            Ok(record) => storage_result(self.inner.add_practice_session(&record)),
            Err(error) => error_json("INVALID_JSON", &error),
        }
    }

    pub fn export_state_json(&mut self) -> String {
        storage_result(self.inner.export_state_json())
    }

    pub fn import_state_json(&mut self, json: &str) -> String {
        storage_result(self.inner.import_state_json(json))
    }

    pub fn reset_all(&mut self) -> String {
        storage_result(self.inner.reset_all())
    }
}
