//! Bundled starter grooves, ported from `packages/chart-schema/src/fixtures/starter-grooves.ts`.

use crate::jsnum::js_round;
use crate::schema::{
    default_kit_mapping, default_midi_mapping, AudioMode, Chart, ChartAudio, ChartNote, ChartTempo,
    Difficulty, DrumPad, Hand, TempoChange, MIN_SAME_PAD_GAP_SEC, SCHEMA_VERSION,
};
use crate::validators::{finalize_chart, normalize_beat_map, sort_notes};
use std::sync::OnceLock;

#[derive(Clone)]
struct Draft {
    time_sec: f64,
    pad: DrumPad,
    hand: Hand,
    velocity: f64,
    accent: Option<bool>,
}

struct GrooveSpec {
    id: &'static str,
    title: &'static str,
    difficulty: Difficulty,
    bpm: f64,
    bars: u32,
    trailing_sec: f64,
}

struct GrooveBuilder {
    drafts: Vec<Draft>,
    seconds_per_beat: f64,
}

impl GrooveBuilder {
    fn new(bpm: f64) -> Self {
        Self {
            drafts: Vec::new(),
            seconds_per_beat: 60.0 / bpm,
        }
    }

    fn add(
        &mut self,
        bar: f64,
        beat: f64,
        pad: DrumPad,
        hand: Hand,
        velocity: f64,
        accent: Option<bool>,
    ) {
        let time_sec =
            js_round((bar * 4.0 + beat) * self.seconds_per_beat * 1_000_000.0) / 1_000_000.0;
        let duplicate = self.drafts.iter().any(|draft| {
            draft.pad == pad && (draft.time_sec - time_sec).abs() < MIN_SAME_PAD_GAP_SEC
        });
        if duplicate {
            return;
        }
        let clamped_velocity = 1.0_f64.min(0.0_f64.max(js_round(velocity * 1000.0) / 1000.0));
        let is_accent = accent == Some(true) || clamped_velocity >= 0.9;
        self.drafts.push(Draft {
            time_sec,
            pad,
            hand,
            velocity: clamped_velocity,
            accent: if is_accent { Some(true) } else { None },
        });
    }
}

fn create_groove(spec: GrooveSpec, build: impl FnOnce(&mut GrooveBuilder)) -> Chart {
    let mut builder = GrooveBuilder::new(spec.bpm);
    build(&mut builder);
    let drafts = builder.drafts;
    let seconds_per_beat = 60.0 / spec.bpm;

    let mut ordered: Vec<Draft> = drafts;
    ordered.sort_by(|a, b| {
        a.time_sec
            .partial_cmp(&b.time_sec)
            .unwrap_or(std::cmp::Ordering::Equal)
    });
    let notes: Vec<ChartNote> = ordered
        .into_iter()
        .enumerate()
        .map(|(index, draft)| ChartNote {
            id: format!("{}-n{:04}", spec.id, index + 1),
            time_sec: draft.time_sec,
            pad: draft.pad,
            hand: draft.hand,
            velocity: draft.velocity,
            accent: draft.accent,
        })
        .collect();

    let duration_sec =
        js_round((spec.bars as f64 * 4.0 * seconds_per_beat + spec.trailing_sec) * 1000.0) / 1000.0;

    let chart = Chart {
        schema_version: SCHEMA_VERSION,
        id: spec.id.to_owned(),
        title: spec.title.to_owned(),
        artist: "VeloKit Starter Pack".to_owned(),
        license: "CC0-1.0".to_owned(),
        difficulty: spec.difficulty,
        audio: ChartAudio {
            mode: AudioMode::Synth,
            url: None,
            duration_sec,
            offset_ms: 0.0,
        },
        tempo: ChartTempo {
            bpm: spec.bpm,
            time_signature: [4, 4],
            beats: Vec::<TempoChange>::new(),
            origin_sec: None,
        },
        kit_mapping: default_kit_mapping(),
        midi_mapping: default_midi_mapping(),
        notes: sort_notes(&notes),
    };
    let normalized = Chart {
        tempo: normalize_beat_map(&chart.tempo),
        notes: sort_notes(&chart.notes),
        ..chart
    };
    finalize_chart(&normalized).expect("starter groove satisfies Chart v1")
}

