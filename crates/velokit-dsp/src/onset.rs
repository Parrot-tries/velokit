//! Experimental local auto-charting DSP.
//!
//! Pipeline: Hann-windowed STFT -> log-magnitude spectral flux across five bands ->
//! adaptive local-median peak picking -> spectral-flatness percussion gate ->
//! normalized-band heuristic pad classification -> optional beat-grid quantization.
//! This is deliberately simple and deterministic. It is an approximate transcription
//! aid, not a source-separation or transcription model. The percussion gate keeps
//! broadband, noise-like drum attacks and fast-decaying low-frequency kicks, so tonal
//! instruments such as pianos, strings and vocals alone do not produce drum hits.

use crate::schema::DrumPad;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::f64::consts::PI;

pub const EXPERIMENTAL_WARNING: &str = "Experimental approximate transcription: onset timing is quantized to the FFT hop grid and pad guesses use five coarse spectral bands. Review and edit every hit before practice.";

/// Minimum spectral flatness at a peak for a broadband percussive attack, scaled by
/// sensitivity. Tonal instruments (piano, strings, voices) sit far below this.
const MIN_ATTACK_FLATNESS: f32 = 0.06;
/// Drums stay noise-like for the next 50 ms; plucked and struck strings turn tonal
/// immediately after the pick attack, so their flatness collapses.
const MIN_TAIL_FLATNESS: f32 = 0.06;
/// Ratio of high-band (2.5-16 kHz) to mid-band (0.4-2.5 kHz) energy 40 ms after the
/// attack. Drum noise rings on in the highs; string overtones ring in the mids.
const MIN_TAIL_HIGH_TO_MID: f32 = 0.12;
const FLATNESS_EPSILON: f32 = 1e-6;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct OnsetCandidate {
    pub time_sec: f64,
    pub pad: DrumPad,
    pub velocity: f32,
    pub strength: f32,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct OnsetDetection {
    pub experimental: bool,
    pub warning: String,
    pub onsets: Vec<OnsetCandidate>,
    pub estimated_bpm: Option<f32>,
    pub analyzed_sec: f32,
    pub sample_rate: u32,
    pub frame_size: usize,
    pub hop_size: usize,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct OnsetOptions {
    /// FFT size. Rounded up to a power of two and clamped to 256..=4096.
    pub frame_size: Option<usize>,
    /// Hop size in samples. Defaults to 25% of the frame size.
    pub hop_size: Option<usize>,
    /// Multiplies peak sensitivity; 1.0 is the calibrated default.
    pub sensitivity: f32,
    /// Minimum spacing between accepted onsets.
    pub min_gap_sec: f32,
}

impl Default for OnsetOptions {
    fn default() -> Self {
        Self {
            frame_size: None,
            hop_size: None,
            sensitivity: 1.0,
            min_gap_sec: 0.06,
        }
    }
}

#[derive(Debug, Clone, Copy)]
struct Peak {
    frame: usize,
    flux: f32,
}

#[inline]
fn round4(value: f32) -> f32 {
    (value * 10_000.0).round() / 10_000.0
}

/// In-place radix-2 Cooley-Tukey FFT. `re` and `im` must share a power-of-two length.
fn fft(re: &mut [f32], im: &mut [f32]) {
    let n = re.len();
    if n <= 1 || im.len() != n || !n.is_power_of_two() {
        return;
    }

    let mut j = 0usize;
    for i in 1..n {
        let mut bit = n >> 1;
        while j & bit != 0 {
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
        let angle = -2.0 * PI / length as f64;
        let (sin_half, cos_half) = (angle * 0.5).sin_cos();
        // Double-angle identities keep the twiddle recurrence in f32.
        let w_len_re = (1.0 - 2.0 * sin_half * sin_half) as f32;
        let w_len_im = (2.0 * sin_half * cos_half) as f32;
        let half = length / 2;
        let mut block = 0usize;
        while block < n {
            let mut w_re = 1.0f32;
            let mut w_im = 0.0f32;
            for k in 0..half {
                let even = block + k;
                let odd = even + half;
                let odd_re = re[odd] * w_re - im[odd] * w_im;
                let odd_im = re[odd] * w_im + im[odd] * w_re;
                let even_re = re[even];
                let even_im = im[even];
                re[even] = even_re + odd_re;
                im[even] = even_im + odd_im;
                re[odd] = even_re - odd_re;
                im[odd] = even_im - odd_im;
                let next_w_re = w_re * w_len_re - w_im * w_len_im;
                let w_im_next = w_re * w_len_im + w_im * w_len_re;
                w_re = next_w_re;
                w_im = w_im_next;
            }
            block += length;
        }
        length <<= 1;
    }
}

fn band_for_bin(bin: usize, frame_size: usize, sample_rate: u32) -> Option<usize> {
    let frequency = bin as f32 * sample_rate as f32 / frame_size as f32;
    if frequency < 30.0 {
        None
    } else if frequency < 160.0 {
        Some(0)
    } else if frequency < 400.0 {
        Some(1)
    } else if frequency < 2_500.0 {
        Some(2)
    } else if frequency < 6_000.0 {
        Some(3)
    } else if frequency < 16_000.0 {
        Some(4)
    } else {
        None
    }
}

/// Heuristic five-band pad classifier. Each band's mean flux is divided by the
/// 90th percentile of that band across the detected peaks, so wide high-frequency
/// bands no longer dominate every hit and snare labels. Returns a canonical pad
/// for an onset's normalized band flux.
fn classify_bands(bands: [f32; 5], scale: [f32; 5]) -> DrumPad {
    let low = bands[0] / scale[0].max(1e-3);
    let low_mid = bands[1] / scale[1].max(1e-3);
    let mid = bands[2] / scale[2].max(1e-3);
    let high_mid = bands[3] / scale[3].max(1e-3);
    let high = bands[4] / scale[4].max(1e-3);
    let scores: [(DrumPad, f32); 6] = [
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
    scores
        .iter()
        .copied()
        .max_by(|a, b| a.1.total_cmp(&b.1))
        .map(|(pad, _)| pad)
        .unwrap_or(DrumPad::Snare)
}

fn estimate_bpm_from_flux(flux: &[f32], frame_rate: f32) -> Option<f32> {
    if flux.len() < 32 || frame_rate <= 0.0 {
        return None;
    }
    // Lags span 180 BPM (one third of a second per beat) down to 60 BPM (one second per beat).
    let min_lag = (frame_rate / 3.0).floor().max(1.0) as usize;
    let max_lag = (frame_rate.ceil() as usize).min(flux.len() / 2);
    if max_lag <= min_lag {
        return None;
    }

    let mut best_bpm = 0.0f32;
    let mut best_score = 0.0f32;
    for lag in min_lag..=max_lag {
        let mut correlation = 0.0f32;
        let mut energy_a = 0.0f32;
        let mut energy_b = 0.0f32;
        for index in lag..flux.len() {
            let a = flux[index];
            let b = flux[index - lag];
            correlation += a * b;
            energy_a += a * a;
            energy_b += b * b;
        }
        let normalizer = (energy_a * energy_b).sqrt();
        if normalizer <= 1e-9 {
            continue;
        }
        let bpm = 60.0 * frame_rate / lag as f32;
        // Mild prior toward common practice tempos to resolve octave ambiguity.
        let prior = (-0.5 * ((bpm - 118.0) / 52.0).powi(2)).exp();
        let score = (correlation / normalizer) * prior;
        if score > best_score {
            best_score = score;
            best_bpm = bpm;
        }
    }

    if best_score > 0.0 {
        Some((best_bpm * 10.0).round() / 10.0)
    } else {
        None
    }
}

/// Quantizes onsets to the nearest `1 / steps_per_beat` of a quarter-note beat.
/// Onsets landing on the same grid slot and pad collapse to the strongest hit.
pub fn quantize_onsets(
    onsets: &[OnsetCandidate],
    bpm: f32,
    steps_per_beat: u32,
) -> Vec<OnsetCandidate> {
    if !(bpm.is_finite() && bpm > 0.0) || steps_per_beat == 0 {
        return onsets.to_vec();
    }
    let step_sec = 60.0 / f64::from(bpm) / f64::from(steps_per_beat);
    if !(step_sec.is_finite() && step_sec > 0.0) {
        return onsets.to_vec();
    }

    let mut slots: BTreeMap<(i64, DrumPad), OnsetCandidate> = BTreeMap::new();
    for onset in onsets {
        let grid_index = if onset.time_sec > 0.0 {
            (onset.time_sec / step_sec).round() as i64
        } else {
            0
        };
        let quantized = OnsetCandidate {
            time_sec: grid_index as f64 * step_sec,
            pad: onset.pad,
            velocity: onset.velocity,
            strength: onset.strength,
        };
        slots
            .entry((grid_index, onset.pad))
            .and_modify(|existing| {
                if quantized.strength > existing.strength {
                    *existing = quantized.clone();
                }
            })
            .or_insert(quantized);
    }

    slots.into_values().collect()
}

/// Runs onset detection, heuristic pad classification and optional quantization.
///
/// Pass `bpm <= 0.0` to estimate tempo from the spectral-flux autocorrelation. Pass
/// `steps_per_beat = 0` to skip grid quantization. Invalid or too-short inputs return an
/// empty detection with the experimental warning intact.
pub fn detect_onsets(
    samples: &[f32],
    sample_rate: u32,
    bpm: f32,
    steps_per_beat: u32,
    options: OnsetOptions,
) -> OnsetDetection {
    let default_frame = if sample_rate >= 64_000 { 2048 } else { 1024 };
    let frame_size = options
        .frame_size
        .unwrap_or(default_frame)
        .next_power_of_two()
        .clamp(256, 4096);
    let hop_size = options
        .hop_size
        .unwrap_or(frame_size / 4)
        .clamp(1, frame_size);
    let analyzed_sec = if sample_rate > 0 {
        samples.len() as f32 / sample_rate as f32
    } else {
        0.0
    };

    let empty = |estimated_bpm: Option<f32>| OnsetDetection {
        experimental: true,
        warning: EXPERIMENTAL_WARNING.to_owned(),
        onsets: Vec::new(),
        estimated_bpm,
        analyzed_sec,
        sample_rate,
        frame_size,
        hop_size,
    };

    if sample_rate < 8_000 || samples.len() < frame_size * 2 {
        return empty(None);
    }

    let bins = frame_size / 2 + 1;
    let frame_count = (samples.len() + frame_size) / hop_size;
    let window: Vec<f32> = (0..frame_size)
        .map(|index| {
            let phase = 2.0 * std::f32::consts::PI * index as f32 / frame_size as f32;
            0.5 - 0.5 * phase.cos()
        })
        .collect();

    // Classification uses mean flux per bin in each band. Raw sums bias wide bands
    // (high frequencies contain hundreds of bins) over narrow low-frequency bands.
    let mut band_bins = [0usize; 5];
    for bin in 1..bins {
        if let Some(band) = band_for_bin(bin, frame_size, sample_rate) {
            band_bins[band] += 1;
        }
    }

    let mut re = vec![0.0f32; frame_size];
    let mut im = vec![0.0f32; frame_size];
    let mut magnitudes = vec![0.0f32; bins];
    let mut previous_magnitudes = vec![0.0f32; bins];

    let mut flux_history = vec![0.0f32; frame_count];
    let mut band_history = vec![[0.0f32; 5]; frame_count];
    let mut band_level_history = vec![[0.0f32; 5]; frame_count];
    let mut flat_history = vec![0.0f32; frame_count];

    for frame in 0..frame_count {
        let start = frame * hop_size;
        for index in 0..frame_size {
            let sample = samples.get(start + index).copied().unwrap_or(0.0);
            re[index] = sample * window[index];
            im[index] = 0.0;
        }
        fft(&mut re, &mut im);
        for bin in 0..bins {
            magnitudes[bin] = (re[bin] * re[bin] + im[bin] * im[bin]).sqrt();
        }

        let mut total_flux = 0.0f32;
        let mut bands = [0.0f32; 5];
        let mut band_mag = [0.0f32; 5];
        let mut flat_log_sum = 0.0f32;
        let mut flat_mag_sum = 0.0f32;
        let mut flat_count = 0u32;
        for bin in 1..bins {
            let magnitude = magnitudes[bin];
            let band = band_for_bin(bin, frame_size, sample_rate);
            let current = (1.0 + magnitude).ln();
            let previous = (1.0 + previous_magnitudes[bin]).ln();
            let difference = (current - previous).max(0.0);
            if difference > 0.0 {
                total_flux += difference;
                if let Some(index) = band {
                    bands[index] += difference;
                }
            }
            if let Some(index) = band {
                band_mag[index] += magnitude * magnitude;
                let tolerant = magnitude + FLATNESS_EPSILON;
                flat_log_sum += tolerant.ln();
                flat_mag_sum += tolerant;
                flat_count += 1;
            }
        }
        for band in 0..5 {
            let count = band_bins[band].max(1) as f32;
            bands[band] /= count;
            band_level_history[frame][band] = (band_mag[band] / count).sqrt();
        }
        flat_history[frame] = if flat_count > 0 && flat_mag_sum > 0.0 {
            let count = flat_count as f32;
            (flat_log_sum / count).exp() / (flat_mag_sum / count)
        } else {
            0.0
        };
        flux_history[frame] = total_flux;
        band_history[frame] = bands;
        std::mem::swap(&mut previous_magnitudes, &mut magnitudes);
    }

    let global_peak = flux_history
        .iter()
        .copied()
        .fold(0.0f32, |maximum, value| maximum.max(value));
    if global_peak <= 1e-6 {
        return empty(if bpm > 0.0 { Some(bpm) } else { None });
    }

    let frame_rate = sample_rate as f32 / hop_size as f32;
    let estimated_bpm = if bpm.is_finite() && bpm > 0.0 {
        Some(bpm)
    } else {
        estimate_bpm_from_flux(&flux_history, frame_rate)
    };

    let sensitivity = options.sensitivity.clamp(0.25, 4.0);
    let radius = ((0.05 * sample_rate as f32 / hop_size as f32).round() as usize).max(2);
    let min_gap_frames = ((options.min_gap_sec.max(0.0) * frame_rate).round() as usize).max(1);
    let noise_floor = global_peak * 0.035 / sensitivity;
    let mut scratch: Vec<f32> = Vec::with_capacity(radius * 2 + 1);
    let mut peaks: Vec<Peak> = Vec::new();

    for frame in 1..frame_count.saturating_sub(1) {
        let value = flux_history[frame];
        if value <= noise_floor {
            continue;
        }
        let left = flux_history[frame - 1];
        let right = flux_history[frame + 1];
        if value < left || value < right {
            continue;
        }

        let window_start = frame.saturating_sub(radius);
        let window_end = (frame + radius + 1).min(frame_count);
        scratch.clear();
        scratch.extend_from_slice(&flux_history[window_start..window_end]);
        scratch.sort_by(|a, b| a.total_cmp(b));
        let median = scratch.get(scratch.len() / 2).copied().unwrap_or(0.0);
        let threshold = median * (1.75 / sensitivity) + noise_floor;
        if value <= threshold {
            continue;
        }

        if let Some(last) = peaks.last_mut() {
            if frame.saturating_sub(last.frame) < min_gap_frames {
                if value > last.flux {
                    last.frame = frame;
                    last.flux = value;
                }
                continue;
            }
        }
        peaks.push(Peak { frame, flux: value });
    }

    // Percussion gate. A drum attack is broadband and noise-like (high spectral flatness),
    // and it stays noise-like for the next 50 ms while string attacks turn tonal at once.
    // Its high-band noise also rings on longer than its mid-band body (high/mid energy
    // ratio 40 ms later). Pianos, plucked strings and voices fail these checks, which keeps
    // drumless tracks free of synthetic drum hits. An isolated, click-less kick drum is the
    // exception: its energy sits in the low band, so accept it separately when it dominates
    // the flux, jumps sharply above the preceding level and decays quickly.
    let flatness_scale = 1.0 / sensitivity.sqrt();
    let min_attack_flatness = (MIN_ATTACK_FLATNESS * flatness_scale).clamp(0.03, 0.40);
    let min_tail_flatness = (MIN_TAIL_FLATNESS * flatness_scale).clamp(0.03, 0.40);
    let tail_flat_offset = ((0.05 * frame_rate).round() as usize).max(1);
    let tail_ratio_offset = ((0.04 * frame_rate).round() as usize).max(1);
    let decay_frames = ((0.10 * frame_rate).round() as usize).max(1);
    let pre_frames = ((0.03 * frame_rate).round() as usize).max(1);
    let band_energy = |index: usize, band: usize| -> f32 {
        let level = band_level_history
            .get(index)
            .map(|levels| levels[band])
            .unwrap_or(0.0);
        level * level * band_bins[band] as f32
    };
    peaks.retain(|peak| {
        let frame = peak.frame;
        let attack_flatness = flat_history.get(frame).copied().unwrap_or(0.0);
        if attack_flatness >= min_attack_flatness {
            let tail_start = (frame + tail_flat_offset).min(frame_count - 1);
            let tail_flatness = (tail_start..(tail_start + 3).min(frame_count))
                .filter_map(|index| flat_history.get(index).copied())
                .fold(0.0f32, f32::max);
            let ratio_start = (frame + tail_ratio_offset).min(frame_count - 1);
            let high_to_mid = (ratio_start..(ratio_start + 3).min(frame_count))
                .map(|index| {
                    let high = band_energy(index, 3) + band_energy(index, 4);
                    let mid = band_energy(index, 2);
                    high / (mid + 1e-9)
                })
                .fold(0.0f32, f32::max);
            if tail_flatness >= min_tail_flatness && high_to_mid >= MIN_TAIL_HIGH_TO_MID {
                return true;
            }
        }
        let bands = band_history.get(frame).copied().unwrap_or([0.0; 5]);
        let low_flux = bands[0];
        let other_flux = bands[1] + bands[2] + bands[3] + bands[4];
        if low_flux < 0.15 / sensitivity || low_flux < other_flux * 0.8 {
            return false;
        }
        let peak_level = (frame..(frame + 3).min(frame_count))
            .map(|index| {
                band_level_history
                    .get(index)
                    .map(|levels| levels[0])
                    .unwrap_or(0.0)
            })
            .fold(0.0f32, f32::max);
        let tail_start = (frame + decay_frames).min(frame_count - 1);
        let tail_level = (tail_start..(tail_start + 3).min(frame_count))
            .map(|index| {
                band_level_history
                    .get(index)
                    .map(|levels| levels[0])
                    .unwrap_or(0.0)
            })
            .fold(0.0f32, f32::max);
        let pre_start = frame.saturating_sub(pre_frames);
        let pre_count = (frame - pre_start).max(1) as f32;
        let pre_level = (pre_start..frame)
            .map(|index| {
                band_level_history
                    .get(index)
                    .map(|levels| levels[0])
                    .unwrap_or(0.0)
            })
            .sum::<f32>()
            / pre_count;
        peak_level > 0.0 && peak_level >= 1.8 * pre_level && tail_level <= 0.45 * peak_level
    });

    if peaks.is_empty() {
        return empty(if bpm.is_finite() && bpm > 0.0 {
            Some(bpm)
        } else {
            None
        });
    }

    let mut band_scale = [1.0f32; 5];
    for band in 0..5 {
        let mut values: Vec<f32> = peaks
            .iter()
            .map(|peak| band_history[peak.frame][band])
            .collect();
        values.sort_by(|a, b| a.total_cmp(b));
        let index = (((values.len() as f32) * 0.90).ceil() as usize)
            .saturating_sub(1)
            .min(values.len() - 1);
        band_scale[band] = values.get(index).copied().unwrap_or(0.0).max(1e-3);
    }

    let mut sorted_flux: Vec<f32> = peaks.iter().map(|peak| peak.flux).collect();
    sorted_flux.sort_by(|a, b| a.total_cmp(b));
    let p95_index = ((sorted_flux.len() as f32 * 0.95).ceil() as usize)
        .saturating_sub(1)
        .min(sorted_flux.len().saturating_sub(1));
    let p95 = sorted_flux
        .get(p95_index)
        .copied()
        .unwrap_or(global_peak)
        .max(1e-6);
    let duration_sec = analyzed_sec;

    let mut onsets: Vec<OnsetCandidate> = peaks
        .iter()
        .map(|peak| {
            let center_sample = peak.frame * hop_size + frame_size / 2;
            let time_sec =
                (center_sample as f64 / f64::from(sample_rate)).clamp(0.0, f64::from(duration_sec));
            let bands = band_history.get(peak.frame).copied().unwrap_or([0.0; 5]);
            let pad = classify_bands(bands, band_scale);
            let normalized = (peak.flux / p95).clamp(0.0, 1.25) / 1.25;
            let velocity = (0.38 + 0.62 * normalized.sqrt()).clamp(0.0, 1.0);
            OnsetCandidate {
                time_sec,
                pad,
                velocity: (velocity * 1000.0).round() / 1000.0,
                strength: round4((peak.flux / global_peak).clamp(0.0, 1.0)),
            }
        })
        .collect();

    if steps_per_beat > 0 {
        if let Some(effective_bpm) = estimated_bpm {
            onsets = quantize_onsets(&onsets, effective_bpm, steps_per_beat);
            for onset in &mut onsets {
                if onset.time_sec > f64::from(duration_sec) {
                    onset.time_sec = f64::from(duration_sec);
                }
            }
        }
    }

    OnsetDetection {
        experimental: true,
        warning: EXPERIMENTAL_WARNING.to_owned(),
        onsets,
        estimated_bpm,
        analyzed_sec,
        sample_rate,
        frame_size,
        hop_size,
    }
}

#[derive(Serialize)]
struct OkEnvelope<'a, T: Serialize> {
    ok: bool,
    data: &'a T,
}

#[derive(Serialize)]
struct ErrorBody<'a> {
    code: &'a str,
    message: &'a str,
}

#[derive(Serialize)]
struct ErrorEnvelope<'a> {
    ok: bool,
    error: ErrorBody<'a>,
}

fn error_json(code: &str, message: &str) -> String {
    serde_json::to_string(&ErrorEnvelope {
        ok: false,
        error: ErrorBody { code, message },
    })
    .unwrap_or_else(|_| "{\"ok\":false,\"error\":{\"code\":\"SERIALIZATION\",\"message\":\"failed to serialize error\"}}".to_owned())
}

fn ok_json<T: Serialize>(value: &T) -> String {
    serde_json::to_string(&OkEnvelope {
        ok: true,
        data: value,
    })
    .unwrap_or_else(|_| {
        error_json(
            "SERIALIZATION",
            "failed to serialize onset detection result",
        )
    })
}

/// WASM-facing helper returning the `{ok, data}` / `{ok, error}` JSON envelope.
pub fn transcribe_to_json(
    samples: &[f32],
    sample_rate: u32,
    bpm: f32,
    steps_per_beat: u32,
) -> String {
    if !(8_000..=384_000).contains(&sample_rate) {
        return error_json(
            "INVALID_SAMPLE_RATE",
            "sampleRate must be between 8000 and 384000 Hz",
        );
    }
    if samples.is_empty() {
        return error_json("EMPTY_AUDIO", "audio buffer is empty");
    }
    if !bpm.is_finite() || bpm < 0.0 || bpm > 400.0 {
        return error_json("INVALID_BPM", "bpm must be 0 (auto) or within 20-400");
    }
    if steps_per_beat > 64 {
        return error_json(
            "INVALID_SUBDIVISION",
            "stepsPerBeat must be between 0 and 64",
        );
    }
    let detection = detect_onsets(
        samples,
        sample_rate,
        bpm,
        steps_per_beat,
        OnsetOptions::default(),
    );
    ok_json(&detection)
}
