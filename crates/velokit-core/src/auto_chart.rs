//! Auto-chart worker host logic, ported from `apps/web/src/workers/autoChart.worker.ts`.
//!
//! Contains the pure TypeScript fallback spectral-flux detector (with its percussion
//! gate and phase alignment), model window planning, cross-window hit suppression,
//! window-tail filtering and the final model result assembly. ONNX inference itself lives
//! behind the browser runtime; everything around it is deterministic and lives here.

use crate::auto_chart_post::{phase_quantize_onsets, QuantizableOnset};
use crate::drum_model::{
    collapse_hi_hat_conflicts, estimate_downbeat_origin, estimate_drum_grid, DrumGridEstimate,
    DrumModelHit, GridHit, DRUM_MODEL_DEFAULT_THRESHOLD, DRUM_MODEL_FPS, DRUM_MODEL_KEY_COUNT,
};
use crate::jsnum::js_round;
use crate::schema::DrumPad;
use crate::validators::locale_compare_ascii;
use serde::{Deserialize, Serialize};
use std::cmp::Ordering;
use std::collections::HashMap;

pub const EXPERIMENTAL_WARNING: &str = "Experimental approximate transcription: onset timing is quantized to the FFT hop grid and pad guesses use five coarse spectral bands. Review and edit every hit before practice.";
pub const MODEL_WARNING: &str = "Dettato drum model (Apache-2.0, trained on real recordings): hit times come from 50 fps neural activations and pads are folded from 61 General MIDI drum keys. Expect occasional ghost notes, double-triggered hats or cymbal bleed; review and edit before saving.";
pub const MODEL_URL: &str = "/models/dettato-drums.onnx";
pub const MODEL_WINDOW_SEC: f64 = 28.0;
pub const MODEL_CONTEXT_SEC: f64 = 2.0;

const MIN_ATTACK_FLATNESS: f64 = 0.06;
const MIN_TAIL_FLATNESS: f64 = 0.06;
const MIN_TAIL_HIGH_TO_MID: f64 = 0.12;
const FLATNESS_EPSILON: f64 = 1e-6;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum AutoChartEngine {
    Model,
    Wasm,
    Fallback,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AutoChartOnset {
    pub time_sec: f64,
    pub pad: DrumPad,
    pub velocity: f64,
    pub strength: f64,
}

impl QuantizableOnset for AutoChartOnset {
    fn q_time_sec(&self) -> f64 {
        self.time_sec
    }

    fn with_time_sec(&self, time_sec: f64) -> Self {
        Self {
            time_sec,
            ..self.clone()
        }
    }

    fn pad_key(&self) -> String {
        self.pad.as_str().to_owned()
    }

    fn q_strength(&self) -> f64 {
        self.strength
    }

    fn q_velocity(&self) -> f64 {
        self.velocity
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AutoChartResult {
    pub engine: AutoChartEngine,
    pub experimental: bool,
    pub warning: String,
    pub onsets: Vec<AutoChartOnset>,
    pub estimated_bpm: Option<f64>,
    pub grid_origin_sec: Option<f64>,
    pub analyzed_sec: f64,
    pub frame_size: f64,
    pub hop_size: f64,
    pub sample_rate: f64,
}

/// Sanitized request parameters matching `handleAnalyze`'s `safeRequest` clamping.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AutoChartRequestParams {
    pub bpm: f64,
    pub steps_per_beat: f64,
    pub sensitivity: f64,
    pub min_gap_sec: f64,
}

pub fn sanitize_request(
    bpm: f64,
    steps_per_beat: f64,
    sensitivity: f64,
    min_gap_sec: f64,
) -> AutoChartRequestParams {
    // `Math.max(0, -0)` is `+0`, while `f64::clamp` keeps negative zero.
    let bpm = if bpm.is_finite() {
        let clamped = bpm.clamp(0.0, 400.0);
        if clamped == 0.0 {
            0.0
        } else {
            clamped
        }
    } else {
        0.0
    };
    let steps_per_beat = if steps_per_beat.is_finite() {
        let clamped = js_round(steps_per_beat).clamp(0.0, 64.0);
        if clamped == 0.0 {
            0.0
        } else {
            clamped
        }
    } else {
        4.0
    };
    let sensitivity = if sensitivity.is_finite() {
        sensitivity.clamp(0.25, 4.0)
    } else {
        1.0
    };
    let min_gap_sec = if min_gap_sec.is_finite() {
        min_gap_sec.clamp(0.01, 1.0)
    } else {
        0.06
    };
    AutoChartRequestParams {
        bpm,
        steps_per_beat,
        sensitivity,
        min_gap_sec,
    }
}

#[derive(Debug, Clone)]
pub struct AutoChartInput<'a> {
    pub samples: &'a [f32],
    pub sample_rate: f64,
    pub bpm: f64,
    pub steps_per_beat: f64,
    pub sensitivity: f64,
    pub min_gap_sec: f64,
}

impl AutoChartInput<'_> {
    fn base_result(
        &self,
        frame_size: usize,
        hop_size: usize,
        analyzed_sec: f64,
    ) -> AutoChartResult {
        AutoChartResult {
            engine: AutoChartEngine::Fallback,
            experimental: true,
            warning: EXPERIMENTAL_WARNING.to_owned(),
            onsets: Vec::new(),
            estimated_bpm: if self.bpm > 0.0 { Some(self.bpm) } else { None },
            grid_origin_sec: None,
            analyzed_sec,
            frame_size: frame_size as f64,
            hop_size: hop_size as f64,
            sample_rate: self.sample_rate,
        }
    }
}

