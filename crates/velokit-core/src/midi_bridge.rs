//! Web MIDI manager logic ported from `apps/web/src/engine/MidiBridge.ts`.
//!
//! The browser transport (permission prompt, `MIDIAccess` objects, `onmidimessage` wiring)
//! lives behind the method boundary; message decoding, mapping, velocity scaling, jitter
//! telemetry, listener dispatch, MIDI Learn and device selection match the TypeScript class.

use crate::schema::DrumPad;
use serde::{Deserialize, Serialize};
use std::cmp::Ordering;
use std::collections::{BTreeMap, HashMap};

const MAX_MESSAGES: usize = 12;
const MAX_JITTER_SAMPLES: usize = 24;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum MidiPermissionState {
    Idle,
    Requesting,
    Granted,
    Denied,
    Unsupported,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MidiDeviceInfo {
    pub id: String,
    pub name: String,
    pub manufacturer: String,
    pub state: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum MidiMonitorKind {
    Noteon,
    Noteoff,
    Cc,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MidiMonitorMessage {
    pub kind: MidiMonitorKind,
    pub note: Option<u8>,
    pub velocity: f64,
    pub channel: u8,
    pub controller: Option<u8>,
    pub value: Option<u8>,
    pub received_at_ms: f64,
    pub mapped_pad: Option<DrumPad>,
    /// Pushed after the message fields by `pushMessage`, so it serializes last.
    pub id: u64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MidiBridgeState {
    pub supported: bool,
    pub permission: MidiPermissionState,
    pub devices: Vec<MidiDeviceInfo>,
    pub selected_device_id: Option<String>,
    pub error: Option<String>,
    pub messages: Vec<MidiMonitorMessage>,
    pub jitter_ms: Option<f64>,
    pub learn_pad: Option<DrumPad>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MidiPadEvent {
    pub pad: DrumPad,
    pub note: u8,
    pub raw_velocity: u8,
    pub velocity: f64,
    pub velocity_scale: f64,
    pub channel: u8,
    pub ctx_time_sec: f64,
    pub performance_time_ms: f64,
    pub device_id: String,
    pub device_name: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MidiLearnAssignment {
    pub pad: DrumPad,
    pub note: u8,
    pub channel: u8,
    pub velocity: u8,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MidiContextClock {
    pub ctx_time_sec: f64,
    pub performance_now_ms: f64,
}

/// Browser-side input description used to refresh the visible device list.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MidiInputDescriptor {
    pub id: String,
    pub name: Option<String>,
    pub manufacturer: Option<String>,
    pub state: Option<String>,
}

impl MidiInputDescriptor {
    pub fn new(
        id: impl Into<String>,
        name: impl Into<String>,
        manufacturer: impl Into<String>,
    ) -> Self {
        Self {
            id: id.into(),
            name: Some(name.into()),
            manufacturer: Some(manufacturer.into()),
            state: Some("connected".to_owned()),
        }
    }
}

type StateListener = Box<dyn Fn(&MidiBridgeState)>;
type PadListener = Box<dyn Fn(&MidiPadEvent)>;
type LearnListener = Box<dyn Fn(&MidiLearnAssignment)>;
type ClockProvider = Box<dyn Fn() -> Option<MidiContextClock>>;

pub struct MidiBridge {
    state: MidiBridgeState,
    mapping: BTreeMap<u8, DrumPad>,
    velocity_scale: f64,
    access_connected: bool,
    state_listeners: Vec<(usize, StateListener)>,
    pad_listeners: Vec<(usize, PadListener)>,
    learn_listeners: Vec<(usize, LearnListener)>,
    next_listener_id: usize,
    clock_provider: Option<ClockProvider>,
    jitter_samples: Vec<f64>,
    message_id: u64,
    bound_inputs: Vec<String>,
    input_names: HashMap<String, String>,
}

fn clamp(value: f64, minimum: f64, maximum: f64) -> f64 {
    value.max(minimum).min(maximum)
}

fn empty_state(supported: bool) -> MidiBridgeState {
    MidiBridgeState {
        supported,
        permission: if supported {
            MidiPermissionState::Idle
        } else {
            MidiPermissionState::Unsupported
        },
        devices: Vec::new(),
        selected_device_id: None,
        error: None,
        messages: Vec::new(),
        jitter_ms: None,
        learn_pad: None,
    }
}

/// Approximate `String.prototype.localeCompare` for device names: primary weights ignore
/// case and rank whitespace, punctuation, digits then letters; uppercase follows lowercase
/// on ties. Stable ordering is preserved for equal keys.
pub fn locale_compare_names(a: &str, b: &str) -> Ordering {
    fn weight(ch: char) -> (u32, u8) {
        if ch == ' ' {
            return (1, 0);
        }
        if ch.is_ascii_digit() {
            return (1000 + (ch as u32 - '0' as u32), 0);
        }
        if ch.is_ascii_alphabetic() {
            return (
                2000 + u32::from(ch.to_ascii_lowercase() as u8 - b'a'),
                u8::from(ch.is_ascii_uppercase()),
            );
        }
        if ch.is_whitespace() {
            return (1, 0);
        }
        (100 + u32::from(ch), 0)
    }
    let a_chars: Vec<(u32, u8)> = a.chars().map(weight).collect();
    let b_chars: Vec<(u32, u8)> = b.chars().map(weight).collect();
    let a_primary: Vec<u32> = a_chars.iter().map(|(p, _)| *p).collect();
    let b_primary: Vec<u32> = b_chars.iter().map(|(p, _)| *p).collect();
    let primary = a_primary.cmp(&b_primary);
    if primary != Ordering::Equal {
        return primary;
    }
    let a_tertiary: Vec<u8> = a_chars.iter().map(|(_, t)| *t).collect();
    let b_tertiary: Vec<u8> = b_chars.iter().map(|(_, t)| *t).collect();
    a_tertiary.cmp(&b_tertiary)
}

impl MidiBridge {
    /// Creates a bridge. `supported` mirrors whether `navigator.requestMIDIAccess` exists.
    pub fn new(supported: bool) -> Self {
        Self {
            state: empty_state(supported),
            mapping: BTreeMap::new(),
            velocity_scale: 1.0,
            access_connected: false,
            state_listeners: Vec::new(),
            pad_listeners: Vec::new(),
            learn_listeners: Vec::new(),
            next_listener_id: 1,
            clock_provider: None,
            jitter_samples: Vec::new(),
            message_id: 0,
            bound_inputs: Vec::new(),
            input_names: HashMap::new(),
        }
    }

    pub fn get_state(&self) -> MidiBridgeState {
        self.state.clone()
    }

    pub fn get_mapping(&self) -> BTreeMap<u8, DrumPad> {
        self.mapping.clone()
    }

    pub fn set_mapping(&mut self, mapping: BTreeMap<u8, DrumPad>) {
        self.mapping = mapping;
    }

    pub fn set_velocity_scale(&mut self, scale: f64) {
        if scale.is_finite() {
            self.velocity_scale = clamp(scale, 0.25, 2.0);
        }
    }

    pub fn get_velocity_scale(&self) -> f64 {
        self.velocity_scale
    }

    pub fn set_clock_provider(
        &mut self,
        provider: Option<Box<dyn Fn() -> Option<MidiContextClock>>>,
    ) {
        self.clock_provider = provider;
    }

    pub fn is_supported(&self) -> bool {
        self.state.supported
    }

    pub fn subscribe_state(&mut self, listener: impl Fn(&MidiBridgeState) + 'static) -> usize {
        let id = self.next_listener_id;
        self.next_listener_id += 1;
        self.state_listeners.push((id, Box::new(listener)));
        id
    }

    pub fn unsubscribe_state(&mut self, id: usize) -> bool {
        if let Some(position) = self.state_listeners.iter().position(|(key, _)| *key == id) {
            let _ = self.state_listeners.remove(position);
            return true;
        }
        false
    }

    pub fn subscribe_pad(&mut self, listener: impl Fn(&MidiPadEvent) + 'static) -> usize {
        let id = self.next_listener_id;
        self.next_listener_id += 1;
        self.pad_listeners.push((id, Box::new(listener)));
        id
    }

    pub fn unsubscribe_pad(&mut self, id: usize) -> bool {
        if let Some(position) = self.pad_listeners.iter().position(|(key, _)| *key == id) {
            let _ = self.pad_listeners.remove(position);
            return true;
        }
        false
    }

    pub fn subscribe_learn(&mut self, listener: impl Fn(&MidiLearnAssignment) + 'static) -> usize {
        let id = self.next_listener_id;
        self.next_listener_id += 1;
        self.learn_listeners.push((id, Box::new(listener)));
        id
    }

    pub fn unsubscribe_learn(&mut self, id: usize) -> bool {
        if let Some(position) = self.learn_listeners.iter().position(|(key, _)| *key == id) {
            let _ = self.learn_listeners.remove(position);
            return true;
        }
        false
    }

    fn patch_state(&mut self, patch: impl FnOnce(&mut MidiBridgeState)) {
        patch(&mut self.state);
        let snapshot = self.get_state();
        for (_, listener) in &self.state_listeners {
            listener(&snapshot);
        }
    }

    pub fn arm_learn(&mut self, pad: DrumPad) {
        self.patch_state(|state| state.learn_pad = Some(pad));
    }

    pub fn cancel_learn(&mut self) {
        if self.state.learn_pad.is_some() {
            self.patch_state(|state| state.learn_pad = None);
        }
    }

    pub fn dispose(&mut self) {
        self.bound_inputs.clear();
        self.access_connected = false;
        self.state_listeners.clear();
        self.pad_listeners.clear();
        self.learn_listeners.clear();
    }

    /// Unsupported-browser branch of `enable()`.
    pub fn fail_unsupported(&mut self) -> bool {
        self.patch_state(|state| {
            state.supported = false;
            state.permission = MidiPermissionState::Unsupported;
            state.error = Some(
                "Web MIDI is not available in this browser. Keyboard input still works.".to_owned(),
            );
        });
        false
    }

    /// Marks the permission request as in flight.
    pub fn begin_enable_request(&mut self) {
        self.patch_state(|state| {
            state.permission = MidiPermissionState::Requesting;
            state.error = None;
        });
    }

    /// Successful `requestMIDIAccess` completion.
    pub fn complete_enable_success(&mut self) {
        self.access_connected = true;
        self.patch_state(|state| {
            state.permission = MidiPermissionState::Granted;
            state.error = None;
        });
    }

    /// Failed `requestMIDIAccess` completion. `denied` mirrors a `SecurityError`.
    pub fn complete_enable_error(&mut self, denied: bool, message: &str) {
        self.access_connected = false;
        let error = if denied {
            "MIDI access was denied. Allow MIDI permission in your browser's site settings and retry.".to_owned()
        } else {
            format!("MIDI access failed: {message}")
        };
        self.patch_state(|state| {
            state.permission = if denied {
                MidiPermissionState::Denied
            } else {
                MidiPermissionState::Idle
            };
            state.devices.clear();
            state.error = Some(error);
        });
    }

    /// Mirrors `refreshDevices()`. Pass `None` when no `MIDIAccess` is held (clears devices).
    pub fn refresh_devices(&mut self, inputs: Option<&[MidiInputDescriptor]>) {
        let Some(inputs) = inputs else {
            self.patch_state(|state| state.devices.clear());
            return;
        };
        let mut devices: Vec<MidiDeviceInfo> = Vec::with_capacity(inputs.len());
        self.input_names.clear();
        for input in inputs {
            let name = input
                .name
                .as_deref()
                .map(str::trim)
                .filter(|text| !text.is_empty())
                .map(str::to_owned)
                .or_else(|| {
                    input
                        .manufacturer
                        .as_deref()
                        .map(str::trim)
                        .filter(|text| !text.is_empty())
                        .map(str::to_owned)
                })
                .unwrap_or_else(|| format!("MIDI Input {}", input.id));
            self.input_names.insert(input.id.clone(), name.clone());
            let manufacturer = input
                .manufacturer
                .as_deref()
                .map(str::trim)
                .filter(|text| !text.is_empty())
                .map(str::to_owned)
                .unwrap_or_else(|| "Unknown manufacturer".to_owned());
            devices.push(MidiDeviceInfo {
                id: input.id.clone(),
                name,
                manufacturer,
                state: if input.state.as_deref() == Some("connected") {
                    "connected".to_owned()
                } else {
                    "disconnected".to_owned()
                },
            });
        }
        devices.sort_by(|a, b| locale_compare_names(&a.name, &b.name));
        let selected = self.state.selected_device_id.clone();
        let selected_still_exists = selected.is_none()
            || devices
                .iter()
                .any(|device| Some(&device.id) == selected.as_ref());
        self.patch_state(|state| {
            state.devices = devices;
            state.selected_device_id = if selected_still_exists {
                selected
            } else {
                None
            };
        });
    }

    /// Mirrors `bindInputs()`, returning currently bound input ids in bind order.
    pub fn bind_inputs(&mut self, current_input_ids: &[String]) -> Vec<String> {
        if !self.access_connected {
            return self.bound_inputs.clone();
        }
        let selected = self.state.selected_device_id.clone();
        let mut next: Vec<String> = Vec::new();
        for id in &self.bound_inputs {
            let still_current = current_input_ids.iter().any(|current| current == id);
            let still_selected = selected.is_none() || selected.as_deref() == Some(id.as_str());
            if still_current && still_selected {
                next.push(id.clone());
            }
        }
        for id in current_input_ids {
            let selected_match = selected.is_none() || selected.as_deref() == Some(id.as_str());
            if selected_match && !next.iter().any(|bound| bound == id) {
                next.push(id.clone());
            }
        }
        self.bound_inputs = next;
        self.bound_inputs.clone()
    }

    pub fn bound_input_ids(&self) -> Vec<String> {
        self.bound_inputs.clone()
    }

    /// Selects a device id (or clears selection with `None`) and rebinds inputs. Unknown ids
    /// are ignored without a state change, matching `selectDevice`.
    pub fn select_device(&mut self, id: Option<&str>, current_input_ids: &[String]) -> Vec<String> {
        if let Some(candidate) = id {
            if !self
                .state
                .devices
                .iter()
                .any(|device| device.id == candidate)
            {
                return self.bound_inputs.clone();
            }
        }
        self.patch_state(|state| state.selected_device_id = id.map(str::to_owned));
        self.bind_inputs(current_input_ids)
    }

    fn resolve_clock(&self, performance_time_ms: f64) -> f64 {
        let Some(provider) = &self.clock_provider else {
            return 0.0;
        };
        let Some(clock) = provider() else {
            return 0.0;
        };
        clock.ctx_time_sec + (performance_time_ms - clock.performance_now_ms) / 1000.0
    }

    fn record_jitter(&mut self, delivery_lag_ms: f64) -> Option<f64> {
        if !delivery_lag_ms.is_finite() {
            return self.state.jitter_ms;
        }
        self.jitter_samples.push(clamp(delivery_lag_ms, 0.0, 250.0));
        if self.jitter_samples.len() > MAX_JITTER_SAMPLES {
            self.jitter_samples.remove(0);
        }
        if self.jitter_samples.len() < 3 {
            return None;
        }
        let count = self.jitter_samples.len() as f64;
        let mean = self.jitter_samples.iter().sum::<f64>() / count;
        let variance = self
            .jitter_samples
            .iter()
            .map(|value| (value - mean).powi(2))
            .sum::<f64>()
            / count;
        Some(variance.sqrt())
    }

    fn push_message(&mut self, message: MidiMonitorMessage) -> Vec<MidiMonitorMessage> {
        self.message_id += 1;
        let mut next = Vec::with_capacity(MAX_MESSAGES);
        next.push(MidiMonitorMessage {
            id: self.message_id,
            ..message
        });
        next.extend(self.state.messages.iter().cloned());
        next.truncate(MAX_MESSAGES);
        next
    }

    /// Feeds one raw MIDI message from a bound input. `now_ms` is `performance.now()` and
    /// `time_stamp` is the event timestamp in the same time base.
    pub fn handle_midi_message(
        &mut self,
        data: &[u8],
        time_stamp: f64,
        now_ms: f64,
        device_id: &str,
    ) {
        if data.len() < 2 {
            return;
        }
        let status = data[0];
        let kind = status & 0xf0;
        let channel = (status & 0x0f) + 1;
        if kind != 0x80 && kind != 0x90 && kind != 0xb0 {
            return;
        }

        let now = now_ms;
        let mut performance_time_ms = if time_stamp.is_finite() {
            time_stamp
        } else {
            now
        };
        if performance_time_ms > now + 1000.0 || performance_time_ms < now - 60_000.0 {
            performance_time_ms = now;
        }
        let delivery_lag_ms = now - performance_time_ms;
        let jitter_ms = self.record_jitter(delivery_lag_ms);

        if kind == 0xb0 {
            let controller = data[1];
            let value = data.get(2).copied().unwrap_or(0);
            let messages = self.push_message(MidiMonitorMessage {
                id: 0,
                kind: MidiMonitorKind::Cc,
                note: None,
                velocity: 0.0,
                channel,
                controller: Some(controller),
                value: Some(value),
                received_at_ms: now,
                mapped_pad: None,
            });
            self.patch_state(|state| {
                state.jitter_ms = jitter_ms;
                state.messages = messages;
            });
            return;
        }

        let note = data[1];
        let raw_velocity = data.get(2).copied().unwrap_or(0);
        let is_note_on = kind == 0x90 && raw_velocity > 0;
        let mapped_pad = self.mapping.get(&note).copied();
        let messages = self.push_message(MidiMonitorMessage {
            id: 0,
            kind: if is_note_on {
                MidiMonitorKind::Noteon
            } else {
                MidiMonitorKind::Noteoff
            },
            note: Some(note),
            velocity: f64::from(raw_velocity),
            channel,
            controller: None,
            value: None,
            received_at_ms: now,
            mapped_pad,
        });

        if !is_note_on {
            self.patch_state(|state| {
                state.jitter_ms = jitter_ms;
                state.messages = messages;
            });
            return;
        }

        if let Some(pad) = self.state.learn_pad {
            self.patch_state(|state| {
                state.jitter_ms = jitter_ms;
                state.messages = messages;
                state.learn_pad = None;
            });
            let assignment = MidiLearnAssignment {
                pad,
                note,
                channel,
                velocity: raw_velocity,
            };
            for (_, listener) in &self.learn_listeners {
                listener(&assignment);
            }
            return;
        }

        self.patch_state(|state| {
            state.jitter_ms = jitter_ms;
            state.messages = messages;
        });
        let Some(mapped_pad) = mapped_pad else {
            return;
        };

        let velocity = clamp(
            (f64::from(raw_velocity) / 127.0) * self.velocity_scale,
            0.0,
            1.0,
        );
        let pad_event = MidiPadEvent {
            pad: mapped_pad,
            note,
            raw_velocity,
            velocity,
            velocity_scale: self.velocity_scale,
            channel,
            ctx_time_sec: self.resolve_clock(performance_time_ms),
            performance_time_ms,
            device_id: device_id.to_owned(),
            device_name: self
                .input_names
                .get(device_id)
                .cloned()
                .unwrap_or_else(|| "MIDI Input".to_owned()),
        };
        for (_, listener) in &self.pad_listeners {
            listener(&pad_event);
        }
    }
}
