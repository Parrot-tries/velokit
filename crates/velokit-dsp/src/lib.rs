//! VeloKit DSP core.
//!
//! Mirrors the TypeScript Chart v1 contract, validates charts, converts Standard MIDI Files
//! into charts using the General MIDI percussion map, and provides an experimental local
//! onset detector. The same functions compile natively for tests and to WebAssembly through
//! `wasm-bindgen`.

pub mod midi;
pub mod onset;
pub mod schema;
pub mod validate;
pub mod wasm;

pub use midi::{midi_to_chart, MidiError};
pub use onset::{
    detect_onsets, quantize_onsets, transcribe_to_json, OnsetCandidate, OnsetDetection,
    OnsetOptions,
};
pub use schema::{
    AudioMode, Chart, ChartAudio, ChartNote, ChartTempo, Difficulty, DrumPad, Hand, TempoChange,
    SCHEMA_VERSION,
};
pub use validate::{
    validate_chart, validate_json, validation_report, ValidationError, ValidationIssue,
    ValidationReport,
};

/// The crate version, mirrored from the workspace manifest.
pub const CRATE_VERSION: &str = env!("CARGO_PKG_VERSION");