fn fft(re: &mut [f32], im: &mut [f32]) {
    let n = re.len();
    if n <= 1 || (n & (n - 1)) != 0 || im.len() != n {
        return;
    }
    let mut j = 0usize;
    for i in 1..n {
        let mut bit = n >> 1;
        while (j & bit) != 0 {
            j ^= bit;
            bit >>= 1;
            if bit == 0 {
                break;
            }
        }
        j ^= bit;
        if i < j {
            re.swap(i, j);
            im.swap(i, j);
        }
    }
    let mut length = 2usize;
    while length <= n {
        let angle = (-2.0 * std::f64::consts::PI) / length as f64;
        let w_length_re = angle.cos();
        let w_length_im = angle.sin();
        let half = length >> 1;
        let mut block = 0usize;
        while block < n {
            let mut w_re = 1.0_f64;
            let mut w_im = 0.0_f64;
            for k in 0..half {
                let even = block + k;
                let odd = even + half;
                let odd_re = re[odd] as f64 * w_re - im[odd] as f64 * w_im;
                let odd_im = re[odd] as f64 * w_im + im[odd] as f64 * w_re;
                let even_re = re[even] as f64;
                let even_im = im[even] as f64;
                re[even] = (even_re + odd_re) as f32;
                im[even] = (even_im + odd_im) as f32;
                re[odd] = (even_re - odd_re) as f32;
                im[odd] = (even_im - odd_im) as f32;
                let next_w_re = w_re * w_length_re - w_im * w_length_im;
                w_im = w_re * w_length_im + w_im * w_length_re;
                w_re = next_w_re;
            }
            block += length;
        }
        if length > n / 2 {
            break;
        }
        length <<= 1;
    }
}

fn band_for_frequency(frequency: f64) -> u8 {
    if frequency < 30.0 {
        255
    } else if frequency < 160.0 {
        0
    } else if frequency < 400.0 {
        1
    } else if frequency < 2500.0 {
        2
    } else if frequency < 6000.0 {
        3
    } else if frequency < 16000.0 {
        4
    } else {
        255
    }
}

fn classify_bands(bands: &[f64], scale: &[f64]) -> DrumPad {
    let ratio = |index: usize| -> f64 {
        let band = bands.get(index).copied().unwrap_or(0.0);
        let scale_value = scale.get(index).copied().unwrap_or(1.0);
        band / 1e-3_f64.max(scale_value)
    };
    let low = ratio(0);
    let low_mid = ratio(1);
    let mid = ratio(2);
    let high_mid = ratio(3);
    let high = ratio(4);
    let scores: [(DrumPad, f64); 6] = [
        (
            DrumPad::Kick,
            low * 1.35 + low_mid * 0.3 - high_mid * 0.05 - high * 0.1,
        ),
        (
            DrumPad::TomFloor,
            low_mid * 1.0 + low * 0.1 + mid * 0.1 - high_mid * 0.25 - high * 0.3,
        ),
        (
            DrumPad::TomMid,
            low_mid * 0.35 + mid * 0.95 - high_mid * 0.15 - high * 0.3,
        ),
        (
            DrumPad::TomHigh,
            mid * 0.9 + low_mid * 0.1 + high_mid * 0.1 - low * 0.2 - high * 0.2,
        ),
        (
            DrumPad::Snare,
            low_mid * 0.45 + mid * 0.8 + high_mid * 0.65 + high * 0.3,
        ),
        (
            DrumPad::HihatClosed,
            high * 1.0 + high_mid * 0.45 - low_mid * 0.1 - low * 0.05,
        ),
    ];
    let mut best = DrumPad::Snare;
    let mut best_score = f64::NEG_INFINITY;
    for (pad, score) in scores {
        if score > best_score {
            best = pad;
            best_score = score;
        }
    }
    best
}

