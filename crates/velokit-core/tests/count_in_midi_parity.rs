use serde_json::{json, Map, Value};
use std::cell::RefCell;
use std::collections::BTreeMap;
use std::fs;
use std::path::PathBuf;
use std::rc::Rc;
use velokit_core::count_in::build_count_in_plan;
use velokit_core::midi_bridge::{MidiBridge, MidiContextClock, MidiInputDescriptor};
use velokit_core::schema::{ChartTempo, DrumPad};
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
        .unwrap_or_else(|error| panic!("failed reading {name}: {error}"));
    serde_json::from_str(&text).expect("fixture json")
}

fn compact(value: &Value) -> String {
    js_json_compact(value)
}

fn decode_tagged_number(value: &Value) -> f64 {
    match value {
        Value::Number(number) => number.as_f64().expect("number"),
        Value::String(text) => match text.as_str() {
            "NaN" => f64::NAN,
            "Infinity" => f64::INFINITY,
            "-Infinity" => f64::NEG_INFINITY,
            other => other.parse::<f64>().unwrap_or(f64::NAN),
        },
        _ => f64::NAN,
    }
}

#[test]
fn count_in_plans_match_typescript_oracle() {
    let root = read_fixture("count_in.json");
    let cases = root["cases"].as_array().expect("cases");
    assert!(cases.len() > 2000);
    for case in cases {
        let name = case["name"].as_str().expect("name");
        let bpm = decode_tagged_number(&case["bpm"]);
        let origin = match &case["origin"] {
            Value::String(tag) if tag == "undefined" || tag == "null" => None,
            other => Some(decode_tagged_number(other)),
        };
        let origin = match origin {
            Some(value) if value.is_finite() => Some(value),
            _ => None,
        };
        let tempo = ChartTempo {
            bpm,
            time_signature: [4, 4],
            beats: Vec::new(),
            origin_sec: origin,
        };
        let beats = decode_tagged_number(&case["beats"]);
        let rate = decode_tagged_number(&case["rate"]);
        let actual = build_count_in_plan(&tempo, beats, rate);
        let actual_value = serde_json::to_value(&actual).expect("plan value");
        assert_eq!(
            compact(&actual_value),
            compact(&case["result"]),
            "{name}: count-in mismatch (bpm={bpm:?}, origin={origin:?}, beats={beats:?}, rate={rate:?})"
        );
    }
}

fn opt_string(value: &Value, key: &str) -> Option<String> {
    match value.get(key) {
        Some(Value::String(text)) => Some(text.clone()),
        Some(Value::Null) | None => None,
        Some(other) => Some(other.to_string()),
    }
}

fn apply_descriptor_patch(
    descriptor: &mut MidiInputDescriptor,
    patch: &Value,
    replace_missing: bool,
) {
    for (key, field) in [("name", 0), ("manufacturer", 1), ("state", 2)] {
        if let Some(value) = patch.get(key) {
            let next = if value.is_null() {
                None
            } else {
                value.as_str().map(str::to_owned)
            };
            match field {
                0 => descriptor.name = next,
                1 => descriptor.manufacturer = next,
                _ => descriptor.state = next,
            }
        } else if replace_missing {
            match field {
                0 => descriptor.name = None,
                1 => descriptor.manufacturer = None,
                _ => descriptor.state = None,
            }
        }
    }
}

fn pad_from_value(value: &Value) -> DrumPad {
    value
        .as_str()
        .and_then(DrumPad::from_id)
        .unwrap_or_else(|| panic!("invalid pad {value:?}"))
}

