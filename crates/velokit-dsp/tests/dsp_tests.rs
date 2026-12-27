use velokit_dsp::midi::{midi_to_chart, MidiError};
use velokit_dsp::onset::{
    detect_onsets, quantize_onsets, transcribe_to_json, OnsetCandidate, OnsetOptions,
};
use velokit_dsp::schema::{
    default_kit_mapping, default_midi_mapping, AudioMode, Chart, ChartAudio, ChartNote, ChartTempo,
    Difficulty, DrumPad, Hand, TempoChange, SCHEMA_VERSION,
};
use velokit_dsp::validate::{validate_chart, validate_json, ValidationReport};
use velokit_dsp::wasm::{detect_onsets_json, midi_to_chart_json, validate_chart_json};

fn sample_chart() -> Chart {
    Chart {
        schema_version: SCHEMA_VERSION,
        id: "unit-test-groove".to_owned(),
        title: "Unit Test Groove".to_owned(),
        artist: "VeloKit Tests".to_owned(),
        license: "CC0-1.0".to_owned(),
        difficulty: Difficulty::Beginner,
        audio: ChartAudio {
            mode: AudioMode::Synth,
            url: None,
            duration_sec: 10.0,
            offset_ms: 0.0,
        },
        tempo: ChartTempo {
            bpm: 120.0,
            time_signature: [4, 4],
            beats: vec![],
        },
        kit_mapping: default_kit_mapping(),
        midi_mapping: default_midi_mapping(),
        notes: vec![
            ChartNote {
                id: "n1".to_owned(),
                time_sec: 0.5,
                pad: DrumPad::Kick,
                hand: Hand::Any,
                velocity: 0.9,
                accent: Some(true),
            },
            ChartNote {
                id: "n2".to_owned(),
                time_sec: 1.0,
                pad: DrumPad::Snare,
                hand: Hand::L,
                velocity: 0.8,
                accent: None,
            },
            ChartNote {
                id: "n3".to_owned(),
                time_sec: 1.0,
                pad: DrumPad::HihatClosed,
                hand: Hand::R,
                velocity: 0.5,
                accent: None,
            },
        ],
    }
}

#[test]
fn valid_chart_has_no_issues() {
    let chart = sample_chart();
    assert!(validate_chart(&chart).is_empty());
}

#[test]
fn duplicate_note_ids_are_reported() {
    let mut chart = sample_chart();
    chart.notes.push(ChartNote {
        id: "n1".to_owned(),
        time_sec: 2.0,
        pad: DrumPad::Ride,
        hand: Hand::R,
        velocity: 0.5,
        accent: None,
    });
    let issues = validate_chart(&chart);
    assert!(issues.iter().any(|issue| issue.code == "DUPLICATE_NOTE_ID"));
}

#[test]
fn same_pad_overlap_is_reported_but_stacked_pads_are_allowed() {
    let mut chart = sample_chart();
    chart.notes.push(ChartNote {
        id: "n4".to_owned(),
        time_sec: 1.004,
        pad: DrumPad::Snare,
        hand: Hand::L,
        velocity: 0.4,
        accent: None,
    });
    let issues = validate_chart(&chart);
    assert!(issues.iter().any(|issue| issue.code == "NOTE_OVERLAP"));

    let clean = sample_chart();
    // n2 and n3 share timeSec 1.0 on different pads and are valid.
    assert!(validate_chart(&clean).is_empty());
}

#[test]
fn structural_invariants_are_checked() {
    let mut chart = sample_chart();
    chart.schema_version = 2;
    chart.tempo.bpm = 900.0;
    chart.audio.duration_sec = 0.1;
    chart.kit_mapping.remove(&DrumPad::Ride);
    let codes: Vec<String> = validate_chart(&chart)
        .into_iter()
        .map(|issue| issue.code)
        .collect();
    assert!(codes
        .iter()
        .any(|code| code == "UNSUPPORTED_SCHEMA_VERSION"));
    assert!(codes.iter().any(|code| code == "BPM_RANGE"));
    assert!(codes.iter().any(|code| code == "DURATION_RANGE"));
    assert!(codes.iter().any(|code| code == "MISSING_KIT_MAPPING"));
}