fn estimate_bpm_from_flux(flux: &[f32], frame_rate: f64) -> Option<f64> {
    if flux.len() < 32 || frame_rate <= 0.0 {
        return None;
    }
    let min_lag = 1usize.max(((1.0 / 3.0) * frame_rate).floor() as usize);
    let max_lag = (flux.len() >> 1).min(frame_rate.ceil() as usize);
    if max_lag <= min_lag {
        return None;
    }
    let mut best_bpm = 0.0_f64;
    let mut best_score = 0.0_f64;
    for lag in min_lag..=max_lag {
        let mut correlation = 0.0_f64;
        let mut energy_a = 0.0_f64;
        let mut energy_b = 0.0_f64;
        for index in lag..flux.len() {
            let a = flux[index] as f64;
            let b = flux[index - lag] as f64;
            correlation += a * b;
            energy_a += a * a;
            energy_b += b * b;
        }
        let normalizer = (energy_a * energy_b).sqrt();
        if normalizer <= 1e-9 {
            continue;
        }
        let bpm = (60.0 * frame_rate) / lag as f64;
        let prior = (-0.5 * ((bpm - 118.0) / 52.0).powi(2)).exp();
        let score = (correlation / normalizer) * prior;
        if score > best_score {
            best_score = score;
            best_bpm = bpm;
        }
    }
    if best_score > 0.0 {
        Some(js_round(best_bpm * 10.0) / 10.0)
    } else {
        None
    }
}

fn median_of_window(flux: &[f32], center: usize, radius: usize) -> f64 {
    let start = center.saturating_sub(radius);
    let end = flux.len().min(center + radius + 1);
    let mut values: Vec<f32> = flux[start.min(flux.len())..end.min(flux.len())].to_vec();
    values.sort_by(|a, b| a.partial_cmp(b).unwrap_or(Ordering::Equal));
    values
        .get(values.len() / 2)
        .map(|value| *value as f64)
        .unwrap_or(0.0)
}

/// Runs the pure-TypeScript fallback annotation without progress callbacks.
pub fn run_fallback_analysis(input: &AutoChartInput<'_>) -> AutoChartResult {
    let mut report = |_progress: f64, _stage: &str| {};
    run_fallback_analysis_with_progress(input, &mut report)
}

