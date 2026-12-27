//! Serde mirror of the VeloKit Chart v1 TypeScript contract.

use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

pub const SCHEMA_VERSION: u32 = 1;
pub const MIN_BPM: f64 = 20.0;
pub const MAX_BPM: f64 = 400.0;
pub const MAX_CHART_DURATION_SEC: f64 = 3600.0;
pub const MAX_NOTES_PER_CHART: usize = 50_000;
pub const MIN_SAME_PAD_GAP_SEC: f64 = 0.012;

/// Canonical VeloKit kit pads.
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
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "UPPERCASE")]
pub enum Hand {
    L,
    R,
    Any,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Difficulty {
    Beginner,
    Intermediate,
    Advanced,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum AudioMode {
    Synth,
    Local,
    Url,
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

mod midi_map {
    use super::DrumPad;
    use serde::{Deserialize, Deserializer, Serialize, Serializer};
    use std::collections::BTreeMap;

    pub fn serialize<S>(map: &BTreeMap<u8, DrumPad>, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: Serializer,
    {
        let string_keyed: BTreeMap<String, DrumPad> = map
            .iter()
            .map(|(note, pad)| (note.to_string(), *pad))
            .collect();
        string_keyed.serialize(serializer)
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
