//! Pure helpers for the Dettato drum-kit model, ported from `apps/web/src/engine/drumModel.ts`.

use crate::jsnum::{js_number_to_string, js_round};
use crate::schema::DrumPad;
use crate::validators::locale_compare_ascii;
use serde::{Deserialize, Serialize};
use std::cmp::Ordering;
use std::collections::HashSet;

pub const DRUM_MODEL_FPS: f64 = 50.0;
pub const DRUM_MODEL_KEY_OFFSET: i32 = 27;
pub const DRUM_MODEL_KEY_COUNT: usize = 61;
pub const DRUM_MODEL_44K_RATE: f64 = 44_100.0;
pub const DRUM_MODEL_16K_RATE: f64 = 16_000.0;
pub const DRUM_MODEL_DEFAULT_THRESHOLD: f64 = 0.5;
pub const DRUM_MODEL_PEAK_RADIUS_FRAMES: f64 = 3.0;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DrumModelHit {
    pub time_sec: f64,
    pub pad: DrumPad,
    pub velocity: f64,
    pub strength: f64,
}

/// Maps General MIDI drum keys (27..87) to VeloKit practice pads.
pub fn gm_drum_to_pad(key: i32) -> Option<DrumPad> {
    match key {
        35 | 36 => Some(DrumPad::Kick),
        37..=40 => Some(DrumPad::Snare),
        42 | 44 => Some(DrumPad::HihatClosed),
        46 => Some(DrumPad::HihatOpen),
        41 | 43 => Some(DrumPad::TomFloor),
        45 | 47 => Some(DrumPad::TomMid),
        48 | 50 => Some(DrumPad::TomHigh),
        49 | 57 => Some(DrumPad::CrashLeft),
        52 | 55 => Some(DrumPad::CrashRight),
        51 | 53 | 59 => Some(DrumPad::Ride),
        _ => None,
    }
}

const RESAMPLE_HALF_TAPS: i64 = 12;
const RESAMPLE_PHASES: usize = 256;

fn hann(offset: f64, half_taps: f64) -> f64 {
    let x = (offset + half_taps) / (2.0 * half_taps);
    0.5 - 0.5 * (2.0 * std::f64::consts::PI * x).cos()
}

/// Band-limited windowed-sinc resampler with a precomputed polyphase table.
pub fn resample_audio(samples: &[f32], in_rate: f64, out_rate: f64) -> Vec<f32> {
    if !(in_rate > 0.0) || !(out_rate > 0.0) || samples.is_empty() {
        return Vec::new();
    }
    if in_rate == out_rate {
        return samples.to_vec();
    }
    let out_length = js_round((samples.len() as f64 * out_rate) / in_rate) as i64;
    let out_length = out_length.max(1) as usize;
    let step = in_rate / out_rate;
    let cutoff = 0.94 * 1.0_f64.min(out_rate / in_rate);
    let width = (RESAMPLE_HALF_TAPS * 2) as usize;

    let mut table = vec![0.0_f32; (RESAMPLE_PHASES + 1) * width];
    for phase in 0..=RESAMPLE_PHASES {
        let frac = phase as f64 / RESAMPLE_PHASES as f64;
        let mut sum = 0.0_f64;
        for tap in 0..width {
            let offset = tap as f64 - RESAMPLE_HALF_TAPS as f64 + 1.0;
            let d = offset - frac;
            let x = std::f64::consts::PI * d * cutoff;
            let sinc = if x.abs() < 1e-8 { 1.0 } else { x.sin() / x };
            let weight = cutoff * sinc * hann(offset - frac, RESAMPLE_HALF_TAPS as f64);
            table[phase * width + tap] = weight as f32;
            sum += weight;
        }
        if sum != 0.0 {
            for tap in 0..width {
                let index = phase * width + tap;
                table[index] = (table[index] as f64 / sum) as f32;
            }
        }
    }

    let mut out = vec![0.0_f32; out_length];
    let last = samples.len() as i64 - 1;
    for (n, item) in out.iter_mut().enumerate() {
        let pos = n as f64 * step;
        let base = pos.floor() as i64;
        let frac = pos - base as f64;
        let phase = js_round(frac * RESAMPLE_PHASES as f64).min(RESAMPLE_PHASES as f64) as usize;
        let row = phase * width;
        let mut acc = 0.0_f64;
        let first = base - RESAMPLE_HALF_TAPS + 1;
        for tap in 0..width {
            let index = first + tap as i64;
            if index < 0 || index > last {
                continue;
            }
            acc += samples[index as usize] as f64 * table[row + tap] as f64;
        }
        *item = acc as f32;
    }
    out
}