#[test]
fn url_mode_requires_a_url() {
    let mut chart = sample_chart();
    chart.audio.mode = AudioMode::Url;
    let issues = validate_chart(&chart);
    assert!(issues.iter().any(|issue| issue.code == "MISSING_AUDIO_URL"));
}

#[test]
fn tempo_changes_must_be_sorted_and_in_range() {
    let mut chart = sample_chart();
    chart.tempo.beats = vec![
        TempoChange {
            time_sec: 4.0,
            bpm: 140.0,
        },
        TempoChange {
            time_sec: 2.0,
            bpm: 130.0,
        },
    ];
    let issues = validate_chart(&chart);
    assert!(issues.iter().any(|issue| issue.code == "UNSORTED_TEMPO"));
}

#[test]
fn serde_round_trip_matches_typescript_field_names() {
    let chart = sample_chart();
    let json = serde_json::to_string(&chart).expect("chart serializes");
    let value: serde_json::Value = serde_json::from_str(&json).expect("valid JSON");
    assert_eq!(value["schemaVersion"], 1);
    assert_eq!(value["audio"]["durationSec"], 10.0);
    assert_eq!(value["tempo"]["timeSignature"][0], 4);
    assert_eq!(value["midiMapping"]["36"], "kick");
    assert_eq!(value["notes"][0]["hand"], "ANY");
    assert_eq!(value["notes"][1]["hand"], "L");
    let parsed: Chart = serde_json::from_str(&json).expect("round trip parses");
    assert_eq!(parsed, chart);
}

#[test]
fn validate_json_separates_parse_errors_from_invalid_charts() {
    assert!(validate_json("{not json").is_err());
    let mut chart = sample_chart();
    chart.tempo.bpm = 5.0;
    let json = serde_json::to_string(&chart).expect("serializes");
    let report: ValidationReport = validate_json(&json).expect("parses");
    assert!(!report.valid);
    assert!(!report.errors.is_empty());
}

#[test]
fn wasm_validate_export_returns_envelopes() {
    let json = serde_json::to_string(&sample_chart()).expect("serializes");
    let response = validate_chart_json(&json);
    let value: serde_json::Value = serde_json::from_str(&response).expect("valid envelope");
    assert_eq!(value["ok"], true);
    assert_eq!(value["data"]["valid"], true);

    let broken: serde_json::Value =
        serde_json::from_str(&validate_chart_json("{")).expect("valid envelope");
    assert_eq!(broken["ok"], false);
    assert_eq!(broken["error"]["code"], "INVALID_JSON");
}

fn encode_vlq(mut value: u32) -> Vec<u8> {
    let mut bytes = vec![0u8; 4];
    let mut index = 4usize;
    loop {
        index -= 1;
        if let Some(slot) = bytes.get_mut(index) {
            *slot = (value & 0x7F) as u8;
        }
        value >>= 7;
        if value == 0 {
            break;
        }
    }
    for byte in bytes.iter_mut().skip(index) {
        *byte |= 0x80;
    }
    if let Some(last) = bytes.last_mut() {
        *last &= 0x7F;
    }
    bytes.split_off(index)
}

fn smf(format: u16, division: u16, tracks: &[Vec<u8>]) -> Vec<u8> {
    let mut bytes = Vec::new();
    bytes.extend_from_slice(b"MThd");
    bytes.extend_from_slice(&6u32.to_be_bytes());
    bytes.extend_from_slice(&format.to_be_bytes());
    bytes.extend_from_slice(&(tracks.len() as u16).to_be_bytes());
    bytes.extend_from_slice(&division.to_be_bytes());
    for track in tracks {
        bytes.extend_from_slice(b"MTrk");
        bytes.extend_from_slice(&(track.len() as u32).to_be_bytes());
        bytes.extend_from_slice(track);
    }
    bytes
}

fn push_event(track: &mut Vec<u8>, delta: u32, payload: &[u8]) {
    track.extend_from_slice(&encode_vlq(delta));
    track.extend_from_slice(payload);
}