/// Runs the fallback spectral-flux detector, reporting progress in `[0,1]` with stage labels.
pub fn run_fallback_analysis_with_progress(
    input: &AutoChartInput<'_>,
    report: &mut dyn FnMut(f64, &str),
) -> AutoChartResult {
    let samples = input.samples;
    let sample_rate = input.sample_rate;
    let frame_size: usize = if sample_rate >= 64_000.0 { 2048 } else { 1024 };
    let hop_size = frame_size >> 2;
    let analyzed_sec = if sample_rate > 0.0 {
        samples.len() as f64 / sample_rate
    } else {
        0.0
    };
    let base = input.base_result(frame_size, hop_size, analyzed_sec);
    if sample_rate < 8_000.0 || samples.len() < frame_size * 2 {
        return base;
    }

    let bins = (frame_size >> 1) + 1;
    let frame_count = (samples.len() + frame_size) / hop_size;
    let mut window = vec![0.0_f32; frame_size];
    for (index, value) in window.iter_mut().enumerate() {
        let angle = (2.0 * std::f64::consts::PI * index as f64) / frame_size as f64;
        *value = (0.5 - 0.5 * angle.cos()) as f32;
    }
    let mut band_for_bin = vec![255u8; bins];
    let mut band_bins = [0i64; 5];
    for (bin, slot) in band_for_bin.iter_mut().enumerate().skip(1) {
        let band = band_for_frequency((bin as f64 * sample_rate) / frame_size as f64);
        *slot = band;
        if band < 5 {
            band_bins[band as usize] += 1;
        }
    }

    let mut re = vec![0.0_f32; frame_size];
    let mut im = vec![0.0_f32; frame_size];
    let mut mags = vec![0.0_f32; bins];
    let mut previous_mags = vec![0.0_f32; bins];
    let mut flux = vec![0.0_f32; frame_count];
    let mut band_history = vec![0.0_f32; frame_count * 5];
    let mut band_level_history = vec![0.0_f32; frame_count * 5];
    let mut flat_history = vec![0.0_f32; frame_count];

    report(0.05, "Running fallback FFT");
    for frame in 0..frame_count {
        let start = frame * hop_size;
        for index in 0..frame_size {
            let sample = samples.get(start + index).copied().unwrap_or(0.0);
            re[index] = (sample as f64 * window[index] as f64) as f32;
            im[index] = 0.0;
        }
        fft(&mut re, &mut im);
        for bin in 0..bins {
            let real = re[bin] as f64;
            let imaginary = im[bin] as f64;
            mags[bin] = (real * real + imaginary * imaginary).sqrt() as f32;
        }
        let mut total_flux = 0.0_f64;
        let mut bands = [0.0_f64; 5];
        let mut band_squares = [0.0_f64; 5];
        let mut flat_log_sum = 0.0_f64;
        let mut flat_mag_sum = 0.0_f64;
        let mut flat_count = 0usize;
        for bin in 1..bins {
            let magnitude = mags[bin] as f64;
            let band = band_for_bin[bin];
            let current = magnitude.ln_1p();
            let previous = (previous_mags[bin] as f64).ln_1p();
            let difference = current - previous;
            if difference > 0.0 {
                total_flux += difference;
                if band < 5 {
                    bands[band as usize] += difference;
                }
            }
            if band < 5 {
                band_squares[band as usize] += magnitude * magnitude;
                let tolerant = magnitude + FLATNESS_EPSILON;
                flat_log_sum += tolerant.ln();
                flat_mag_sum += tolerant;
                flat_count += 1;
            }
        }
        flux[frame] = total_flux as f32;
        for band in 0..5 {
            let count = (band_bins[band] as f64).max(1.0);
            band_history[frame * 5 + band] = (bands[band] / count) as f32;
            band_level_history[frame * 5 + band] = (band_squares[band] / count).sqrt() as f32;
        }
        flat_history[frame] = if flat_count > 0 && flat_mag_sum > 0.0 {
            let count = flat_count as f64;
            ((flat_log_sum / count).exp() / (flat_mag_sum / count)) as f32
        } else {
            0.0
        };
        previous_mags.copy_from_slice(&mags);
        if frame % 320 == 0 {
            report(
                0.05 + 0.78 * (frame as f64 / frame_count.max(1) as f64),
                "Computing spectral flux",
            );
        }
    }

    let mut global_peak = 0.0_f64;
    for &sample in &flux {
        let value = sample as f64;
        if value > global_peak {
            global_peak = value;
        }
    }
    if global_peak <= 1e-6 {
        report(1.0, "No onsets found");
        return base;
    }

    let frame_rate = sample_rate / hop_size as f64;
    let estimated_bpm = if input.bpm > 0.0 {
        Some(input.bpm)
    } else {
        estimate_bpm_from_flux(&flux, frame_rate)
    };
    let sensitivity = if input.sensitivity == 0.0 || input.sensitivity.is_nan() {
        1.0
    } else {
        input.sensitivity
    };
    let sensitivity = sensitivity.clamp(0.25, 4.0);
    let radius = 2usize.max(js_round(0.05 * frame_rate) as usize);
    // `Math.max(0, NaN)` stays NaN in JS, which disables the gap comparison below.
    let clamped_gap = if input.min_gap_sec.is_nan() {
        f64::NAN
    } else {
        0.0_f64.max(input.min_gap_sec)
    };
    let min_gap_frames = js_round(clamped_gap * frame_rate);
    let noise_floor = (global_peak * 0.035) / sensitivity;
    let mut peak_frames: Vec<(usize, f64)> = Vec::new();

    report(0.86, "Picking onset peaks");
    if frame_count >= 2 {
        for frame in 1..frame_count - 1 {
            let value = flux[frame] as f64;
            if value <= noise_floor {
                continue;
            }
            if value < flux[frame - 1] as f64 || value < flux[frame + 1] as f64 {
                continue;
            }
            let median = median_of_window(&flux, frame, radius);
            let threshold = (median * 1.75) / sensitivity + noise_floor;
            if value <= threshold {
                continue;
            }
            if let Some(last) = peak_frames.last_mut() {
                if ((frame - last.0) as f64) < min_gap_frames {
                    if value > last.1 {
                        last.0 = frame;
                        last.1 = value;
                    }
                    continue;
                }
            }
            peak_frames.push((frame, value));
        }
    }
    if peak_frames.is_empty() {
        let mut result = base;
        result.estimated_bpm = estimated_bpm.or(result.estimated_bpm);
        return result;
    }

    let band_level = |frame: usize, band: usize| -> f64 {
        band_level_history
            .get(frame * 5 + band)
            .copied()
            .unwrap_or(0.0) as f64
    };
    let band_energy = |frame: usize, band: usize| -> f64 {
        let level = band_level(frame, band);
        level * level * band_bins[band] as f64
    };
    let flatness_scale = 1.0 / sensitivity.sqrt();
    let min_attack_flatness = 0.4_f64.min(0.03_f64.max(MIN_ATTACK_FLATNESS * flatness_scale));
    let min_tail_flatness = 0.4_f64.min(0.03_f64.max(MIN_TAIL_FLATNESS * flatness_scale));
    let tail_flat_offset = 1usize.max(js_round(0.05 * frame_rate) as usize);
    let tail_ratio_offset = 1usize.max(js_round(0.04 * frame_rate) as usize);
    let decay_offset = 1usize.max(js_round(0.10 * frame_rate) as usize);
    let pre_offset = 1usize.max(js_round(0.03 * frame_rate) as usize);

    let is_percussive = |frame: usize| -> bool {
        let attack_flatness = flat_history.get(frame).copied().unwrap_or(0.0) as f64;
        if attack_flatness >= min_attack_flatness {
            let flat_start = (frame_count - 1).min(frame + tail_flat_offset);
            let mut tail_flatness = 0.0_f64;
            let flat_end = frame_count.min(flat_start + 3);
            for &index in
                &flat_history[flat_start.min(flat_history.len())..flat_end.min(flat_history.len())]
            {
                tail_flatness = tail_flatness.max(index as f64);
            }
            let ratio_start = (frame_count - 1).min(frame + tail_ratio_offset);
            let mut high_to_mid = 0.0_f64;
            let ratio_end = frame_count.min(ratio_start + 3);
            for index in ratio_start..ratio_end {
                let high = band_energy(index, 3) + band_energy(index, 4);
                let mid = band_energy(index, 2);
                high_to_mid = high_to_mid.max(high / (mid + 1e-9));
            }
            if tail_flatness >= min_tail_flatness && high_to_mid >= MIN_TAIL_HIGH_TO_MID {
                return true;
            }
        }
        let low_flux = band_history.get(frame * 5).copied().unwrap_or(0.0) as f64;
        let other_flux = [1usize, 2, 3, 4]
            .iter()
            .map(|band| band_history.get(frame * 5 + band).copied().unwrap_or(0.0) as f64)
            .sum::<f64>();
        if low_flux < 0.15 / sensitivity || low_flux < other_flux * 0.8 {
            return false;
        }
        let mut peak_level = 0.0_f64;
        for index in frame..frame_count.min(frame + 3) {
            peak_level = peak_level.max(band_level(index, 0));
        }
        let tail_start = (frame_count - 1).min(frame + decay_offset);
        let mut tail_level = 0.0_f64;
        for index in tail_start..frame_count.min(tail_start + 3) {
            tail_level = tail_level.max(band_level(index, 0));
        }
        let pre_start = frame.saturating_sub(pre_offset);
        let mut pre_sum = 0.0_f64;
        for index in pre_start..frame {
            pre_sum += band_level(index, 0);
        }
        let pre_level = pre_sum / 1.0_f64.max((frame - pre_start) as f64);
        peak_level > 0.0 && peak_level >= 1.8 * pre_level && tail_level <= 0.45 * peak_level
    };
    let kept_peaks: Vec<(usize, f64)> = peak_frames
        .into_iter()
        .filter(|(frame, _)| is_percussive(*frame))
        .collect();
    if kept_peaks.is_empty() {
        let mut result = base;
        result.estimated_bpm = if input.bpm > 0.0 {
            Some(input.bpm)
        } else {
            None
        };
        return result;
    }

    let mut band_scale = [1.0_f64; 5];
    for (band, scale_value) in band_scale.iter_mut().enumerate() {
        let mut values: Vec<f64> = kept_peaks
            .iter()
            .map(|(frame, _)| band_history.get(frame * 5 + band).copied().unwrap_or(0.0) as f64)
            .collect();
        values.sort_by(|a, b| a.partial_cmp(b).unwrap_or(Ordering::Equal));
        let index = if values.is_empty() {
            0
        } else {
            (values.len().saturating_sub(1))
                .min((values.len() as f64 * 0.9).ceil().max(0.0) as usize - 1)
        };
        *scale_value = 1e-3_f64.max(values.get(index).copied().unwrap_or(0.0));
    }

    let mut sorted_flux: Vec<f64> = kept_peaks.iter().map(|(_, value)| *value).collect();
    sorted_flux.sort_by(|a, b| a.partial_cmp(b).unwrap_or(Ordering::Equal));
    let p95_index = if sorted_flux.is_empty() {
        0
    } else {
        (sorted_flux.len().saturating_sub(1))
            .min((sorted_flux.len() as f64 * 0.95).ceil().max(0.0) as usize - 1)
    };
    let p95 = 1e-6_f64.max(sorted_flux.get(p95_index).copied().unwrap_or(global_peak));

    let mut onsets: Vec<AutoChartOnset> = kept_peaks
        .iter()
        .map(|(frame, value)| {
            let center_sample = (*frame * hop_size + frame_size / 2) as f64;
            let time_sec = analyzed_sec.min(0.0_f64.max(center_sample / sample_rate));
            let mut bands = [0.0_f64; 5];
            for (band, slot) in bands.iter_mut().enumerate() {
                *slot = band_history.get(frame * 5 + band).copied().unwrap_or(0.0) as f64;
            }
            let normalized = 1.25_f64.min(*value / p95) / 1.25;
            let velocity = 1.0_f64.min(0.0_f64.max(0.38 + 0.62 * normalized.sqrt()));
            AutoChartOnset {
                time_sec,
                pad: classify_bands(&bands, &band_scale),
                velocity: js_round(velocity * 1000.0) / 1000.0,
                strength: js_round(1.0_f64.min(*value / global_peak) * 10_000.0) / 10_000.0,
            }
        })
        .collect();

    if let Some(bpm) = estimated_bpm {
        if input.steps_per_beat > 0.0 {
            onsets = phase_quantize_onsets(&onsets, bpm, input.steps_per_beat, Some(analyzed_sec));
        }
    }

    report(1.0, "Analysis complete");
    AutoChartResult {
        engine: AutoChartEngine::Fallback,
        experimental: true,
        warning: EXPERIMENTAL_WARNING.to_owned(),
        onsets,
        estimated_bpm,
        grid_origin_sec: None,
        analyzed_sec,
        frame_size: frame_size as f64,
        hop_size: hop_size as f64,
        sample_rate,
    }
}

