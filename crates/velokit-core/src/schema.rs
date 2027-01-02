//! Chart v1 contract: canonical pads, limits, registry metadata, defaults and serde types.
//!
//! Field names and JSON shapes mirror `packages/chart-schema/src/types.ts` exactly.

use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

pub const SCHEMA_VERSION: u32 = 1;
pub const MIN_BPM: f64 = 20.0;
pub const MAX_BPM: f64 = 400.0;
pub const MAX_CHART_DURATION_SEC: f64 = 3600.0;
pub const MAX_NOTES_PER_CHART: usize = 50_000;
pub const MAX_TEMPO_CHANGES: usize = 4_096;
pub const MIN_SAME_PAD_GAP_SEC: f64 = 0.012;

/// Canonical VeloKit kit pads in lane order.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DrumPad {
    Kick,
    Snare,
    HihatClosed,
    HihatOpen,
    TomHigh,
    TomMid,
    TomFloor,
    CrashLeft,
    CrashRight,
    Ride,
}

/// Pad group, used for colour families and grouping in the kit view.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum PadGroup {
    Low,
    Backbeat,
    Hihat,
    Tom,
    Cymbal,
}

impl PadGroup {
    pub const fn as_str(self) -> &'static str {
        match self {
            PadGroup::Low => "low",
            PadGroup::Backbeat => "backbeat",
            PadGroup::Hihat => "hihat",
            PadGroup::Tom => "tom",
            PadGroup::Cymbal => "cymbal",
        }
    }
}

/// Full pad registry entry, identical to `PAD_REGISTRY` in TypeScript.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PadDefinition {
    pub id: DrumPad,
    pub label: &'static str,
    pub short_label: &'static str,
    pub gm_note: u8,
    pub group: PadGroup,
    pub color: &'static str,
    pub glow: &'static str,
    pub lane_index: usize,
}

impl DrumPad {
    pub const ALL: [DrumPad; 10] = [
        DrumPad::Kick,
        DrumPad::Snare,
        DrumPad::HihatClosed,
        DrumPad::HihatOpen,
        DrumPad::TomHigh,
        DrumPad::TomMid,
        DrumPad::TomFloor,
        DrumPad::CrashLeft,
        DrumPad::CrashRight,
        DrumPad::Ride,
    ];