#[derive(Debug, Clone, Copy, PartialEq, Default)]
pub struct PickDrumHitsOptions {
    pub threshold: Option<f64>,
    /// Minimum spacing between accepted hits on the same pad.
    pub min_gap_sec: Option<f64>,
    /// Radius in frames for the per-key local-maximum test.
    pub peak_radius_frames: Option<f64>,
}

#[derive(Debug, Clone, Copy)]
struct Candidate {
    frame: usize,
    prob: f64,
    vel: f64,
}

/// Picks hits from the model's `kit` probability map and `kit_vel` map.
pub fn pick_drum_model_hits(
    probs: &[f32],
    vels: &[f32],
    frames: usize,
    options: PickDrumHitsOptions,
) -> Vec<DrumModelHit> {
    let threshold = options.threshold.unwrap_or(DRUM_MODEL_DEFAULT_THRESHOLD);
    let min_gap_sec = 0.01_f64.max(options.min_gap_sec.unwrap_or(0.06));
    let radius = (js_round(
        options
            .peak_radius_frames
            .unwrap_or(DRUM_MODEL_PEAK_RADIUS_FRAMES),
    ) as i64)
        .max(1);
    let min_gap_frames = (js_round(min_gap_sec * DRUM_MODEL_FPS) as i64).max(1);
    let key_count = DRUM_MODEL_KEY_COUNT;
    if frames == 0 || probs.len() < frames * key_count {
        return Vec::new();
    }

    let mut candidates_by_pad: Vec<(DrumPad, Vec<Candidate>)> = Vec::new();
    for key_index in 0..key_count {
        let Some(pad) = gm_drum_to_pad(DRUM_MODEL_KEY_OFFSET + key_index as i32) else {
            continue;
        };
        for frame in 0..frames {
            let value = probs[frame * key_count + key_index] as f64;
            if !(value >= threshold) {
                continue;
            }
            let lo = (frame as i64 - radius).max(0) as usize;
            let hi = ((frame as i64 + radius).min(frames as i64 - 1)) as usize;
            let mut is_peak = true;
            for other in lo..=hi {
                let neighbour = probs[other * key_count + key_index] as f64;
                if if other < frame {
                    neighbour >= value
                } else {
                    neighbour > value
                } {
                    is_peak = false;
                    break;
                }
            }
            if !is_peak {
                continue;
            }
            let raw_vel = if vels.len() >= probs.len() {
                vels[frame * key_count + key_index] as f64
            } else {
                value
            };
            let vel = if raw_vel.is_finite() {
                raw_vel.clamp(0.0, 1.0)
            } else {
                value
            };
            let position = candidates_by_pad
                .iter()
                .position(|(existing, _)| *existing == pad);
            let index = match position {
                Some(index) => index,
                None => {
                    candidates_by_pad.push((pad, Vec::new()));
                    candidates_by_pad.len() - 1
                }
            };
            candidates_by_pad[index].1.push(Candidate {
                frame,
                prob: value,
                vel,
            });
        }
    }

    let mut hits: Vec<DrumModelHit> = Vec::new();
    for (pad, mut candidates) in candidates_by_pad {
        candidates.sort_by(|a, b| {
            let prob_order = b.prob.partial_cmp(&a.prob).unwrap_or(Ordering::Equal);
            if prob_order != Ordering::Equal {
                prob_order
            } else {
                a.frame.cmp(&b.frame)
            }
        });
        let mut accepted: Vec<Candidate> = Vec::new();
        for candidate in candidates {
            let crowded = accepted
                .iter()
                .any(|other| (other.frame as i64 - candidate.frame as i64).abs() < min_gap_frames);
            if !crowded {
                accepted.push(candidate);
            }
        }
        for item in accepted {
            let velocity = 0.3 + 0.7 * item.vel;
            let velocity = velocity.clamp(0.05, 1.0);
            hits.push(DrumModelHit {
                time_sec: js_round((item.frame as f64 / DRUM_MODEL_FPS) * 10_000.0) / 10_000.0,
                pad,
                velocity: js_round(velocity * 1000.0) / 1000.0,
                strength: js_round(item.prob.clamp(0.0, 1.0) * 10_000.0) / 10_000.0,
            });
        }
    }
    hits.sort_by(|a, b| {
        let time_order = a
            .time_sec
            .partial_cmp(&b.time_sec)
            .unwrap_or(Ordering::Equal);
        if time_order != Ordering::Equal {
            time_order
        } else {
            locale_compare_ascii(a.pad.as_str(), b.pad.as_str())
        }
    });
    hits
}