fn build_pocket_backbeat(builder: &mut GrooveBuilder) {
    for bar in 0..8u32 {
        for eighth in 0..8u32 {
            let beat = eighth as f64 * 0.5;
            let on_quarter = eighth % 2 == 0;
            let velocity = if beat == 0.0 {
                0.66
            } else if on_quarter {
                0.52
            } else {
                0.38
            };
            builder.add(
                bar as f64,
                beat,
                DrumPad::HihatClosed,
                Hand::R,
                velocity,
                Some(beat == 0.0),
            );
        }
        builder.add(bar as f64, 0.0, DrumPad::Kick, Hand::Any, 0.94, Some(true));
        builder.add(bar as f64, 2.0, DrumPad::Kick, Hand::Any, 0.88, Some(true));
        if bar % 2 == 1 {
            builder.add(bar as f64, 2.5, DrumPad::Kick, Hand::Any, 0.78, None);
        }
        if bar % 4 == 3 {
            builder.add(bar as f64, 3.5, DrumPad::Kick, Hand::Any, 0.8, None);
        }
        builder.add(bar as f64, 1.0, DrumPad::Snare, Hand::L, 0.95, Some(true));
        builder.add(bar as f64, 3.0, DrumPad::Snare, Hand::L, 0.95, Some(true));
        if bar >= 2 {
            builder.add(bar as f64, 2.75, DrumPad::Snare, Hand::L, 0.24, None);
        }
        if bar % 2 == 1 {
            builder.add(bar as f64, 1.75, DrumPad::Snare, Hand::L, 0.2, None);
        }
        if bar % 2 == 1 && bar < 7 {
            builder.add(bar as f64, 3.75, DrumPad::Snare, Hand::L, 0.27, None);
        }
        if bar == 0 || bar == 4 {
            builder.add(
                bar as f64,
                0.0,
                DrumPad::CrashLeft,
                Hand::Any,
                0.95,
                Some(true),
            );
        }
    }
}

fn build_ghost_note_funk(builder: &mut GrooveBuilder) {
    const KICK_PATTERNS: [[f64; 3]; 4] = [
        [0.0, 1.5, 2.5],
        [0.0, 0.75, 2.75],
        [0.0, 2.0, 2.25],
        [0.0, 1.5, 3.25],
    ];
    for bar in 0..16u32 {
        let open_hat_bar = bar % 4 == 3;
        for step in 0..16u32 {
            if open_hat_bar && step == 14 {
                builder.add(
                    bar as f64,
                    step as f64 * 0.25,
                    DrumPad::HihatOpen,
                    Hand::R,
                    0.76,
                    Some(true),
                );
                continue;
            }
            if open_hat_bar && step == 15 {
                continue;
            }
            let on_beat = step % 4 == 0;
            let on_eighth = step % 2 == 0;
            let velocity = if on_beat {
                0.72
            } else if step % 4 == 2 {
                0.5
            } else if on_eighth {
                0.42
            } else {
                0.32
            };
            builder.add(
                bar as f64,
                step as f64 * 0.25,
                DrumPad::HihatClosed,
                if step % 2 == 0 { Hand::R } else { Hand::L },
                velocity,
                Some(on_beat),
            );
        }
        for (index, beat) in KICK_PATTERNS[(bar % 4) as usize].iter().enumerate() {
            builder.add(
                bar as f64,
                *beat,
                DrumPad::Kick,
                Hand::Any,
                if index == 0 { 0.93 } else { 0.8 },
                Some(index == 0),
            );
        }
        builder.add(bar as f64, 1.0, DrumPad::Snare, Hand::R, 0.97, Some(true));
        builder.add(bar as f64, 3.0, DrumPad::Snare, Hand::R, 0.97, Some(true));
        builder.add(
            bar as f64,
            0.75,
            DrumPad::Snare,
            Hand::L,
            if bar % 2 == 0 { 0.18 } else { 0.24 },
            None,
        );
        builder.add(bar as f64, 1.75, DrumPad::Snare, Hand::L, 0.26, None);
        builder.add(bar as f64, 2.75, DrumPad::Snare, Hand::L, 0.18, None);
        if bar % 2 == 1 {
            builder.add(bar as f64, 3.75, DrumPad::Snare, Hand::L, 0.28, None);
        }
        if bar == 0 || bar == 8 {
            builder.add(
                bar as f64,
                0.0,
                DrumPad::CrashLeft,
                Hand::Any,
                0.96,
                Some(true),
            );
        }
        if bar == 12 {
            builder.add(
                bar as f64,
                0.0,
                DrumPad::CrashRight,
                Hand::Any,
                0.94,
                Some(true),
            );
        }
        if bar == 15 {
            builder.add(bar as f64, 3.25, DrumPad::TomHigh, Hand::R, 0.66, None);
            builder.add(bar as f64, 3.5, DrumPad::TomMid, Hand::L, 0.72, None);
            builder.add(
                bar as f64,
                3.75,
                DrumPad::TomFloor,
                Hand::R,
                0.82,
                Some(true),
            );
        }
    }
}