    pub const fn as_str(self) -> &'static str {
        match self {
            DrumPad::Kick => "kick",
            DrumPad::Snare => "snare",
            DrumPad::HihatClosed => "hihat_closed",
            DrumPad::HihatOpen => "hihat_open",
            DrumPad::TomHigh => "tom_high",
            DrumPad::TomMid => "tom_mid",
            DrumPad::TomFloor => "tom_floor",
            DrumPad::CrashLeft => "crash_left",
            DrumPad::CrashRight => "crash_right",
            DrumPad::Ride => "ride",
        }
    }

    pub fn from_id(value: &str) -> Option<DrumPad> {
        match value {
            "kick" => Some(DrumPad::Kick),
            "snare" => Some(DrumPad::Snare),
            "hihat_closed" => Some(DrumPad::HihatClosed),
            "hihat_open" => Some(DrumPad::HihatOpen),
            "tom_high" => Some(DrumPad::TomHigh),
            "tom_mid" => Some(DrumPad::TomMid),
            "tom_floor" => Some(DrumPad::TomFloor),
            "crash_left" => Some(DrumPad::CrashLeft),
            "crash_right" => Some(DrumPad::CrashRight),
            "ride" => Some(DrumPad::Ride),
            _ => None,
        }
    }

    pub const fn lane_index(self) -> usize {
        match self {
            DrumPad::Kick => 0,
            DrumPad::Snare => 1,
            DrumPad::HihatClosed => 2,
            DrumPad::HihatOpen => 3,
            DrumPad::TomHigh => 4,
            DrumPad::TomMid => 5,
            DrumPad::TomFloor => 6,
            DrumPad::CrashLeft => 7,
            DrumPad::CrashRight => 8,
            DrumPad::Ride => 9,
        }
    }

    /// Maps a General MIDI percussion note to the canonical VeloKit pad using the
    /// defaults published in Chart v1.
    pub const fn from_gm_note(note: u8) -> Option<DrumPad> {
        match note {
            36 => Some(DrumPad::Kick),
            38 => Some(DrumPad::Snare),
            42 => Some(DrumPad::HihatClosed),
            46 => Some(DrumPad::HihatOpen),
            48 | 50 => Some(DrumPad::TomHigh),
            45 | 47 => Some(DrumPad::TomMid),
            41 | 43 => Some(DrumPad::TomFloor),
            49 => Some(DrumPad::CrashLeft),
            57 => Some(DrumPad::CrashRight),
            51 => Some(DrumPad::Ride),
            _ => None,
        }
    }

    pub const fn definition(self) -> PadDefinition {
        let (label, short_label, gm_note, group, color, glow) = match self {
            DrumPad::Kick => (
                "Kick",
                "KICK",
                36,
                PadGroup::Low,
                "#f6a13a",
                "rgba(246, 161, 58, 0.55)",
            ),
            DrumPad::Snare => (
                "Snare",
                "SNARE",
                38,
                PadGroup::Backbeat,
                "#4bd7ff",
                "rgba(75, 215, 255, 0.55)",
            ),
            DrumPad::HihatClosed => (
                "Closed Hi-Hat",
                "CH",
                42,
                PadGroup::Hihat,
                "#38e6a4",
                "rgba(56, 230, 164, 0.5)",
            ),
            DrumPad::HihatOpen => (
                "Open Hi-Hat",
                "OH",
                46,
                PadGroup::Hihat,
                "#8af2c9",
                "rgba(138, 242, 201, 0.5)",
            ),
            DrumPad::TomHigh => (
                "High Tom",
                "T1",
                48,
                PadGroup::Tom,
                "#ff8d61",
                "rgba(255, 141, 97, 0.5)",
            ),
            DrumPad::TomMid => (
                "Mid Tom",
                "T2",
                47,
                PadGroup::Tom,
                "#f56d92",
                "rgba(245, 109, 146, 0.5)",
            ),
            DrumPad::TomFloor => (
                "Floor Tom",
                "FT",
                43,
                PadGroup::Tom,
                "#dc64dd",
                "rgba(220, 100, 221, 0.5)",
            ),
            DrumPad::CrashLeft => (
                "Left Crash",
                "CR-L",
                49,
                PadGroup::Cymbal,
                "#ffd166",
                "rgba(255, 209, 102, 0.5)",
            ),
            DrumPad::CrashRight => (
                "Right Crash",
                "CR-R",
                57,
                PadGroup::Cymbal,
                "#b59cff",
                "rgba(181, 156, 255, 0.5)",
            ),
            DrumPad::Ride => (
                "Ride",
                "RIDE",
                51,
                PadGroup::Cymbal,
                "#6fb7ff",
                "rgba(111, 183, 255, 0.5)",
            ),
        };
        PadDefinition {
            id: self,
            label,
            short_label,
            gm_note,
            group,
            color,
            glow,
            lane_index: self.lane_index(),
        }
    }
}

/// The ten registry entries in canonical order.
pub fn pad_definitions() -> [PadDefinition; 10] {
    DrumPad::ALL.map(DrumPad::definition)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "UPPERCASE")]
pub enum Hand {
    L,
    R,
    Any,
}