fn end_of_track(track: &mut Vec<u8>) {
    push_event(track, 0, &[0xFF, 0x2F, 0x00]);
}

#[test]
fn midi_format_zero_parses_channel_ten_percussion() {
    let mut track = Vec::new();
    push_event(&mut track, 0, &[0xFF, 0x51, 0x03, 0x07, 0xA1, 0x20]);
    push_event(&mut track, 0, &[0x99, 36, 100]);
    push_event(&mut track, 240, &[0x89, 36, 0]);
    push_event(&mut track, 240, &[0x99, 38, 127]);
    push_event(&mut track, 240, &[0x89, 38, 0]);
    end_of_track(&mut track);

    let file = smf(0, 480, &[track]);
    let chart = midi_to_chart(&file, "Pocket Test").expect("valid MIDI");
    assert_eq!(chart.schema_version, 1);
    assert_eq!(chart.tempo.bpm, 120.0);
    assert_eq!(chart.notes.len(), 2);
    assert_eq!(chart.notes[0].time_sec, 0.0);
    assert_eq!(chart.notes[0].pad, DrumPad::Kick);
    assert!((chart.notes[0].velocity - 0.787).abs() < 1e-6);
    assert_eq!(chart.notes[1].time_sec, 0.5);
    assert_eq!(chart.notes[1].pad, DrumPad::Snare);
    assert_eq!(chart.notes[1].accent, Some(true));
    assert!(validate_chart(&chart).is_empty());
}

#[test]
fn midi_running_status_and_velocity_zero_note_off_are_supported() {
    let mut track = Vec::new();
    push_event(&mut track, 0, &[0x99, 36, 100]);
    push_event(&mut track, 240, &[36, 0]);
    push_event(&mut track, 240, &[38, 112]);
    push_event(&mut track, 240, &[38, 0]);
    end_of_track(&mut track);

    let chart = midi_to_chart(&smf(0, 480, &[track]), "Running Status").expect("valid MIDI");
    assert_eq!(chart.notes.len(), 2);
    assert_eq!(chart.notes[0].pad, DrumPad::Kick);
    assert_eq!(chart.notes[1].pad, DrumPad::Snare);
    assert!((chart.notes[1].time_sec - 0.5).abs() < 1e-9);
    assert_eq!(chart.notes[1].accent, Some(true));
}

#[test]
fn midi_format_one_merges_tempo_map_tracks_and_time_signature() {
    let mut conductor = Vec::new();
    push_event(&mut conductor, 0, &[0xFF, 0x51, 0x03, 0x07, 0xA1, 0x20]);
    push_event(
        &mut conductor,
        0,
        &[0xFF, 0x58, 0x04, 0x06, 0x03, 0x18, 0x08],
    );
    push_event(&mut conductor, 480, &[0xFF, 0x51, 0x03, 0x03, 0xD0, 0x90]);
    end_of_track(&mut conductor);

    let mut drums = Vec::new();
    push_event(&mut drums, 0, &[0x99, 36, 100]);
    push_event(&mut drums, 0, &[0x99, 37, 90]); // GM side stick: unmapped, ignored
    push_event(&mut drums, 0, &[0x90, 36, 90]); // channel 1: ignored
    push_event(&mut drums, 240, &[0x89, 36, 0]);
    push_event(&mut drums, 0, &[0x80, 36, 0]);
    push_event(&mut drums, 240, &[0x99, 38, 100]);
    push_event(&mut drums, 240, &[0x89, 38, 0]);
    push_event(&mut drums, 240, &[0x99, 51, 64]);
    push_event(&mut drums, 240, &[0x89, 51, 0]);
    end_of_track(&mut drums);

    let chart = midi_to_chart(&smf(1, 480, &[conductor, drums]), "Format One")
        .expect("valid format 1 MIDI");
    assert_eq!(chart.tempo.time_signature, [6, 8]);
    assert_eq!(chart.tempo.bpm, 120.0);
    assert_eq!(
        chart.tempo.beats,
        vec![TempoChange {
            time_sec: 0.5,
            bpm: 240.0,
        }]
    );
    assert_eq!(chart.notes.len(), 3);
    assert_eq!(chart.notes[0].pad, DrumPad::Kick);
    assert_eq!(chart.notes[1].pad, DrumPad::Snare);
    assert!((chart.notes[1].time_sec - 0.5).abs() < 1e-9);
    assert_eq!(chart.notes[2].pad, DrumPad::Ride);
    assert!((chart.notes[2].time_sec - 0.75).abs() < 1e-9);
    assert!(validate_chart(&chart).is_empty());
}

