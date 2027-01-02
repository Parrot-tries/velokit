use serde_json::Value;
use std::fs;
use std::path::PathBuf;
use velokit_core::midi_file::parse_midi_file;
use velokit_core::validators::js_json_compact;

fn fixture_path() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("..")
        .join("..")
        .join("tools")
        .join("parity")
        .join("fixtures")
        .join("midi_import.json")
}

fn decode_hex(text: &str) -> Vec<u8> {
    assert!(text.len().is_multiple_of(2), "hex length must be even");
    (0..text.len())
        .step_by(2)
        .map(|index| u8::from_str_radix(&text[index..index + 2], 16).expect("hex byte"))
        .collect()
}

#[test]
fn midi_import_matches_typescript_oracle() {
    let text = fs::read_to_string(fixture_path()).expect("midi fixture");
    let root: Value = serde_json::from_str(&text).expect("fixture json");
    let cases = root["cases"].as_array().expect("cases");
    assert!(cases.len() >= 50, "expected broad MIDI coverage");
    let mut ok_count = 0usize;
    let mut error_count = 0usize;

    for case in cases {
        let name = case["name"].as_str().expect("case name");
        let title = case["title"].as_str().expect("case title");
        let bytes = decode_hex(case["hex"].as_str().expect("hex"));
        let expected = &case["expected"];
        let actual = parse_midi_file(&bytes, title);
        if expected["ok"].as_bool().expect("ok flag") {
            let chart = actual.unwrap_or_else(|error| {
                panic!(
                    "{name}: expected success, got {} ({})",
                    error.code.as_str(),
                    error.message
                )
            });
            let actual_text = js_json_compact(&serde_json::to_value(&chart).expect("chart value"));
            let expected_text = js_json_compact(&expected["chart"]);
            assert_eq!(actual_text, expected_text, "{name}: chart mismatch");
            ok_count += 1;
        } else {
            let error = match actual {
                Ok(_) => panic!("{name}: expected failure"),
                Err(error) => error,
            };
            assert_eq!(
                error.code.as_str(),
                expected["code"].as_str().expect("code"),
                "{name}: error code"
            );
            assert_eq!(
                error.message,
                expected["message"].as_str().expect("message"),
                "{name}: error message"
            );
            error_count += 1;
        }
    }
    assert!(ok_count >= 20, "expected success cases: {ok_count}");
    assert!(error_count >= 20, "expected error cases: {error_count}");
}