const LINEAR_A: [DrumPad; 16] = [
    DrumPad::Kick,
    DrumPad::HihatClosed,
    DrumPad::Snare,
    DrumPad::HihatClosed,
    DrumPad::Kick,
    DrumPad::Kick,
    DrumPad::Snare,
    DrumPad::HihatClosed,
    DrumPad::Kick,
    DrumPad::HihatClosed,
    DrumPad::Snare,
    DrumPad::HihatClosed,
    DrumPad::Kick,
    DrumPad::Snare,
    DrumPad::Kick,
    DrumPad::HihatClosed,
];
const LINEAR_B: [DrumPad; 16] = [
    DrumPad::Kick,
    DrumPad::HihatClosed,
    DrumPad::Snare,
    DrumPad::HihatClosed,
    DrumPad::Kick,
    DrumPad::HihatClosed,
    DrumPad::Snare,
    DrumPad::Snare,
    DrumPad::Kick,
    DrumPad::HihatClosed,
    DrumPad::Snare,
    DrumPad::HihatClosed,
    DrumPad::Kick,
    DrumPad::TomMid,
    DrumPad::Kick,
    DrumPad::HihatClosed,
];
const LINEAR_C: [DrumPad; 16] = [
    DrumPad::Kick,
    DrumPad::Ride,
    DrumPad::Snare,
    DrumPad::Ride,
    DrumPad::Kick,
    DrumPad::Ride,
    DrumPad::Snare,
    DrumPad::Ride,
    DrumPad::Kick,
    DrumPad::Ride,
    DrumPad::Snare,
    DrumPad::Ride,
    DrumPad::Kick,
    DrumPad::TomHigh,
    DrumPad::TomMid,
    DrumPad::TomFloor,
];
const LINEAR_D: [DrumPad; 16] = [
    DrumPad::Kick,
    DrumPad::HihatClosed,
    DrumPad::Snare,
    DrumPad::HihatClosed,
    DrumPad::Kick,
    DrumPad::HihatOpen,
    DrumPad::Snare,
    DrumPad::HihatClosed,
    DrumPad::Kick,
    DrumPad::HihatClosed,
    DrumPad::Snare,
    DrumPad::HihatClosed,
    DrumPad::Kick,
    DrumPad::Snare,
    DrumPad::TomMid,
    DrumPad::TomFloor,
];

struct FillHit {
    step: u32,
    pad: DrumPad,
    hand: Hand,
    velocity: f64,
    accent: bool,
}

const FILL_BAR_8: [FillHit; 16] = [
    FillHit {
        step: 0,
        pad: DrumPad::Snare,
        hand: Hand::L,
        velocity: 0.72,
        accent: true,
    },
    FillHit {
        step: 1,
        pad: DrumPad::Snare,
        hand: Hand::R,
        velocity: 0.5,
        accent: false,
    },
    FillHit {
        step: 2,
        pad: DrumPad::Snare,
        hand: Hand::L,
        velocity: 0.55,
        accent: false,
    },
    FillHit {
        step: 3,
        pad: DrumPad::Snare,
        hand: Hand::R,
        velocity: 0.6,
        accent: false,
    },
    FillHit {
        step: 4,
        pad: DrumPad::TomHigh,
        hand: Hand::L,
        velocity: 0.86,
        accent: true,
    },
    FillHit {
        step: 5,
        pad: DrumPad::TomHigh,
        hand: Hand::R,
        velocity: 0.56,
        accent: false,
    },
    FillHit {
        step: 6,
        pad: DrumPad::TomHigh,
        hand: Hand::L,
        velocity: 0.56,
        accent: false,
    },
    FillHit {
        step: 7,
        pad: DrumPad::TomHigh,
        hand: Hand::R,
        velocity: 0.62,
        accent: false,
    },
    FillHit {
        step: 8,
        pad: DrumPad::TomMid,
        hand: Hand::L,
        velocity: 0.9,
        accent: true,
    },
    FillHit {
        step: 9,
        pad: DrumPad::TomMid,
        hand: Hand::R,
        velocity: 0.58,
        accent: false,
    },
    FillHit {
        step: 10,
        pad: DrumPad::TomMid,
        hand: Hand::L,
        velocity: 0.58,
        accent: false,
    },
    FillHit {
        step: 11,
        pad: DrumPad::TomMid,
        hand: Hand::R,
        velocity: 0.64,
        accent: false,
    },
    FillHit {
        step: 12,
        pad: DrumPad::TomFloor,
        hand: Hand::L,
        velocity: 0.94,
        accent: true,
    },
    FillHit {
        step: 13,
        pad: DrumPad::TomFloor,
        hand: Hand::R,
        velocity: 0.62,
        accent: false,
    },
    FillHit {
        step: 14,
        pad: DrumPad::TomFloor,
        hand: Hand::L,
        velocity: 0.64,
        accent: false,
    },
    FillHit {
        step: 15,
        pad: DrumPad::TomFloor,
        hand: Hand::R,
        velocity: 0.72,
        accent: false,
    },
];