#[test]
fn midi_duplicate_same_pad_hits_inside_twelve_ms_are_coalesced() {
    let mut track = Vec::new();
    push_event(&mut track, 0, &[0x99, 36, 100]);
    push_event(&mut track, 1, &[0x89, 36, 0]);
    push_event(&mut track, 2, &[0x99, 36, 80]);
    push_event(&mut track, 1, &[0x89, 36, 0]);
    end_of_track(&mut track);

    let chart = midi_to_chart(&smf(0, 480, &[track]), "Flams").expect("valid MIDI");
    assert_eq!(chart.notes.len(), 1);
}

#[test]
fn midi_rejects_malformed_inputs_with_typed_errors() {
    assert_eq!(midi_to_chart(&[0, 1, 2], "x"), Err(MidiError::TooShort));
    let mut bad_header = smf(0, 480, &[]);
    bad_header[0] = b'X';
    assert!(matches!(
        midi_to_chart(&bad_header, "x"),
        Err(MidiError::InvalidHeader(_))
    ));

    let mut format_two = smf(2, 480, &[]);
    format_two[8] = 0;
    format_two[9] = 2;
    assert_eq!(
        midi_to_chart(&format_two, "x"),
        Err(MidiError::UnsupportedFormat(2))
    );

    let mut smpte = smf(0, 0xE728, &[]);
    smpte[12] = 0xE7;
    smpte[13] = 0x28;
    assert!(matches!(
        midi_to_chart(&smpte, "x"),
        Err(MidiError::UnsupportedDivision(_))
    ));

    let truncated = smf(0, 480, &[vec![0x00, 0x90]]);
    assert!(matches!(
        midi_to_chart(&truncated, "x"),
        Err(MidiError::TruncatedTrack(0) | MidiError::InvalidDataByte)
    ));

    let mut no_drums = Vec::new();
    push_event(&mut no_drums, 0, &[0x90, 36, 100]); // channel 1 only
    end_of_track(&mut no_drums);
    assert_eq!(
        midi_to_chart(&smf(0, 480, &[no_drums]), "x"),
        Err(MidiError::NoPercussionNotes)
    );
}

#[test]
fn wasm_midi_export_returns_structured_envelopes() {
    let mut track = Vec::new();
    push_event(&mut track, 0, &[0x99, 36, 100]);
    push_event(&mut track, 240, &[0x89, 36, 0]);
    end_of_track(&mut track);
    let file = smf(0, 480, &[track]);
    let ok: serde_json::Value =
        serde_json::from_str(&midi_to_chart_json(&file, "Test")).expect("valid JSON");
    assert_eq!(ok["ok"], true);
    assert_eq!(ok["data"]["notes"][0]["pad"], "kick");

    let bad: serde_json::Value =
        serde_json::from_str(&midi_to_chart_json(&[1, 2, 3], "Test")).expect("valid JSON");
    assert_eq!(bad["ok"], false);
    assert_eq!(bad["error"]["code"], "MIDI_PARSE_ERROR");
}

#[test]
fn quantization_snaps_to_grid_and_keeps_strongest_collision() {
    let candidates = vec![
        OnsetCandidate {
            time_sec: 0.49,
            pad: DrumPad::Kick,
            velocity: 0.6,
            strength: 0.4,
        },
        OnsetCandidate {
            time_sec: 0.51,
            pad: DrumPad::Kick,
            velocity: 0.9,
            strength: 0.9,
        },
        OnsetCandidate {
            time_sec: 0.50,
            pad: DrumPad::Snare,
            velocity: 0.7,
            strength: 0.7,
        },
    ];
    let snapped = quantize_onsets(&candidates, 120.0, 4);
    assert_eq!(snapped.len(), 2);
    let kick = snapped
        .iter()
        .find(|candidate| candidate.pad == DrumPad::Kick)
        .expect("kick present");
    assert_eq!(kick.time_sec, 0.5);
    assert_eq!(kick.velocity, 0.9);
    let snare = snapped
        .iter()
        .find(|candidate| candidate.pad == DrumPad::Snare)
        .expect("snare present");
    assert!((snare.time_sec - 0.5).abs() < 1e-9);
}