/// Accessors used by hit post-processing functions.
pub trait TimedHit {
    fn time_sec(&self) -> f64;
    fn pad(&self) -> DrumPad;
    fn strength(&self) -> f64;
}

impl TimedHit for DrumModelHit {
    fn time_sec(&self) -> f64 {
        self.time_sec
    }
    fn pad(&self) -> DrumPad {
        self.pad
    }
    fn strength(&self) -> f64 {
        self.strength
    }
}

/// Keeps only the stronger hat when open and closed hats collide inside the window.
pub fn collapse_hi_hat_conflicts<T: TimedHit + Clone>(hits: &[T], window_sec: f64) -> Vec<T> {
    let closed: Vec<usize> = hits
        .iter()
        .enumerate()
        .filter(|(_, hit)| hit.pad() == DrumPad::HihatClosed)
        .map(|(index, _)| index)
        .collect();
    let open: Vec<usize> = hits
        .iter()
        .enumerate()
        .filter(|(_, hit)| hit.pad() == DrumPad::HihatOpen)
        .map(|(index, _)| index)
        .collect();
    if closed.is_empty() || open.is_empty() {
        return hits.to_vec();
    }
    let mut dropped: HashSet<usize> = HashSet::new();
    for &a_index in &closed {
        for &b_index in &open {
            let a = &hits[a_index];
            let b = &hits[b_index];
            if (a.time_sec() - b.time_sec()).abs() > window_sec {
                continue;
            }
            if b.strength() >= a.strength() {
                dropped.insert(a_index);
            } else {
                dropped.insert(b_index);
            }
        }
    }
    if dropped.is_empty() {
        return hits.to_vec();
    }
    hits.iter()
        .enumerate()
        .filter(|(index, _)| !dropped.contains(index))
        .map(|(_, hit)| hit.clone())
        .collect()
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DrumGridEstimate {
    /// Beat-grid tempo refined against the hits, two decimal places.
    pub bpm: f64,
    /// Chart-timeline time of the grid's first downbeat in [0, one bar).
    pub origin_sec: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GridHit {
    pub time_sec: f64,
    pub pad: DrumPad,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub strength: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub velocity: Option<f64>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TempoHit {
    pub time_sec: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub strength: Option<f64>,
}

fn grid_beat_weight(pad: DrumPad) -> f64 {
    match pad {
        DrumPad::Kick => 1.0,
        DrumPad::Snare => 1.0,
        DrumPad::CrashLeft => 1.0,
        DrumPad::CrashRight => 1.0,
        DrumPad::TomFloor => 0.7,
        DrumPad::TomMid => 0.7,
        DrumPad::TomHigh => 0.7,
        DrumPad::Ride => 0.45,
        DrumPad::HihatClosed => 0.35,
        DrumPad::HihatOpen => 0.35,
    }
}

fn grid_downbeat_weight(pad: DrumPad) -> f64 {
    match pad {
        DrumPad::Kick => 1.0,
        DrumPad::Snare => 0.6,
        DrumPad::CrashLeft => 1.6,
        DrumPad::CrashRight => 1.6,
        DrumPad::TomFloor => 0.5,
        DrumPad::TomMid => 0.5,
        DrumPad::TomHigh => 0.5,
        DrumPad::Ride => 0.3,
        DrumPad::HihatClosed => 0.1,
        DrumPad::HihatOpen => 0.1,
    }
}

fn grid_hit_strength(hit: &GridHit) -> f64 {
    let raw = hit.strength.or(hit.velocity).unwrap_or(0.6);
    if raw.is_finite() {
        raw.clamp(0.0, 1.0)
    } else {
        0.6
    }
}

fn grid_hit_weight(hit: &GridHit) -> f64 {
    grid_beat_weight(hit.pad) * (0.5 + 0.5 * grid_hit_strength(hit))
}

fn downbeat_hit_weight(hit: &GridHit) -> f64 {
    grid_downbeat_weight(hit.pad) * (0.5 + 0.5 * grid_hit_strength(hit))
}

/// Fits a beat lattice of period 60/bpm to the hits.
fn fit_beat_lattice(hits: &[GridHit], bpm: f64) -> (f64, f64) {
    let period = 60.0 / bpm;
    if !(period > 0.0) {
        return (0.0, 0.0);
    }
    let mut sum_cos = 0.0_f64;
    let mut sum_sin = 0.0_f64;
    let mut total_weight = 0.0_f64;
    for hit in hits {
        if !hit.time_sec.is_finite() {
            continue;
        }
        let weight = grid_hit_weight(hit);
        let angle = (2.0 * std::f64::consts::PI * hit.time_sec) / period;
        sum_cos += angle.cos() * weight;
        sum_sin += angle.sin() * weight;
        total_weight += weight;
    }
    if !(total_weight > 0.0) || (sum_cos == 0.0 && sum_sin == 0.0) {
        return (0.0, 0.0);
    }
    let mut angle = sum_sin.atan2(sum_cos);
    if angle < 0.0 {
        angle += 2.0 * std::f64::consts::PI;
    }
    let phase_sec = (angle / (2.0 * std::f64::consts::PI)) * period;
    let mut comb = 0.0_f64;
    for hit in hits {
        if !hit.time_sec.is_finite() {
            continue;
        }
        let d = (hit.time_sec - phase_sec) / period;
        let on_beat_base = (std::f64::consts::PI * d).cos();
        let on_beat = {
            let squared = on_beat_base * on_beat_base;
            squared * squared
        };
        let on_eighth_base = (std::f64::consts::PI * (d - 0.5)).cos();
        let on_eighth = {
            let squared = on_eighth_base * on_eighth_base;
            squared * squared
        };
        comb += grid_hit_weight(hit) * (on_beat + 0.25 * on_eighth);
    }
    (phase_sec, comb / total_weight)
}

/// Chooses which of the four beat positions in a bar is beat 1.
pub fn estimate_downbeat_origin(
    hits: &[GridHit],
    bpm: f64,
    phase_sec: Option<f64>,
    beats_per_bar: f64,
) -> f64 {
    let period = 60.0 / bpm.max(1.0);
    let bar_sec = period * js_round(beats_per_bar).max(1.0);
    let phase = phase_sec.unwrap_or_else(|| fit_beat_lattice(hits, bpm).0);
    if !(bar_sec > 0.0) || hits.is_empty() {
        return phase.max(0.0);
    }
    let mut first_time = f64::INFINITY;
    for hit in hits {
        if hit.time_sec.is_finite() && hit.time_sec < first_time {
            first_time = hit.time_sec;
        }
    }
    if !first_time.is_finite() {
        return phase.max(0.0);
    }
    let horizon = first_time + 48.0;
    let k_count = js_round(beats_per_bar).max(1.0) as i64;
    let mut best_origin = 0.0_f64;
    let mut best_evidence = -1.0_f64;
    for k in 0..k_count {
        let raw = phase + k as f64 * period;
        let candidate = ((raw % bar_sec) + bar_sec) % bar_sec;
        let mut evidence = 0.0_f64;
        let mut m = (((first_time - 0.05 - candidate) / bar_sec).ceil()).max(0.0) as i64;
        while candidate + m as f64 * bar_sec <= horizon + 0.05 {
            let downbeat = candidate + m as f64 * bar_sec;
            for hit in hits {
                if (hit.time_sec - downbeat).abs() <= 0.05 {
                    evidence += downbeat_hit_weight(hit);
                }
            }
            m += 1;
        }
        if evidence > best_evidence + 1e-9 {
            best_evidence = evidence;
            best_origin = candidate;
        }
    }
    best_origin
}

/// Refines the coarse hit-based tempo to hundredths of a BPM and finds the first downbeat.
pub fn estimate_drum_grid(hits: &[GridHit], duration_sec: f64) -> Option<DrumGridEstimate> {
    if hits.len() < 8 || !(duration_sec > 2.0) {
        return None;
    }
    let tempo_hits: Vec<TempoHit> = hits
        .iter()
        .map(|hit| TempoHit {
            time_sec: hit.time_sec,
            strength: hit.strength,
        })
        .collect();
    let coarse = estimate_tempo_from_hits(&tempo_hits, duration_sec)?;

    let mut center = coarse;
    let mut best_score = f64::NEG_INFINITY;
    let mut best_phase = 0.0_f64;
    for (radius, step) in [(1.5_f64, 0.02_f64), (0.03_f64, 0.002_f64)] {
        let mut pass_center = center;
        let mut pass_score = f64::NEG_INFINITY;
        let mut pass_phase = best_phase;
        let mut offset = -radius;
        while offset <= radius + 1e-9 {
            let candidate = center + offset;
            if (68.0..=186.0).contains(&candidate) {
                let (phase_sec, score) = fit_beat_lattice(hits, candidate);
                if score > pass_score {
                    pass_score = score;
                    pass_center = candidate;
                    pass_phase = phase_sec;
                }
            }
            offset += step;
        }
        center = pass_center;
        best_score = pass_score;
        best_phase = pass_phase;
    }
    if !(best_score > f64::NEG_INFINITY) {
        return None;
    }
    let bpm = js_round(center.clamp(20.0, 400.0) * 100.0) / 100.0;
    let refined = fit_beat_lattice(hits, bpm);
    let origin_sec = estimate_downbeat_origin(hits, bpm, Some(refined.0), 4.0);
    Some(DrumGridEstimate {
        bpm,
        origin_sec: js_round(origin_sec * 1000.0) / 1000.0,
    })
}

/// Estimates a practice tempo from detected hits using a 10 ms onset-strength pulse train.
pub fn estimate_tempo_from_hits(hits: &[TempoHit], duration_sec: f64) -> Option<f64> {
    if hits.len() < 8 || !(duration_sec > 2.0) {
        return None;
    }
    let resolution = 100.0_f64;
    let sections = (duration_sec / 24.0).floor().clamp(1.0, 4.0) as i64;
    let section_frames = ((duration_sec * resolution) / sections as f64)
        .floor()
        .max(1.0) as usize;
    let max_lag_frames = (resolution * (60.0 / 64.0) * 2.0).floor() as i64 + 2;
    let max_lag_frames = max_lag_frames as usize;
    let mut scores = vec![0.0_f64; 186 - 68];

    for section in 0..sections {
        let start_sec = (section as f64 * duration_sec) / sections as f64;
        let end_sec = ((section + 1) as f64 * duration_sec) / sections as f64;
        let mut pulses = vec![0.0_f32; section_frames + max_lag_frames + 2];
        for hit in hits {
            if hit.time_sec < start_sec || hit.time_sec >= end_sec {
                continue;
            }
            let frame = js_round((hit.time_sec - start_sec) * resolution) as i64;
            let raw_strength = match hit.strength {
                Some(value) if value != 0.0 && !value.is_nan() => value,
                _ => 0.5,
            };
            let weight = 0.35 + 0.65 * raw_strength.clamp(0.0, 1.0);
            if frame >= 0 && (frame as usize) < section_frames {
                let index = frame as usize;
                pulses[index] = (pulses[index] as f64).max(weight) as f32;
            }
        }
        let max_lag = max_lag_frames.min(section_frames - 1);
        let mut autocorr = vec![0.0_f64; max_lag + 1];
        for lag in 1..=max_lag {
            let mut acc = 0.0_f64;
            let limit = section_frames - lag;
            for i in 0..limit {
                let a = pulses[i] as f64;
                if a != 0.0 {
                    acc += a * pulses[i + lag] as f64;
                }
            }
            autocorr[lag] = acc;
        }
        for bpm in 68..=186 {
            let lag = (resolution * 60.0) / bpm as f64;
            let sample = |multiple: f64| -> f64 {
                let x = lag * multiple;
                if x < 1.0 || x > max_lag as f64 {
                    return 0.0;
                }
                let lo = x.floor() as usize;
                let frac = x - lo as f64;
                if lo + 1 > max_lag {
                    return autocorr.get(lo).copied().unwrap_or(0.0);
                }
                autocorr[lo] * (1.0 - frac) + autocorr[lo + 1] * frac
            };
            let score = sample(1.0) + 0.5 * sample(2.0) + 0.35 * sample(0.5);
            let prior = (-0.5 * ((bpm as f64 / 110.0).log2() / 0.85).powi(2)).exp();
            let index = (bpm - 68) as usize;
            if index < scores.len() {
                scores[index] += score * (0.75 + 0.5 * prior);
            }
        }
    }

    let mut best_index: i64 = -1;
    let mut best_score = 0.0_f64;
    for (index, value) in scores.iter().enumerate() {
        if *value > best_score {
            best_score = *value;
            best_index = index as i64;
        }
    }
    if best_index < 0 {
        return None;
    }
    let bpm = 68 + best_index;
    if best_index > 0 && (best_index as usize) < scores.len() - 1 {
        let left = scores[best_index as usize - 1];
        let center = scores[best_index as usize];
        let right = scores[best_index as usize + 1];
        let denom = left - 2.0 * center + right;
        if denom.abs() > 1e-9 {
            let delta = (0.5 * (left - right) / denom).clamp(-0.5, 0.5);
            return Some(js_round((bpm as f64 + delta) * 10.0) / 10.0);
        }
    }
    Some(bpm as f64)
}

/// Rounds/clamps to MIDI pitch formatting helper used in logs; kept for parity with TS coercion.
pub fn format_bpm_for_label(bpm: f64) -> String {
    js_number_to_string(bpm)
}