const FILL_BAR_11: [FillHit; 16] = [
    FillHit {
        step: 0,
        pad: DrumPad::Snare,
        hand: Hand::L,
        velocity: 0.78,
        accent: true,
    },
    FillHit {
        step: 1,
        pad: DrumPad::Snare,
        hand: Hand::R,
        velocity: 0.52,
        accent: false,
    },
    FillHit {
        step: 2,
        pad: DrumPad::Kick,
        hand: Hand::Any,
        velocity: 0.88,
        accent: true,
    },
    FillHit {
        step: 3,
        pad: DrumPad::Snare,
        hand: Hand::L,
        velocity: 0.56,
        accent: false,
    },
    FillHit {
        step: 4,
        pad: DrumPad::TomHigh,
        hand: Hand::R,
        velocity: 0.86,
        accent: true,
    },
    FillHit {
        step: 5,
        pad: DrumPad::TomHigh,
        hand: Hand::L,
        velocity: 0.56,
        accent: false,
    },
    FillHit {
        step: 6,
        pad: DrumPad::TomMid,
        hand: Hand::R,
        velocity: 0.72,
        accent: false,
    },
    FillHit {
        step: 7,
        pad: DrumPad::TomMid,
        hand: Hand::L,
        velocity: 0.6,
        accent: false,
    },
    FillHit {
        step: 8,
        pad: DrumPad::Kick,
        hand: Hand::Any,
        velocity: 0.9,
        accent: true,
    },
    FillHit {
        step: 9,
        pad: DrumPad::Snare,
        hand: Hand::R,
        velocity: 0.66,
        accent: false,
    },
    FillHit {
        step: 10,
        pad: DrumPad::Snare,
        hand: Hand::L,
        velocity: 0.62,
        accent: false,
    },
    FillHit {
        step: 11,
        pad: DrumPad::TomHigh,
        hand: Hand::R,
        velocity: 0.72,
        accent: false,
    },
    FillHit {
        step: 12,
        pad: DrumPad::TomMid,
        hand: Hand::L,
        velocity: 0.8,
        accent: true,
    },
    FillHit {
        step: 13,
        pad: DrumPad::TomMid,
        hand: Hand::R,
        velocity: 0.78,
        accent: true,
    },
    FillHit {
        step: 14,
        pad: DrumPad::TomFloor,
        hand: Hand::L,
        velocity: 0.86,
        accent: true,
    },
    FillHit {
        step: 15,
        pad: DrumPad::TomFloor,
        hand: Hand::R,
        velocity: 0.94,
        accent: true,
    },
];

fn linear_steps(style: u8) -> &'static [DrumPad; 16] {
    match style {
        0 => &LINEAR_A,
        1 => &LINEAR_B,
        2 => &LINEAR_C,
        _ => &LINEAR_D,
    }
}