fn lcg_next(state: &mut u64) -> f32 {
    *state = state
        .wrapping_mul(6_364_136_223_846_793_005)
        .wrapping_add(1);
    let top = (*state >> 33) as u32;
    (top as f32 / u32::MAX as f32) * 2.0 - 1.0
}

struct BurstShape {
    highpass_passes: usize,
    decay: f32,
    tone_hz: f32,
}

fn add_noise_burst(
    buffer: &mut [f32],
    sample_rate: u32,
    start_sec: f32,
    duration_sec: f32,
    shape: &BurstShape,
    gain: f32,
) {
    let start = (start_sec * sample_rate as f32) as usize;
    let length = (duration_sec * sample_rate as f32) as usize;
    let mut state = 0x1234_5678_9ABC_DEF0u64 ^ (start_sec.to_bits() as u64);
    let mut history = [0.0f32; 4];
    for index in 0..length {
        let t = index as f32 / sample_rate as f32;
        let noise = lcg_next(&mut state);
        history.rotate_right(1);
        history[0] = noise;
        let filtered = match shape.highpass_passes {
            0 => noise,
            1 => noise - history[1],
            _ => noise - 2.0 * history[1] + history[2],
        };
        let tone = if shape.tone_hz > 0.0 {
            (2.0 * std::f32::consts::PI * shape.tone_hz * t).sin()
        } else {
            0.0
        };
        let decay = shape.decay;
        let envelope = (-t * decay).exp();
        if let Some(slot) = buffer.get_mut(start + index) {
            *slot += gain * envelope * (filtered * 0.75 + tone * 0.45);
        }
    }
}

fn synthetic_drum_bar(sample_rate: u32) -> Vec<f32> {
    let duration = 3.0f32;
    let mut buffer = vec![0.0f32; (duration * sample_rate as f32) as usize];

    // Kick at 0.50 s: pitch-dropping sine around 55 Hz.
    let start = (0.5 * sample_rate as f32) as usize;
    for index in 0..((0.35 * sample_rate as f32) as usize) {
        let t = index as f32 / sample_rate as f32;
        let phase =
            2.0 * std::f32::consts::PI * (48.0 * t + 70.0 * (1.0 - (-t * 28.0).exp()) / 28.0);
        if let Some(slot) = buffer.get_mut(start + index) {
            *slot += 0.95 * (-t * 13.0).exp() * phase.sin();
        }
    }

    // Snare at 1.25 s: mid-band noise plus a 190 Hz body tone.
    add_noise_burst(
        &mut buffer,
        sample_rate,
        1.25,
        0.28,
        &BurstShape {
            highpass_passes: 1,
            decay: 26.0,
            tone_hz: 190.0,
        },
        0.7,
    );

    // Closed hi-hat at 2.00 s: strongly high-passed noise burst.
    add_noise_burst(
        &mut buffer,
        sample_rate,
        2.0,
        0.16,
        &BurstShape {
            highpass_passes: 2,
            decay: 55.0,
            tone_hz: 0.0,
        },
        0.9,
    );

    buffer
}