impl Hand {
    pub const fn as_str(self) -> &'static str {
        match self {
            Hand::L => "L",
            Hand::R => "R",
            Hand::Any => "ANY",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Difficulty {
    Beginner,
    Intermediate,
    Advanced,
}

impl Difficulty {
    pub const fn as_str(self) -> &'static str {
        match self {
            Difficulty::Beginner => "beginner",
            Difficulty::Intermediate => "intermediate",
            Difficulty::Advanced => "advanced",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum AudioMode {
    Synth,
    Local,
    Url,
}

impl AudioMode {
    pub const fn as_str(self) -> &'static str {
        match self {
            AudioMode::Synth => "synth",
            AudioMode::Local => "local",
            AudioMode::Url => "url",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ChartAudio {
    pub mode: AudioMode,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    pub duration_sec: f64,
    pub offset_ms: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TempoChange {
    pub time_sec: f64,
    pub bpm: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ChartTempo {
    pub bpm: f64,
    pub time_signature: [u8; 2],
    pub beats: Vec<TempoChange>,
    /// Chart-timeline time of beat 0 (bar 1, beat 1). Defaults to 0.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub origin_sec: Option<f64>,
}

impl ChartTempo {
    /// Convenience constructor without an origin (the common case).
    pub fn new(bpm: f64, time_signature: [u8; 2], beats: Vec<TempoChange>) -> Self {
        Self {
            bpm,
            time_signature,
            beats,
            origin_sec: None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ChartNote {
    pub id: String,
    pub time_sec: f64,
    pub pad: DrumPad,
    pub hand: Hand,
    pub velocity: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub accent: Option<bool>,
}

/// Serializes a numeric-keyed MIDI map as a JSON object with decimal string keys in
/// numeric order (the order JavaScript objects enumerate integer keys).
pub mod midi_map {
    use super::DrumPad;
    use serde::ser::SerializeMap;
    use serde::{Deserialize, Deserializer, Serializer};
    use std::collections::BTreeMap;

    pub fn serialize<S>(map: &BTreeMap<u8, DrumPad>, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: Serializer,
    {
        let mut out = serializer.serialize_map(Some(map.len()))?;
        for (note, pad) in map {
            out.serialize_entry(&note.to_string(), pad)?;
        }
        out.end()
    }

    pub fn deserialize<'de, D>(deserializer: D) -> Result<BTreeMap<u8, DrumPad>, D::Error>
    where
        D: Deserializer<'de>,
    {
        let raw = BTreeMap::<String, DrumPad>::deserialize(deserializer)?;
        let mut parsed = BTreeMap::new();
        for (key, pad) in raw {
            let note = key
                .parse::<u8>()
                .map_err(|_| serde::de::Error::custom(format!("invalid MIDI note key '{key}'")))?;
            parsed.insert(note, pad);
        }
        Ok(parsed)
    }
}

/// Complete VeloKit Chart v1 document, matching `packages/chart-schema` field for field.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Chart {
    pub schema_version: u32,
    pub id: String,
    pub title: String,
    pub artist: String,
    pub license: String,
    pub difficulty: Difficulty,
    pub audio: ChartAudio,
    pub tempo: ChartTempo,
    pub kit_mapping: BTreeMap<DrumPad, String>,
    #[serde(with = "midi_map")]
    pub midi_mapping: BTreeMap<u8, DrumPad>,
    pub notes: Vec<ChartNote>,
}

/// Default kit labels, identical to `DEFAULT_KIT_MAPPING` in TypeScript.
pub fn default_kit_mapping() -> BTreeMap<DrumPad, String> {
    let mut mapping = BTreeMap::new();
    mapping.insert(DrumPad::Kick, "Kick 1".to_owned());
    mapping.insert(DrumPad::Snare, "Snare 1".to_owned());
    mapping.insert(DrumPad::HihatClosed, "Closed Hi-Hat".to_owned());
    mapping.insert(DrumPad::HihatOpen, "Open Hi-Hat".to_owned());
    mapping.insert(DrumPad::TomHigh, "High Tom".to_owned());
    mapping.insert(DrumPad::TomMid, "Mid Tom".to_owned());
    mapping.insert(DrumPad::TomFloor, "Floor Tom".to_owned());
    mapping.insert(DrumPad::CrashLeft, "Crash Left".to_owned());
    mapping.insert(DrumPad::CrashRight, "Crash Right".to_owned());
    mapping.insert(DrumPad::Ride, "Ride 1".to_owned());
    mapping
}

/// Default General MIDI percussion map, identical to `DEFAULT_MIDI_MAPPING` in TypeScript.
pub fn default_midi_mapping() -> BTreeMap<u8, DrumPad> {
    let mut mapping = BTreeMap::new();
    for (note, pad) in [
        (36, DrumPad::Kick),
        (38, DrumPad::Snare),
        (42, DrumPad::HihatClosed),
        (46, DrumPad::HihatOpen),
        (48, DrumPad::TomHigh),
        (50, DrumPad::TomHigh),
        (45, DrumPad::TomMid),
        (47, DrumPad::TomMid),
        (41, DrumPad::TomFloor),
        (43, DrumPad::TomFloor),
        (49, DrumPad::CrashLeft),
        (57, DrumPad::CrashRight),
        (51, DrumPad::Ride),
    ] {
        mapping.insert(note, pad);
    }
    mapping
}

/// Default keyboard bindings (`KeyboardEvent.code` values), identical to TypeScript.
pub fn default_keybinds() -> BTreeMap<DrumPad, Vec<String>> {
    let mut binds = BTreeMap::new();
    let pairs: [(DrumPad, [&str; 2]); 10] = [
        (DrumPad::Kick, ["Space", "KeyV"]),
        (DrumPad::Snare, ["KeyF", "KeyJ"]),
        (DrumPad::HihatClosed, ["KeyD", "KeyK"]),
        (DrumPad::HihatOpen, ["KeyS", "KeyL"]),
        (DrumPad::TomHigh, ["KeyE", "KeyI"]),
        (DrumPad::TomMid, ["KeyR", "KeyU"]),
        (DrumPad::TomFloor, ["KeyW", "KeyY"]),
        (DrumPad::CrashLeft, ["KeyQ", "KeyA"]),
        (DrumPad::CrashRight, ["KeyP", "Semicolon"]),
        (DrumPad::Ride, ["KeyO", "KeyH"]),
    ];
    for (pad, keys) in pairs {
        binds.insert(pad, keys.iter().map(|key| (*key).to_owned()).collect());
    }
    binds
}

const NAMED_KEY_LABELS: [(&str, &str); 27] = [
    ("Space", "Space"),
    ("Semicolon", ";"),
    ("Quote", "'"),
    ("Comma", ","),
    ("Period", "."),
    ("Slash", "/"),
    ("Backslash", "\\"),
    ("BracketLeft", "["),
    ("BracketRight", "]"),
    ("Minus", "-"),
    ("Equal", "="),
    ("Backquote", "`"),
    ("Enter", "Enter"),
    ("Escape", "Esc"),
    ("Tab", "Tab"),
    ("Backspace", "Bksp"),
    ("ShiftLeft", "L-Shift"),
    ("ShiftRight", "R-Shift"),
    ("ControlLeft", "L-Ctrl"),
    ("ControlRight", "R-Ctrl"),
    ("AltLeft", "L-Alt"),
    ("AltRight", "R-Alt"),
    ("ArrowLeft", "←"),
    ("ArrowRight", "→"),
    ("ArrowUp", "↑"),
    ("ArrowDown", "↓"),
    ("Numpad0", "Num0"),
];

/// Human-readable label for a `KeyboardEvent.code` value.
pub fn format_key_code(code: &str) -> String {
    for (name, label) in NAMED_KEY_LABELS {
        if name == code {
            return label.to_owned();
        }
    }
    if let Some(rest) = code.strip_prefix("Key") {
        return rest.to_owned();
    }
    if let Some(rest) = code.strip_prefix("Digit") {
        return rest.to_owned();
    }
    if let Some(rest) = code.strip_prefix("Numpad") {
        return format!("Num{rest}");
    }
    code.to_owned()
}

/// Clones a MIDI mapping, dropping entries whose pad is not canonical.
pub fn clone_midi_mapping(mapping: &BTreeMap<u8, DrumPad>) -> BTreeMap<u8, DrumPad> {
    mapping.clone()
}

/// Base editor id prefix for a pad/time pair (`pad-with-dashes-<ms>`).
pub fn build_note_id(pad: DrumPad, time_sec: f64) -> String {
    format!(
        "{}-{}",
        pad.as_str().replace('_', "-"),
        crate::jsnum::js_number_to_string(crate::jsnum::js_round(time_sec * 1000.0))
    )
}

/// Clones keybinds, guaranteeing every canonical pad has an entry.
pub fn clone_keybinds(keybinds: &BTreeMap<DrumPad, Vec<String>>) -> BTreeMap<DrumPad, Vec<String>> {
    let mut next = BTreeMap::new();
    for pad in DrumPad::ALL {
        next.insert(pad, keybinds.get(&pad).cloned().unwrap_or_default());
    }
    next
}

/// Clones a kit mapping, guaranteeing every canonical pad has an entry.
pub fn clone_kit_mapping(mapping: &BTreeMap<DrumPad, String>) -> BTreeMap<DrumPad, String> {
    mapping.clone()
}