// ---------------------------------------------------------------------------
// Model window planning and result assembly
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelWindow {
    pub win_start: f64,
    pub win_end: f64,
    pub keep_start: f64,
    pub keep_end: f64,
}

pub fn build_model_windows(duration_sec: f64) -> Vec<ModelWindow> {
    let mut windows = Vec::new();
    let mut covered = 0.0_f64;
    let mut guard = 0usize;
    while covered < duration_sec - 1e-3 && guard < 512 {
        guard += 1;
        let mut win_start = 0.0_f64.max(covered - MODEL_CONTEXT_SEC);
        let is_final = win_start + MODEL_WINDOW_SEC >= duration_sec;
        let win_end = if is_final {
            duration_sec
        } else {
            win_start + MODEL_WINDOW_SEC
        };
        if is_final && win_end - win_start < 8.0 && covered > 0.0 {
            win_start = 0.0_f64.max(duration_sec - MODEL_WINDOW_SEC);
        }
        let mut keep_end = if is_final {
            duration_sec
        } else {
            win_end - MODEL_CONTEXT_SEC
        };
        if keep_end <= covered + 1e-6 {
            break;
        }
        if is_final && keep_end - covered > 0.0 {
            keep_end = keep_end.min(duration_sec);
        }
        if win_end - win_start <= 0.05 {
            break;
        }
        windows.push(ModelWindow {
            win_start,
            win_end,
            keep_start: covered,
            keep_end,
        });
        covered = keep_end;
    }
    windows
}

