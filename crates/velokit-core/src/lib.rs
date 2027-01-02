//! VeloKit domain core in Rust.

// JavaScript comparisons return false when either operand is NaN, so guards such as
// `if !(value > 0.0)` are deliberate: they must stay true for NaN instead of becoming
// `value <= 0.0`.
#![allow(clippy::neg_cmp_op_on_partial_ord)]

pub mod auto_chart;
pub mod auto_chart_post;
pub mod coach;
pub mod count_in;
pub mod drum_model;
pub mod hit_detector;
pub mod jsnum;
pub mod midi_bridge;
pub mod midi_file;
pub mod schema;
pub mod song_parts;
pub mod starter;
pub mod storage;
pub mod validate;
pub mod validators;
