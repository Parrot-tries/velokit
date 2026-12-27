import type { DrumPadId } from "@velokit/chart-schema";

type Pad = DrumPadId;

interface OpenHatVoice {
  source: AudioBufferSourceNode;
  gain: GainNode;
}

const MIN_GAIN = 0.0001;

function clamp(value: number, minimum: number, maximum: number): number {
  return Math.min(maximum, Math.max(minimum, value));
}

/**
 * Procedural Web Audio drum synthesis. Every pad is built from oscillators and filtered
 * noise without samples, so the bundled grooves play immediately and offline. One noise
 * buffer is generated per context; voices are short-lived one-shot node graphs.
 */
export class DrumSynth {
  private readonly ctx: BaseAudioContext;
  private readonly noiseBuffer: AudioBuffer;
  private openHatVoice: OpenHatVoice | null = null;

  constructor(ctx: BaseAudioContext) {
    this.ctx = ctx;
    this.noiseBuffer = createNoiseBuffer(ctx);
  }

  /** Triggers any canonical VeloKit pad. `when` is an AudioContext timestamp. */
  trigger(
    pad: Pad,
    when: number,
    velocity = 0.85,
    destination: AudioNode = this.ctx.destination,
    gainScale = 1,
  ): void {
    const level = clamp(velocity, 0.01, 1) * clamp(gainScale, 0, 4);
    if (level <= 0.0001) return;
    const t = Math.max(when, this.ctx.currentTime + 0.0005);

    switch (pad) {
      case "kick":
        this.kick(t, level, destination);
        break;
      case "snare":
        this.snare(t, level, destination);
        break;
      case "hihat_closed":
        this.chokeOpenHat(t);
        this.hihat(t, level, destination, false);
        break;
      case "hihat_open":
        this.chokeOpenHat(t);
        this.hihat(t, level, destination, true);
        break;
      case "tom_high":
        this.tom(t, level, destination, 205, 0.3);
        break;
      case "tom_mid":
        this.tom(t, level, destination, 148, 0.35);
        break;
      case "tom_floor":
        this.tom(t, level, destination, 94, 0.44);
        break;
      case "crash_left":
        this.crash(t, level, destination, 1);
        break;
      case "crash_right":
        this.crash(t, level, destination, 1.12);
        break;
      case "ride":
        this.ride(t, level, destination);
        break;
    }
  }

  /** Woodblock-style metronome click; accented downbeats are brighter. */
  triggerClick(when: number, accent: boolean, destination: AudioNode): void {
    const t = Math.max(when, this.ctx.currentTime + 0.0005);
    const oscillator = this.ctx.createOscillator();
    const gain = this.ctx.createGain();
    const filter = this.ctx.createBiquadFilter();
    oscillator.type = "triangle";
    oscillator.frequency.setValueAtTime(accent ? 1760 : 1120, t);
    filter.type = "bandpass";
    filter.frequency.setValueAtTime(accent ? 1760 : 1120, t);
    filter.Q.setValueAtTime(4, t);
    gain.gain.setValueAtTime(MIN_GAIN, t);
    gain.gain.exponentialRampToValueAtTime(accent ? 0.24 : 0.13, t + 0.002);
    gain.gain.exponentialRampToValueAtTime(MIN_GAIN, t + 0.045);
    oscillator.connect(filter);
    filter.connect(gain);
    gain.connect(destination);
    oscillator.start(t);
    oscillator.stop(t + 0.055);
  }

  /** Immediately silences a ringing open hi-hat (also happens when the closed hat hits). */
  chokeOpenHat(when: number = this.ctx.currentTime): void {
    const voice = this.openHatVoice;
    if (!voice) return;
    this.openHatVoice = null;
    const t = Math.max(when, this.ctx.currentTime);
    try {
      voice.gain.gain.cancelScheduledValues(t);
      voice.gain.gain.setValueAtTime(Math.max(voice.gain.gain.value, MIN_GAIN), t);
      voice.gain.gain.exponentialRampToValueAtTime(MIN_GAIN, t + 0.02);
      voice.source.stop(t + 0.03);
    } catch {
      // A voice that already ended is safe to ignore.
    }
  }

  private kick(t: number, level: number, destination: AudioNode): void {
    const oscillator = this.ctx.createOscillator();
    const gain = this.ctx.createGain();
    oscillator.type = "sine";
    oscillator.frequency.setValueAtTime(152, t);
    oscillator.frequency.exponentialRampToValueAtTime(47, t + 0.125);
    gain.gain.setValueAtTime(MIN_GAIN, t);
    gain.gain.exponentialRampToValueAtTime(level * 1.05, t + 0.004);
    gain.gain.exponentialRampToValueAtTime(MIN_GAIN, t + 0.4);
    oscillator.connect(gain);
    gain.connect(destination);
    oscillator.start(t);
    oscillator.stop(t + 0.42);

    // Short band-limited click gives the kick definition on small speakers.
    this.noiseTransient(t, 0.022, level * 0.18, destination, "bandpass", 1100, 0.9);
  }