/// Keeps only the stronger hit among same-pad hits closer than `min_gap_sec` (minimum
/// 10 ms), grouping by pad first, then ordering by time and pad.
pub fn suppress_across_windows(hits: &[DrumModelHit], min_gap_sec: f64) -> Vec<DrumModelHit> {
    // JS `Math.max(0.01, NaN)` is NaN, so no pair can be closer than the gap.
    let min_gap = if min_gap_sec.is_nan() {
        f64::NAN
    } else {
        0.01_f64.max(min_gap_sec)
    };
    let mut by_pad: HashMap<DrumPad, Vec<DrumModelHit>> = HashMap::new();
    for hit in hits {
        by_pad.entry(hit.pad).or_default().push(hit.clone());
    }
    let mut kept: Vec<DrumModelHit> = Vec::new();
    for (_, mut list) in by_pad {
        list.sort_by(|a, b| {
            b.strength
                .partial_cmp(&a.strength)
                .unwrap_or(Ordering::Equal)
                .then_with(|| {
                    a.time_sec
                        .partial_cmp(&b.time_sec)
                        .unwrap_or(Ordering::Equal)
                })
        });
        let mut accepted: Vec<DrumModelHit> = Vec::new();
        for hit in list {
            if accepted
                .iter()
                .any(|other| (other.time_sec - hit.time_sec).abs() < min_gap)
            {
                continue;
            }
            accepted.push(hit);
        }
        kept.extend(accepted);
    }
    kept.sort_by(|a, b| {
        a.time_sec
            .partial_cmp(&b.time_sec)
            .unwrap_or(Ordering::Equal)
            .then_with(|| locale_compare_ascii(a.pad.as_str(), b.pad.as_str()))
    });
    kept
}