#[test]
fn onset_detector_finds_three_synthetic_hits_and_classifies_them() {
    let sample_rate = 44_100u32;
    let samples = synthetic_drum_bar(sample_rate);
    let detection = detect_onsets(&samples, sample_rate, 120.0, 4, OnsetOptions::default());

    assert!(detection.experimental);
    assert!(detection.warning.contains("Experimental"));
    assert_eq!(detection.estimated_bpm, Some(120.0));
    assert!(detection.onsets.len() >= 3, "found {:?}", detection.onsets);

    let nearest = |target: f64| {
        detection
            .onsets
            .iter()
            .min_by(|a, b| {
                (a.time_sec - target)
                    .abs()
                    .total_cmp(&(b.time_sec - target).abs())
            })
            .filter(|candidate| (candidate.time_sec - target).abs() < 0.05)
    };

    let kick = nearest(0.5).expect("kick onset near 0.5 s");
    let snare = nearest(1.25).expect("snare onset near 1.25 s");
    let hat = nearest(2.0).expect("hi-hat onset near 2.0 s");
    assert_eq!(kick.pad, DrumPad::Kick, "kick was {:?}", kick);
    assert_eq!(snare.pad, DrumPad::Snare, "snare was {:?}", snare);
    assert_eq!(hat.pad, DrumPad::HihatClosed, "hat was {:?}", hat);
    assert!(kick.velocity >= 0.38 && kick.velocity <= 1.0);
}

#[test]
fn onset_detector_rejects_tonal_notes_without_drums() {
    let sample_rate = 44_100u32;
    let mut samples = vec![0.0f32; (3.0 * sample_rate as f32) as usize];
    let notes = [220.0f32, 277.18, 329.63, 440.0, 329.63, 277.18, 220.0];
    for (index, frequency) in notes.iter().enumerate() {
        let start = ((0.2 + index as f32 * 0.35) * sample_rate as f32) as usize;
        let length = (0.32 * sample_rate as f32) as usize;
        for offset in 0..length {
            let t = offset as f32 / sample_rate as f32;
            let envelope = (1.0 - (-t * 220.0).exp()) * (-t * 3.0).exp();
            let tone: f32 = (1..=6)
                .map(|harmonic| {
                    let partial = 2.0 * std::f32::consts::PI * frequency * harmonic as f32 * t;
                    partial.sin() / harmonic as f32
                })
                .sum();
            if let Some(slot) = samples.get_mut(start + offset) {
                *slot += 0.25 * envelope * tone;
            }
        }
    }
    let detection = detect_onsets(&samples, sample_rate, 0.0, 4, OnsetOptions::default());
    // Seven tonal notes used to produce seven chart hits; the percussion gate may leave
    // at most a stray edge transient, never a drum pattern.
    assert!(
        detection.onsets.len() <= 1,
        "tonal notes must not be charted as drums: {:?}",
        detection.onsets
    );
}

#[test]
fn onset_detection_handles_empty_audio_and_auto_bpm() {
    let empty = detect_onsets(&[], 44_100, 0.0, 4, OnsetOptions::default());
    assert!(empty.onsets.is_empty());

    let sample_rate = 44_100u32;
    let samples = synthetic_drum_bar(sample_rate);
    let unquantized = detect_onsets(&samples, sample_rate, 0.0, 0, OnsetOptions::default());
    assert!(unquantized
        .onsets
        .iter()
        .any(|onset| { (onset.time_sec - 0.5).abs() < 0.05 && onset.pad == DrumPad::Kick }));
}

#[test]
fn wasm_onset_export_validates_arguments() {
    let bad: serde_json::Value =
        serde_json::from_str(&detect_onsets_json(&[], 44_100, 120.0, 4)).expect("valid JSON");
    assert_eq!(bad["ok"], false);
    assert_eq!(bad["error"]["code"], "EMPTY_AUDIO");

    let bad_rate: serde_json::Value =
        serde_json::from_str(&transcribe_to_json(&[0.0; 100], 100, 120.0, 4)).expect("valid JSON");
    assert_eq!(bad_rate["ok"], false);
    assert_eq!(bad_rate["error"]["code"], "INVALID_SAMPLE_RATE");

    let samples = synthetic_drum_bar(44_100);
    let ok: serde_json::Value =
        serde_json::from_str(&detect_onsets_json(&samples, 44_100, 120.0, 4)).expect("valid JSON");
    assert_eq!(ok["ok"], true);
    assert_eq!(ok["data"]["experimental"], true);
    assert!(ok["data"]["onsets"].is_array());
}
