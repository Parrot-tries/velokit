//! VeloKit's native and WebAssembly boundary.
//!
//! All domain behavior now lives in `velokit-core`; this crate only re-exports that single
//! source of truth and exposes the `wasm-bindgen` JSON envelope API used by the web client.

pub use velokit_core::*;

pub mod wasm;

#[cfg(target_arch = "wasm32")]
mod wasm_storage;
#[cfg(target_arch = "wasm32")]
pub use wasm_storage::WasmVeloKitStorage;

/// Compatibility aliases for the original DSP crate module layout.
pub mod midi {
    pub use velokit_core::midi_file::{
        import_midi, parse_midi_file, MidiImportError, MidiImportErrorCode,
    };
    pub type MidiError = MidiImportError;

    pub fn midi_to_chart(
        bytes: &[u8],
        title: &str,
    ) -> Result<velokit_core::schema::Chart, MidiError> {
        import_midi(bytes, title)
    }
}

pub mod onset {
    pub use velokit_core::auto_chart::{
        run_fallback_analysis, run_fallback_analysis_with_progress, AutoChartEngine,
        AutoChartInput, AutoChartOnset, AutoChartResult, EXPERIMENTAL_WARNING,
    };
}

/// The crate version, mirrored from the workspace manifest.
pub const CRATE_VERSION: &str = env!("CARGO_PKG_VERSION");