fn add_linear_bar(builder: &mut GrooveBuilder, bar: f64, style: u8) {
    let steps = linear_steps(style);
    let mut tom_count = 0u32;
    let mut snare_count = 0u32;
    for (step, pad) in steps.iter().enumerate() {
        let beat = step as f64 * 0.25;
        match pad {
            DrumPad::Kick => {
                let accent = step == 0 || step == 8;
                builder.add(
                    bar,
                    beat,
                    *pad,
                    Hand::Any,
                    if accent { 0.92 } else { 0.78 },
                    Some(accent),
                );
            }
            DrumPad::Snare => {
                let strong = step == 2 || step == 10;
                snare_count += 1;
                let velocity = if strong {
                    0.9
                } else {
                    0.56 + 0.1_f64.min(snare_count as f64 * 0.015)
                };
                builder.add(bar, beat, *pad, Hand::L, velocity, Some(strong));
            }
            DrumPad::TomHigh | DrumPad::TomMid | DrumPad::TomFloor => {
                tom_count += 1;
                builder.add(
                    bar,
                    beat,
                    *pad,
                    if tom_count % 2 == 1 { Hand::L } else { Hand::R },
                    if step >= 13 { 0.82 } else { 0.7 },
                    Some(step >= 13),
                );
            }
            DrumPad::Ride => {
                builder.add(
                    bar,
                    beat,
                    *pad,
                    Hand::R,
                    if step % 4 == 0 { 0.64 } else { 0.46 },
                    Some(step % 8 == 0),
                );
            }
            _ => {
                let open = *pad == DrumPad::HihatOpen;
                let velocity = if open {
                    0.72
                } else if step % 4 == 0 {
                    0.62
                } else {
                    0.42
                };
                builder.add(
                    bar,
                    beat,
                    *pad,
                    Hand::R,
                    velocity,
                    Some(open || step % 8 == 0),
                );
            }
        }
    }
}

fn add_fill_bar(builder: &mut GrooveBuilder, bar: f64, hits: &[FillHit; 16]) {
    for hit in hits {
        builder.add(
            bar,
            hit.step as f64 * 0.25,
            hit.pad,
            hit.hand,
            hit.velocity,
            Some(hit.accent),
        );
    }
}

fn build_linear_fill_study(builder: &mut GrooveBuilder) {
    for bar in 0..12u32 {
        if bar == 8 {
            add_fill_bar(builder, bar as f64, &FILL_BAR_8);
            builder.add(bar as f64, 3.0, DrumPad::Kick, Hand::Any, 0.9, Some(true));
        } else if bar == 11 {
            add_fill_bar(builder, bar as f64, &FILL_BAR_11);
        } else if bar == 9 {
            add_linear_bar(builder, bar as f64, 3);
        } else if bar == 10 {
            add_linear_bar(builder, bar as f64, 1);
        } else if (4..=5).contains(&bar) {
            add_linear_bar(builder, bar as f64, 2);
        } else {
            add_linear_bar(builder, bar as f64, if bar % 2 == 0 { 0 } else { 1 });
        }
    }
    builder.add(12.0, 0.0, DrumPad::CrashLeft, Hand::Any, 1.0, Some(true));
    builder.add(12.0, 0.0, DrumPad::Kick, Hand::Any, 0.96, Some(true));
}

fn build_half_time_shuffle(builder: &mut GrooveBuilder) {
    let third = 1.0 / 3.0;
    for bar in 0..12u32 {
        let open_hat_bar = bar % 4 == 3;
        let snare_fill_bar = bar == 5 || bar == 10;
        for beat in 0..4u32 {
            for partial in 0..3u32 {
                let position = beat as f64 + partial as f64 * third;
                if open_hat_bar && beat == 3 && partial == 1 {
                    builder.add(
                        bar as f64,
                        position,
                        DrumPad::HihatOpen,
                        Hand::R,
                        0.76,
                        Some(true),
                    );
                    continue;
                }
                if open_hat_bar && beat == 3 && partial == 2 {
                    continue;
                }
                let velocity = if partial == 0 {
                    if beat == 0 {
                        0.68
                    } else {
                        0.6
                    }
                } else if partial == 1 {
                    0.36
                } else {
                    0.46
                };
                builder.add(
                    bar as f64,
                    position,
                    DrumPad::HihatClosed,
                    Hand::R,
                    velocity,
                    Some(partial == 0 && beat == 0),
                );
            }
        }
        builder.add(bar as f64, 0.0, DrumPad::Kick, Hand::Any, 0.94, Some(true));
        builder.add(
            bar as f64,
            1.0 + 2.0 * third,
            DrumPad::Kick,
            Hand::Any,
            0.82,
            None,
        );
        if bar % 2 == 1 {
            builder.add(
                bar as f64,
                3.0 + third,
                DrumPad::Kick,
                Hand::Any,
                0.78,
                None,
            );
        }
        builder.add(bar as f64, 2.0, DrumPad::Snare, Hand::R, 0.96, Some(true));
        builder.add(bar as f64, 2.0 * third, DrumPad::Snare, Hand::L, 0.22, None);
        builder.add(bar as f64, 1.0 + third, DrumPad::Snare, Hand::L, 0.26, None);
        builder.add(bar as f64, 2.0 + third, DrumPad::Snare, Hand::L, 0.2, None);
        if !snare_fill_bar {
            builder.add(
                bar as f64,
                3.0 + 2.0 * third,
                DrumPad::Snare,
                Hand::L,
                0.3,
                None,
            );
        }
        if bar == 0 || bar == 6 {
            builder.add(
                bar as f64,
                0.0,
                DrumPad::CrashLeft,
                Hand::Any,
                0.95,
                Some(true),
            );
        }
        if snare_fill_bar {
            builder.add(bar as f64, 3.0, DrumPad::Snare, Hand::L, 0.46, None);
            builder.add(bar as f64, 3.0 + third, DrumPad::Snare, Hand::R, 0.52, None);
            builder.add(
                bar as f64,
                3.0 + 2.0 * third,
                DrumPad::Snare,
                Hand::L,
                0.6,
                Some(true),
            );
        }
    }
}