/// Number of model frames for a resampled window, matching the worker's frame clamp.
pub fn model_window_frame_count(seg16_len: usize, seg44_len: usize) -> usize {
    let frames_from_16k = seg16_len / 160;
    let frames_from_44k = if seg44_len == 0 {
        0
    } else {
        ((seg44_len - 1) / 441) + 1
    };
    frames_from_16k.min(frames_from_44k)
}

/// Selects local hits inside a window's keep range and rounds their global timestamps.
pub fn filter_model_window_hits(
    local_hits: &[DrumModelHit],
    seg_start_sec: f64,
    window: &ModelWindow,
    duration_sec: f64,
) -> Vec<DrumModelHit> {
    let mut out = Vec::new();
    let in_final_tail = window.win_end >= duration_sec - 1e-6;
    for hit in local_hits {
        let time_sec = seg_start_sec + hit.time_sec;
        if time_sec < window.keep_start - 1e-6 {
            continue;
        }
        if if in_final_tail {
            time_sec > window.keep_end + 1e-6
        } else {
            time_sec >= window.keep_end - 1e-6
        } {
            continue;
        }
        let clamped = duration_sec.min(0.0_f64.max(time_sec));
        out.push(DrumModelHit {
            time_sec: js_round(clamped * 10_000.0) / 10_000.0,
            ..hit.clone()
        });
    }
    out
}

fn grid_hits_from_onsets(onsets: &[AutoChartOnset]) -> Vec<GridHit> {
    onsets
        .iter()
        .map(|onset| GridHit {
            time_sec: onset.time_sec,
            pad: onset.pad,
            strength: Some(onset.strength),
            velocity: Some(onset.velocity),
        })
        .collect()
}

fn round_origin(origin: f64) -> f64 {
    js_round(origin * 1000.0) / 1000.0
}

fn estimate_onset_origin(onsets: &[AutoChartOnset], bpm: f64) -> f64 {
    let grid_hits = grid_hits_from_onsets(onsets);
    estimate_downbeat_origin(&grid_hits, bpm, None, 4.0)
}

/// Final model post-processing: cross-window suppression, hi-hat collapse, tempo/origin
/// estimation, optional phase quantization and result envelope assembly.
pub fn finalize_model_analysis(
    hits: &[DrumModelHit],
    duration_sec: f64,
    sample_rate: f64,
    request_bpm: f64,
    steps_per_beat: f64,
    min_gap_sec: f64,
) -> AutoChartResult {
    let suppressed = suppress_across_windows(hits, min_gap_sec);
    let collapsed = collapse_hi_hat_conflicts(&suppressed, 0.035);
    let mut onsets: Vec<AutoChartOnset> = collapsed
        .into_iter()
        .map(|hit| AutoChartOnset {
            time_sec: hit.time_sec,
            pad: hit.pad,
            velocity: hit.velocity,
            strength: hit.strength,
        })
        .collect();
    let mut estimated_bpm = if request_bpm > 0.0 {
        Some(request_bpm)
    } else {
        None
    };
    let mut grid_origin_sec: Option<f64> = None;
    if request_bpm > 0.0 {
        grid_origin_sec = if !onsets.is_empty() {
            Some(round_origin(estimate_onset_origin(&onsets, request_bpm)))
        } else {
            None
        };
    } else {
        let grid_hits = grid_hits_from_onsets(&onsets);
        if let Some(DrumGridEstimate { bpm, origin_sec }) =
            estimate_drum_grid(&grid_hits, duration_sec)
        {
            estimated_bpm = Some(bpm);
            grid_origin_sec = Some(origin_sec);
        }
    }
    if let Some(bpm) = estimated_bpm {
        if steps_per_beat > 0.0 {
            onsets = phase_quantize_onsets(&onsets, bpm, steps_per_beat, Some(duration_sec));
            if !onsets.is_empty() {
                grid_origin_sec = Some(round_origin(estimate_onset_origin(&onsets, bpm)));
            }
        }
    }
    let analyzed_sec = js_round(duration_sec * 100.0) / 100.0;
    AutoChartResult {
        engine: AutoChartEngine::Model,
        experimental: true,
        warning: MODEL_WARNING.to_owned(),
        onsets,
        estimated_bpm,
        grid_origin_sec,
        analyzed_sec,
        frame_size: 0.0,
        hop_size: js_round(1000.0 / DRUM_MODEL_FPS),
        sample_rate,
    }
}

/// Adds the downbeat grid origin for engines that only returned a tempo.
pub fn with_grid_origin(mut result: AutoChartResult) -> AutoChartResult {
    if result.grid_origin_sec.is_some()
        || result.estimated_bpm.is_none()
        || result.onsets.is_empty()
    {
        return result;
    }
    let bpm = result.estimated_bpm.unwrap_or(120.0);
    result.grid_origin_sec = Some(round_origin(estimate_onset_origin(&result.onsets, bpm)));
    result
}