fn run_bridge_scenario(scenario: &Value) {
    let name = scenario["name"].as_str().expect("scenario name");
    let supported = scenario["supported"].as_bool().expect("supported");
    let enable_mode = scenario["enableMode"].as_str().expect("enableMode");
    let enable_error = scenario["enableError"].as_str().unwrap_or("").to_owned();
    let mut descriptors: Vec<MidiInputDescriptor> = Vec::new();
    for input in scenario["initialInputs"].as_array().expect("inputs") {
        let id = input["id"].as_str().expect("input id").to_owned();
        let name = input.get("name").and_then(Value::as_str).map(str::to_owned);
        let manufacturer = input
            .get("manufacturer")
            .and_then(Value::as_str)
            .map(str::to_owned);
        let state = input
            .get("state")
            .and_then(Value::as_str)
            .map(str::to_owned);
        descriptors.push(MidiInputDescriptor {
            id,
            name,
            manufacturer,
            state,
        });
    }

    let mut bridge = MidiBridge::new(supported);
    let state_log: Rc<RefCell<Vec<Value>>> = Rc::new(RefCell::new(Vec::new()));
    let pad_log: Rc<RefCell<Vec<Value>>> = Rc::new(RefCell::new(Vec::new()));
    let learn_log: Rc<RefCell<Vec<Value>>> = Rc::new(RefCell::new(Vec::new()));
    let state_id = {
        let log = Rc::clone(&state_log);
        bridge.subscribe_state(move |state| {
            log.borrow_mut()
                .push(serde_json::to_value(state).expect("state value"));
        })
    };
    let pad_id = {
        let log = Rc::clone(&pad_log);
        bridge.subscribe_pad(move |event| {
            log.borrow_mut()
                .push(serde_json::to_value(event).expect("pad value"));
        })
    };
    let learn_id = {
        let log = Rc::clone(&learn_log);
        bridge.subscribe_learn(move |event| {
            log.borrow_mut()
                .push(serde_json::to_value(event).expect("learn value"));
        })
    };
    let subscription_ids = [state_id, pad_id, learn_id];

    let mut now_ms = 1000.0_f64;
    let mut access_attached = false;

    for (index, step) in scenario["steps"]
        .as_array()
        .expect("steps")
        .iter()
        .enumerate()
    {
        let op = step["op"].as_str().expect("op");
        let args = step["args"].as_array().cloned().unwrap_or_default();
        let arg = |position: usize| -> &Value { args.get(position).unwrap_or(&Value::Null) };
        assert!(
            step["ok"].as_bool().expect("ok"),
            "{name} step {index} ({op}): fixture op failed"
        );
        let before = (
            state_log.borrow().len(),
            pad_log.borrow().len(),
            learn_log.borrow().len(),
        );
        let mut result = Value::Null;

        match op {
            "enable" => {
                if !supported {
                    let enabled = bridge.fail_unsupported();
                    result = Value::Bool(enabled);
                } else if bridge.get_state().permission
                    == velokit_core::midi_bridge::MidiPermissionState::Granted
                    && access_attached
                {
                    result = Value::Bool(true);
                } else {
                    match enable_mode {
                        "ok" => {
                            bridge.begin_enable_request();
                            bridge.complete_enable_success();
                            access_attached = true;
                            bridge.refresh_devices(Some(&descriptors));
                            let ids: Vec<String> =
                                descriptors.iter().map(|d| d.id.clone()).collect();
                            bridge.bind_inputs(&ids);
                            result = Value::Bool(true);
                        }
                        "denied" => {
                            bridge.begin_enable_request();
                            bridge.complete_enable_error(true, &enable_error);
                            result = Value::Bool(false);
                        }
                        "error" => {
                            bridge.begin_enable_request();
                            bridge.complete_enable_error(false, &enable_error);
                            result = Value::Bool(false);
                        }
                        _ => {
                            result = Value::Bool(false);
                        }
                    }
                }
            }
            "setNow" => {
                now_ms = arg(0).as_f64().expect("now");
            }
            "addInput" => {
                let patch = arg(0);
                let id = patch["id"].as_str().expect("input id");
                if let Some(existing) = descriptors.iter_mut().find(|d| d.id == id) {
                    apply_descriptor_patch(existing, patch, true);
                } else {
                    let mut descriptor = MidiInputDescriptor {
                        id: id.to_owned(),
                        name: opt_string(patch, "name"),
                        manufacturer: opt_string(patch, "manufacturer"),
                        state: opt_string(patch, "state"),
                    };
                    apply_descriptor_patch(&mut descriptor, patch, true);
                    descriptors.push(descriptor);
                }
                if access_attached {
                    bridge.refresh_devices(Some(&descriptors));
                    let ids: Vec<String> = descriptors.iter().map(|d| d.id.clone()).collect();
                    bridge.bind_inputs(&ids);
                }
            }
            "updateInput" => {
                let patch = arg(0);
                let id = patch["id"].as_str().expect("input id");
                if let Some(existing) = descriptors.iter_mut().find(|d| d.id == id) {
                    apply_descriptor_patch(existing, patch, false);
                }
                if access_attached {
                    bridge.refresh_devices(Some(&descriptors));
                    let ids: Vec<String> = descriptors.iter().map(|d| d.id.clone()).collect();
                    bridge.bind_inputs(&ids);
                }
            }
            "removeInput" => {
                let id = arg(0).as_str().expect("input id");
                descriptors.retain(|descriptor| descriptor.id != id);
                if access_attached {
                    bridge.refresh_devices(Some(&descriptors));
                    let ids: Vec<String> = descriptors.iter().map(|d| d.id.clone()).collect();
                    bridge.bind_inputs(&ids);
                }
            }
            "selectDevice" => {
                let selected = arg(0).as_str();
                let ids: Vec<String> = descriptors.iter().map(|d| d.id.clone()).collect();
                bridge.select_device(selected, &ids);
            }
            "setMapping" => {
                let mut mapping = BTreeMap::new();
                if let Value::Object(map) = arg(0) {
                    for (key, pad) in map {
                        let note: u8 = key.parse().expect("midi note key");
                        mapping.insert(note, pad_from_value(pad));
                    }
                }
                bridge.set_mapping(mapping);
            }
            "setVelocityScale" => {
                bridge.set_velocity_scale(decode_tagged_number(arg(0)));
            }
            "setClock" => {
                let clock_arg = arg(0);
                if clock_arg.is_null() {
                    bridge.set_clock_provider(None);
                } else if clock_arg.as_str() == Some("none") {
                    bridge.set_clock_provider(Some(Box::new(|| None)));
                } else {
                    let clock = MidiContextClock {
                        ctx_time_sec: clock_arg["ctxTimeSec"].as_f64().unwrap_or(0.0),
                        performance_now_ms: clock_arg["performanceNowMs"].as_f64().unwrap_or(0.0),
                    };
                    bridge.set_clock_provider(Some(Box::new(move || Some(clock))));
                }
            }
            "armLearn" => bridge.arm_learn(pad_from_value(arg(0))),
            "cancelLearn" => bridge.cancel_learn(),
            "midiEvent" => {
                let spec = arg(0);
                if let Some(now) = spec.get("now") {
                    now_ms = decode_tagged_number(now);
                }
                let device_id = spec["deviceId"].as_str().expect("device id");
                if bridge.bound_input_ids().iter().any(|id| id == device_id) {
                    let data: Vec<u8> = spec["data"]
                        .as_array()
                        .expect("data")
                        .iter()
                        .map(|value| value.as_u64().expect("byte") as u8)
                        .collect();
                    let time_stamp = decode_tagged_number(&spec["timeStamp"]);
                    bridge.handle_midi_message(&data, time_stamp, now_ms, device_id);
                }
            }
            "unsubscribe" => {
                let subscript = arg(0).as_u64().expect("subscription index") as usize;
                if let Some(&id) = subscription_ids.get(subscript) {
                    match subscript {
                        0 => {
                            bridge.unsubscribe_state(id);
                        }
                        1 => {
                            bridge.unsubscribe_pad(id);
                        }
                        _ => {
                            bridge.unsubscribe_learn(id);
                        }
                    }
                }
            }
            "snapshot" => {
                let mut map = Map::new();
                map.insert(
                    "state".to_owned(),
                    serde_json::to_value(bridge.get_state()).expect("state value"),
                );
                map.insert(
                    "bound".to_owned(),
                    Value::Array(
                        bridge
                            .bound_input_ids()
                            .into_iter()
                            .map(Value::String)
                            .collect(),
                    ),
                );
                result = Value::Object(map);
            }
            "dispose" => {
                bridge.dispose();
                access_attached = false;
            }
            "state" => {
                result = serde_json::to_value(bridge.get_state()).expect("state value");
            }
            other => panic!("{name}: unknown bridge op {other}"),
        }

        if step["recorded"].as_bool().unwrap_or(true) {
            assert_eq!(
                compact(&result),
                compact(&step["result"]),
                "{name} step {index} ({op}): result mismatch"
            );
        }
        let events = &step["events"];
        let state_slice: Vec<Value> = state_log.borrow()[before.0..].to_vec();
        let pad_slice: Vec<Value> = pad_log.borrow()[before.1..].to_vec();
        let learn_slice: Vec<Value> = learn_log.borrow()[before.2..].to_vec();
        assert_eq!(
            compact(&Value::Array(state_slice)),
            compact(&events["state"]),
            "{name} step {index} ({op}): state listener events"
        );
        assert_eq!(
            compact(&Value::Array(pad_slice)),
            compact(&events["pad"]),
            "{name} step {index} ({op}): pad listener events"
        );
        assert_eq!(
            compact(&Value::Array(learn_slice)),
            compact(&events["learn"]),
            "{name} step {index} ({op}): learn listener events"
        );
    }
}

#[test]
fn midi_bridge_scenarios_match_typescript_oracle() {
    let root = read_fixture("midi_bridge.json");
    let scenarios = root["scenarios"].as_array().expect("scenarios");
    assert!(scenarios.len() >= 9);
    for scenario in scenarios {
        run_bridge_scenario(scenario);
    }
}

#[allow(dead_code)]
fn _assert_json_macro() -> Value {
    json!({})
}