  private snare(t: number, level: number, destination: AudioNode): void {
    const noise = this.noiseSource();
    const noiseFilter = this.ctx.createBiquadFilter();
    const noiseGain = this.ctx.createGain();
    noiseFilter.type = "bandpass";
    noiseFilter.frequency.setValueAtTime(1900, t);
    noiseFilter.Q.setValueAtTime(0.75, t);
    noiseGain.gain.setValueAtTime(MIN_GAIN, t);
    noiseGain.gain.exponentialRampToValueAtTime(level * 0.72, t + 0.002);
    noiseGain.gain.exponentialRampToValueAtTime(MIN_GAIN, t + 0.21);
    noise.connect(noiseFilter);
    noiseFilter.connect(noiseGain);
    noiseGain.connect(destination);
    noise.start(t);
    noise.stop(t + 0.24);

    const body = this.ctx.createOscillator();
    const bodyGain = this.ctx.createGain();
    body.type = "triangle";
    body.frequency.setValueAtTime(205, t);
    body.frequency.exponentialRampToValueAtTime(162, t + 0.09);
    bodyGain.gain.setValueAtTime(MIN_GAIN, t);
    bodyGain.gain.exponentialRampToValueAtTime(level * 0.5, t + 0.003);
    bodyGain.gain.exponentialRampToValueAtTime(MIN_GAIN, t + 0.13);
    body.connect(bodyGain);
    bodyGain.connect(destination);
    body.start(t);
    body.stop(t + 0.15);

    const wire = this.ctx.createOscillator();
    const wireGain = this.ctx.createGain();
    wire.type = "square";
    wire.frequency.setValueAtTime(430, t);
    wireGain.gain.setValueAtTime(MIN_GAIN, t);
    wireGain.gain.exponentialRampToValueAtTime(level * 0.08, t + 0.002);
    wireGain.gain.exponentialRampToValueAtTime(MIN_GAIN, t + 0.07);
    const wireHighpass = this.ctx.createBiquadFilter();
    wireHighpass.type = "highpass";
    wireHighpass.frequency.setValueAtTime(900, t);
    wire.connect(wireHighpass);
    wireHighpass.connect(wireGain);
    wireGain.connect(destination);
    wire.start(t);
    wire.stop(t + 0.09);
  }

  private hihat(t: number, level: number, destination: AudioNode, open: boolean): void {
    const source = this.noiseSource();
    const highpass = this.ctx.createBiquadFilter();
    const bandpass = this.ctx.createBiquadFilter();
    const gain = this.ctx.createGain();
    highpass.type = "highpass";
    highpass.frequency.setValueAtTime(6900, t);
    highpass.Q.setValueAtTime(0.7, t);
    bandpass.type = "bandpass";
    bandpass.frequency.setValueAtTime(9800, t);
    bandpass.Q.setValueAtTime(0.8, t);
    const peak = open ? level * 0.5 : level * 0.44;
    const decay = open ? 0.44 : 0.055;
    gain.gain.setValueAtTime(MIN_GAIN, t);
    gain.gain.exponentialRampToValueAtTime(peak, t + 0.002);
    gain.gain.exponentialRampToValueAtTime(MIN_GAIN, t + decay);
    source.connect(highpass);
    highpass.connect(bandpass);
    bandpass.connect(gain);
    gain.connect(destination);
    source.start(t);
    source.stop(t + decay + 0.03);

    if (open) {
      const voice: OpenHatVoice = { source, gain };
      this.openHatVoice = voice;
      source.onended = () => {
        if (this.openHatVoice === voice) this.openHatVoice = null;
      };
    }
  }

  private tom(t: number, level: number, destination: AudioNode, frequency: number, decay: number): void {
    const oscillator = this.ctx.createOscillator();
    const gain = this.ctx.createGain();
    oscillator.type = "sine";
    oscillator.frequency.setValueAtTime(frequency * 1.7, t);
    oscillator.frequency.exponentialRampToValueAtTime(frequency, t + 0.11);
    gain.gain.setValueAtTime(MIN_GAIN, t);
    gain.gain.exponentialRampToValueAtTime(level * 0.9, t + 0.004);
    gain.gain.exponentialRampToValueAtTime(MIN_GAIN, t + decay);
    oscillator.connect(gain);
    gain.connect(destination);
    oscillator.start(t);
    oscillator.stop(t + decay + 0.03);

    this.noiseTransient(t, 0.025, level * 0.15, destination, "bandpass", frequency * 7, 1.2);
  }