/// Model threshold after sensitivity scaling (`DRUM_MODEL_DEFAULT_THRESHOLD / sensitivity`).
pub fn model_threshold(sensitivity: f64) -> f64 {
    0.95_f64.min(0.15_f64.max(DRUM_MODEL_DEFAULT_THRESHOLD / sensitivity))
}

/// Normalizes a WASM detector envelope's onset list and result fields, mirroring
/// `runWasmAnalysis`'s data handling for callers decoding the JSON themselves.
pub fn validate_wasm_onset(
    time_sec: Option<f64>,
    pad: &str,
    velocity: Option<f64>,
    strength: Option<f64>,
) -> Option<AutoChartOnset> {
    let time = time_sec?;
    if !time.is_finite() {
        return None;
    }
    let pad = DrumPad::from_id(pad)?;
    Some(AutoChartOnset {
        time_sec: 0.0_f64.max(time),
        pad,
        velocity: velocity.unwrap_or(0.65),
        strength: strength.unwrap_or(0.5),
    })
}

fn js_truthy(value: &serde_json::Value) -> bool {
    match value {
        serde_json::Value::Null => false,
        serde_json::Value::Bool(flag) => *flag,
        serde_json::Value::Number(number) => number.as_f64().map(|v| v != 0.0).unwrap_or(true),
        serde_json::Value::String(text) => !text.is_empty(),
        serde_json::Value::Array(_) | serde_json::Value::Object(_) => true,
    }
}

/// Decodes the JSON envelope returned by the WASM onset detector exactly like
/// `runWasmAnalysis`: a failed parse or rejected envelope returns `None`, invalid
/// onset entries are skipped and missing result fields fall back to the worker defaults.
pub fn parse_wasm_result_json(raw: &str, request_sample_rate: f64) -> Option<AutoChartResult> {
    let envelope: serde_json::Value = serde_json::from_str(raw).ok()?;
    let envelope = envelope.as_object()?;
    if !envelope.get("ok").map(js_truthy).unwrap_or(false) {
        return None;
    }
    let data = envelope.get("data")?;
    if !js_truthy(data) {
        return None;
    }
    let data = data.as_object()?;
    let raw_onsets = match data.get("onsets") {
        Some(serde_json::Value::Array(items)) => items,
        _ => return None,
    };
    let mut onsets = Vec::with_capacity(raw_onsets.len());
    for onset in raw_onsets {
        // `null.time_sec` throws inside the worker's try block, rejecting the whole envelope.
        if onset.is_null() {
            return None;
        }
        let Some(entry) = onset.as_object() else {
            continue;
        };
        let Some(serde_json::Value::Number(time)) = entry.get("time_sec") else {
            continue;
        };
        let Some(time) = time.as_f64() else {
            continue;
        };
        if !time.is_finite() {
            continue;
        }
        let Some(serde_json::Value::String(pad)) = entry.get("pad") else {
            continue;
        };
        let Some(pad) = DrumPad::from_id(pad) else {
            continue;
        };
        let velocity = match entry.get("velocity") {
            Some(serde_json::Value::Number(value)) => value.as_f64()?,
            _ => 0.65,
        };
        let strength = match entry.get("strength") {
            Some(serde_json::Value::Number(value)) => value.as_f64()?,
            _ => 0.5,
        };
        onsets.push(AutoChartOnset {
            time_sec: 0.0_f64.max(time),
            pad,
            velocity,
            strength,
        });
    }
    let warning = match data.get("warning") {
        Some(serde_json::Value::String(text)) => text.clone(),
        _ => EXPERIMENTAL_WARNING.to_owned(),
    };
    let estimated_bpm = match data.get("estimated_bpm") {
        Some(serde_json::Value::Number(value)) => value.as_f64().filter(|v| v.is_finite()),
        _ => None,
    };
    let number_or = |key: &str, default: f64| -> f64 {
        match data.get(key) {
            Some(serde_json::Value::Number(value)) => value.as_f64().unwrap_or(default),
            _ => default,
        }
    };
    Some(AutoChartResult {
        engine: AutoChartEngine::Wasm,
        experimental: true,
        warning,
        onsets,
        estimated_bpm,
        grid_origin_sec: None,
        analyzed_sec: number_or("analyzed_sec", 0.0),
        frame_size: number_or("frame_size", 1024.0),
        hop_size: number_or("hop_size", 256.0),
        sample_rate: number_or("sample_rate", request_sample_rate),
    })
}

/// Key count exported so worker adapters can size model outputs consistently.
pub const MODEL_KEY_COUNT: usize = DRUM_MODEL_KEY_COUNT;