static STARTER_GROOVES: OnceLock<Vec<Chart>> = OnceLock::new();

/// Builds (once) the four canonical starter grooves.
pub fn starter_grooves() -> &'static [Chart] {
    STARTER_GROOVES.get_or_init(|| {
        vec![
            create_groove(
                GrooveSpec {
                    id: "pocket-backbeat",
                    title: "Pocket Backbeat",
                    difficulty: Difficulty::Beginner,
                    bpm: 92.0,
                    bars: 8,
                    trailing_sec: 2.4,
                },
                build_pocket_backbeat,
            ),
            create_groove(
                GrooveSpec {
                    id: "ghost-note-funk",
                    title: "Ghost-Note Funk",
                    difficulty: Difficulty::Intermediate,
                    bpm: 104.0,
                    bars: 16,
                    trailing_sec: 2.6,
                },
                build_ghost_note_funk,
            ),
            create_groove(
                GrooveSpec {
                    id: "linear-fill-study",
                    title: "Linear Fill Study",
                    difficulty: Difficulty::Advanced,
                    bpm: 116.0,
                    bars: 12,
                    trailing_sec: 2.8,
                },
                build_linear_fill_study,
            ),
            create_groove(
                GrooveSpec {
                    id: "half-time-shuffle",
                    title: "Half-Time Shuffle",
                    difficulty: Difficulty::Intermediate,
                    bpm: 84.0,
                    bars: 12,
                    trailing_sec: 2.6,
                },
                build_half_time_shuffle,
            ),
        ]
    })
}

pub fn get_starter_groove(id: &str) -> Option<&'static Chart> {
    starter_grooves().iter().find(|groove| groove.id == id)
}

/// Matches `getStarterGroove`: panics with the same error text when unknown.
pub fn get_starter_groove_expect(id: &str) -> &'static Chart {
    get_starter_groove(id).unwrap_or_else(|| panic!("Unknown starter groove '{id}'"))
}

pub fn starter_groove_blurb(id: &str) -> Option<&'static str> {
    match id {
        "pocket-backbeat" => Some(
            "Eighth-note hats, a rock-solid 2 and 4, and just enough kick movement to keep the pocket alive.",
        ),
        "ghost-note-funk" => Some(
            "Sixteenth-note hats with alternating sticking, syncopated kicks, and soft ghost notes between the backbeats.",
        ),
        "linear-fill-study" => Some(
            "No two limbs land together. Ride patterns open into sixteenth-note tom fills and a crashing final bar.",
        ),
        "half-time-shuffle" => Some(
            "Swung triplet grid, a lazy half-time backbeat, and ghost notes that teach the left hand to stay loose.",
        ),
        _ => None,
    }
}

pub fn clone_starter_groove(id: Option<&str>) -> Result<Chart, String> {
    match id {
        Some(target) => get_starter_groove(target)
            .cloned()
            .ok_or_else(|| format!("Unknown starter groove '{target}'")),
        None => Ok(starter_grooves()[0].clone()),
    }
}