  private crash(t: number, level: number, destination: AudioNode, detune: number): void {
    const source = this.noiseSource();
    const highpass = this.ctx.createBiquadFilter();
    const gain = this.ctx.createGain();
    highpass.type = "highpass";
    highpass.frequency.setValueAtTime(4000 * detune, t);
    highpass.Q.setValueAtTime(0.6, t);
    gain.gain.setValueAtTime(MIN_GAIN, t);
    gain.gain.exponentialRampToValueAtTime(level * 0.46, t + 0.004);
    gain.gain.exponentialRampToValueAtTime(MIN_GAIN, t + 1.25);
    source.connect(highpass);
    highpass.connect(gain);
    gain.connect(destination);
    source.start(t);
    source.stop(t + 1.3);

    for (const ratio of [430, 587, 811]) {
      const partial = this.ctx.createOscillator();
      const partialGain = this.ctx.createGain();
      const partialHighpass = this.ctx.createBiquadFilter();
      partial.type = "square";
      partial.frequency.setValueAtTime(ratio * 2.4 * detune, t);
      partialHighpass.type = "highpass";
      partialHighpass.frequency.setValueAtTime(5200, t);
      partialGain.gain.setValueAtTime(MIN_GAIN, t);
      partialGain.gain.exponentialRampToValueAtTime(level * 0.035, t + 0.003);
      partialGain.gain.exponentialRampToValueAtTime(MIN_GAIN, t + 0.85);
      partial.connect(partialHighpass);
      partialHighpass.connect(partialGain);
      partialGain.connect(destination);
      partial.start(t);
      partial.stop(t + 0.9);
    }
  }

  private ride(t: number, level: number, destination: AudioNode): void {
    const source = this.noiseSource();
    const bandpass = this.ctx.createBiquadFilter();
    const highpass = this.ctx.createBiquadFilter();
    const gain = this.ctx.createGain();
    bandpass.type = "bandpass";
    bandpass.frequency.setValueAtTime(7200, t);
    bandpass.Q.setValueAtTime(1.1, t);
    highpass.type = "highpass";
    highpass.frequency.setValueAtTime(4800, t);
    gain.gain.setValueAtTime(MIN_GAIN, t);
    gain.gain.exponentialRampToValueAtTime(level * 0.38, t + 0.002);
    gain.gain.exponentialRampToValueAtTime(MIN_GAIN, t + 0.62);
    source.connect(bandpass);
    bandpass.connect(highpass);
    highpass.connect(gain);
    gain.connect(destination);
    source.start(t);
    source.stop(t + 0.66);

    for (const [frequency, partialLevel] of [
      [5150, 0.11],
      [7450, 0.075],
    ] as const) {
      const ping = this.ctx.createOscillator();
      const pingGain = this.ctx.createGain();
      ping.type = "sine";
      ping.frequency.setValueAtTime(frequency, t);
      pingGain.gain.setValueAtTime(MIN_GAIN, t);
      pingGain.gain.exponentialRampToValueAtTime(level * partialLevel, t + 0.002);
      pingGain.gain.exponentialRampToValueAtTime(MIN_GAIN, t + 0.32);
      ping.connect(pingGain);
      pingGain.connect(destination);
      ping.start(t);
      ping.stop(t + 0.35);
    }
  }

  private noiseSource(): AudioBufferSourceNode {
    const source = this.ctx.createBufferSource();
    source.buffer = this.noiseBuffer;
    return source;
  }

  /** Short filtered-noise transient (kick click, stick attack). */
  private noiseTransient(
    t: number,
    duration: number,
    level: number,
    destination: AudioNode,
    filterType: BiquadFilterType,
    frequency: number,
    q: number,
  ): void {
    const source = this.noiseSource();
    const filter = this.ctx.createBiquadFilter();
    const gain = this.ctx.createGain();
    filter.type = filterType;
    filter.frequency.setValueAtTime(frequency, t);
    filter.Q.setValueAtTime(q, t);
    gain.gain.setValueAtTime(MIN_GAIN, t);
    gain.gain.exponentialRampToValueAtTime(Math.max(MIN_GAIN, level), t + 0.0015);
    gain.gain.exponentialRampToValueAtTime(MIN_GAIN, t + duration);
    source.connect(filter);
    filter.connect(gain);
    gain.connect(destination);
    source.start(t);
    source.stop(t + duration + 0.01);
  }
}

function createNoiseBuffer(ctx: BaseAudioContext): AudioBuffer {
  const length = Math.max(1, Math.floor(ctx.sampleRate * 2));
  const buffer = ctx.createBuffer(1, length, ctx.sampleRate);
  const data = buffer.getChannelData(0);
  let state = 0x9e3779b9;
  for (let index = 0; index < length; index += 1) {
    // xorshift32: deterministic noise keeps tests and repeated renders consistent.
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    data[index] = ((state >>> 0) / 0xffffffff) * 2 - 1;
  }
  return buffer;
}
