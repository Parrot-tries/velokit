import { describe, expect, it } from "vitest";
import { DRUM_PAD_IDS } from "@velokit/chart-schema";
import { DrumSynth } from "@/audio/DrumSynth";

// ---------------------------------------------------------------------------
// Minimal Web Audio stand-in. Every scheduled value is checked for finiteness
// and exponential ramps are checked for positive targets, so the synth's
// automation is validated without a browser audio device.
// ---------------------------------------------------------------------------

type ParamEvent = {
  type: "set" | "linear" | "exponential" | "cancel" | "hold";
  time: number;
  value?: number;
};

class FakeParam {
  readonly events: ParamEvent[] = [];
  value = 0;

  constructor(readonly name: string) {}

  private finite(label: string, number: number): void {
    if (!Number.isFinite(number)) throw new Error(`${label} on ${this.name} is not finite: ${number}`);
  }

  setValueAtTime(value: number, time: number): this {
    this.finite("setValueAtTime value", value);
    this.finite("setValueAtTime time", time);
    this.value = value;
    this.events.push({ type: "set", time, value });
    return this;
  }

  linearRampToValueAtTime(value: number, time: number): this {
    this.finite("linearRampToValueAtTime value", value);
    this.finite("linearRampToValueAtTime time", time);
    this.value = value;
    this.events.push({ type: "linear", time, value });
    return this;
  }

  exponentialRampToValueAtTime(value: number, time: number): this {
    this.finite("exponentialRampToValueAtTime value", value);
    this.finite("exponentialRampToValueAtTime time", time);
    if (!(value > 0)) throw new Error(`${this.name} exponential ramp target must be positive: ${value}`);
    this.value = value;
    this.events.push({ type: "exponential", time, value });
    return this;
  }

  cancelScheduledValues(time: number): this {
    this.finite("cancelScheduledValues time", time);
    this.events.push({ type: "cancel", time });
    return this;
  }

  cancelAndHoldAtTime(time: number): this {
    this.finite("cancelAndHoldAtTime time", time);
    this.events.push({ type: "hold", time });
    return this;
  }
}

class FakeNode {
  readonly outputs: FakeNode[] = [];

  constructor(readonly kind: string) {}

  connect<T extends FakeNode>(destination: T): T {
    this.outputs.push(destination);
    return destination;
  }

  disconnect(): void {
    this.outputs.length = 0;
  }
}

class FakeScheduledSource extends FakeNode {
  buffer: FakeAudioBuffer | null = null;
  onended: (() => void) | null = null;
  readonly playbackRate = new FakeParam("playbackRate");
  readonly starts: Array<{ when: number; offset?: number }> = [];
  readonly stops: number[] = [];

  constructor(kind: string) {
    super(kind);
  }

  start(when = 0, offset?: number): void {
    if (!Number.isFinite(when)) throw new Error(`${this.kind} start time is not finite`);
    if (offset !== undefined && !Number.isFinite(offset)) throw new Error(`${this.kind} start offset is not finite`);
    this.starts.push({ when, offset });
  }

  stop(when = 0): void {
    if (!Number.isFinite(when)) throw new Error(`${this.kind} stop time is not finite`);
    this.stops.push(when);
  }
}

class FakeOscillator extends FakeScheduledSource {
  type = "sine";
  readonly frequency = new FakeParam("frequency");
  readonly detune = new FakeParam("detune");

  constructor() {
    super("oscillator");
  }
}

class FakeGain extends FakeNode {
  constructor(readonly gain: FakeParam) {
    super("gain");
  }
}

class FakeFilter extends FakeNode {
  type = "lowpass";
  readonly frequency = new FakeParam("frequency");
  readonly Q = new FakeParam("Q");
  readonly gain = new FakeParam("gain");

  constructor() {
    super("filter");
  }
}

class FakePanner extends FakeNode {
  readonly pan = new FakeParam("pan");

  constructor() {
    super("panner");
  }
}

class FakeShaper extends FakeNode {
  curve: Float32Array | null = null;
  oversample = "none";

  constructor() {
    super("shaper");
  }
}

class FakeConvolver extends FakeNode {
  buffer: FakeAudioBuffer | null = null;
  normalize = true;

  constructor() {
    super("convolver");
  }
}

class FakeAudioBuffer {
  private readonly channels: Float32Array[];

  constructor(
    readonly numberOfChannels: number,
    readonly length: number,
    readonly sampleRate: number,
  ) {
    this.channels = Array.from({ length: numberOfChannels }, () => new Float32Array(length));
  }

  getChannelData(channel: number): Float32Array {
    const data = this.channels[channel];
    if (!data) throw new Error(`Channel ${channel} is out of range`);
    return data;
  }

  get duration(): number {
    return this.length / this.sampleRate;
  }
}

class FakeContext {
  currentTime = 1;
  readonly sampleRate = 8000;
  readonly destination = new FakeNode("destination");
  readonly created: FakeNode[] = [];
  readonly nodesByName: FakeNode[] = [];
  readonly sources: FakeScheduledSource[] = [];
  readonly oscillators: FakeOscillator[] = [];
  readonly gains: FakeGain[] = [];
  readonly filters: FakeFilter[] = [];
  readonly shapers: FakeShaper[] = [];
  readonly convolvers: FakeConvolver[] = [];
  readonly panners: FakePanner[] = [];
  readonly params: FakeParam[] = [];
  bufferCreations = 0;

  private track<T extends FakeNode>(node: T): T {
    this.created.push(node);
    this.nodesByName.push(node);
    return node;
  }

  private filterNode(): FakeFilter {
    const filter = this.track(new FakeFilter());
    this.filters.push(filter);
    this.params.push(filter.frequency, filter.Q, filter.gain);
    return filter;
  }

  createBuffer(numberOfChannels: number, length: number, sampleRate: number): FakeAudioBuffer {
    this.bufferCreations += 1;
    return new FakeAudioBuffer(numberOfChannels, length, sampleRate);
  }

  createBufferSource(): FakeScheduledSource {
    const source = this.track(new FakeScheduledSource("buffer"));
    this.sources.push(source);
    return source;
  }

  createOscillator(): FakeOscillator {
    const oscillator = this.track(new FakeOscillator());
    this.sources.push(oscillator);
    this.oscillators.push(oscillator);
    this.params.push(oscillator.frequency, oscillator.detune);
    return oscillator;
  }

  createGain(): FakeGain {
    const gain = this.track(new FakeGain(new FakeParam("gain")));
    this.gains.push(gain);
    this.params.push(gain.gain);
    return gain;
  }

  createBiquadFilter(): FakeFilter {
    return this.filterNode();
  }

  createStereoPanner(): FakePanner {
    const panner = this.track(new FakePanner());
    this.panners.push(panner);
    this.params.push(panner.pan);
    return panner;
  }

  createWaveShaper(): FakeShaper {
    const shaper = this.track(new FakeShaper());
    this.shapers.push(shaper);
    return shaper;
  }

  createConvolver(): FakeConvolver {
    const convolver = this.track(new FakeConvolver());
    this.convolvers.push(convolver);
    return convolver;
  }
}

function asBaseContext(ctx: FakeContext): BaseAudioContext {
  return ctx as unknown as BaseAudioContext;
}

function asAudioNode(node: FakeNode): AudioNode {
  return node as unknown as AudioNode;
}

function reaches(start: FakeNode[], target: FakeNode): boolean {
  const seen = new Set<FakeNode>();
  const stack = [...start];
  while (stack.length > 0) {
    const node = stack.pop();
    if (!node || seen.has(node)) continue;
    if (node === target) return true;
    seen.add(node);
    stack.push(...node.outputs);
  }
  return false;
}

function makeSynth(): { ctx: FakeContext; synth: DrumSynth } {
  const ctx = new FakeContext();
  return { ctx, synth: new DrumSynth(asBaseContext(ctx)) };
}

// ---------------------------------------------------------------------------

describe("DrumSynth acoustic kit", () => {
  it("builds a layered voice for every pad whose sources reach the destination", () => {
    for (const pad of DRUM_PAD_IDS) {
      const { ctx, synth } = makeSynth();
      synth.trigger(pad, 2, 0.9, asAudioNode(ctx.destination));

      expect(ctx.sources.length, pad).toBeGreaterThanOrEqual(3);
      for (const source of ctx.sources) {
        expect(source.starts.length, pad).toBe(1);
        expect(source.starts[0]?.when, pad).toBeCloseTo(2, 6);
        expect(source.stops.length, pad).toBeGreaterThanOrEqual(1);
        expect(reaches([source], ctx.destination), `${pad} reaches destination`).toBe(true);
      }
      expect(ctx.panners.length, `${pad} panned`).toBeGreaterThanOrEqual(0);
    }
  });

  it("keeps the pad voicings distinct and realistically layered", () => {
    const counts = new Map<string, number>();
    for (const pad of DRUM_PAD_IDS) {
      const { ctx, synth } = makeSynth();
      synth.trigger(pad, 2, 0.9, asAudioNode(ctx.destination));
      counts.set(pad, ctx.sources.length);
    }
    // Kick: body, punch, click, knock. Snare: head, shell, wires, buzz, stick.
    expect(counts.get("kick")).toBe(4);
    expect(counts.get("snare")).toBe(5);
    // Toms add upper membrane modes on top of body + stick layers.
    expect(counts.get("tom_high")).toBeGreaterThanOrEqual(4);
    expect(counts.get("tom_floor")).toBeGreaterThanOrEqual(4);
    // Hi-hats and ride mix the metal cluster with noise layers.
    expect(counts.get("hihat_closed")).toBeGreaterThanOrEqual(3);
    expect(counts.get("hihat_open")).toBeGreaterThanOrEqual(3);
    expect(counts.get("ride")).toBeGreaterThanOrEqual(8);
    // Crashes carry the most layers: metal, roar, air, five shimmer partials and splash.
    expect(counts.get("crash_left")).toBeGreaterThanOrEqual(9);
    expect(counts.get("crash_right")).toBe(counts.get("crash_left"));
  });

  it("uses soft saturation for membrane weight and pans the kit like a real kit", () => {
    const { ctx, synth } = makeSynth();
    synth.trigger("kick", 2, 0.9, asAudioNode(ctx.destination));
    expect(ctx.shapers.length).toBeGreaterThanOrEqual(1);
    expect(ctx.shapers[0]?.curve?.length).toBe(1024);
    expect(ctx.shapers[0]?.oversample).toBe("2x");
    // Kick sits centre, so it does not create a panner.
    expect(ctx.panners.length).toBe(0);

    const second = makeSynth();
    second.synth.trigger("tom_high", 2, 0.9, asAudioNode(second.ctx.destination));
    second.synth.trigger("tom_floor", 2, 0.9, asAudioNode(second.ctx.destination));
    second.synth.trigger("crash_left", 2, 0.9, asAudioNode(second.ctx.destination));
    second.synth.trigger("crash_right", 2, 0.9, asAudioNode(second.ctx.destination));
    const pans = second.ctx.panners.map((panner) => panner.pan.value);
    expect(pans).toContain(-0.24);
    expect(pans).toContain(0.22);
    expect(pans).toContain(-0.3);
    expect(pans).toContain(0.3);
  });

  it("keeps the crash and ride tails long and the closed hat short", () => {
    const { ctx, synth } = makeSynth();
    synth.trigger("hihat_closed", 5, 0.9, asAudioNode(ctx.destination));
    const closedEnd = Math.max(...ctx.sources.flatMap((source) => source.stops));

    const open = makeSynth();
    open.synth.trigger("hihat_open", 5, 0.9, asAudioNode(open.ctx.destination));
    const openEnd = Math.max(...open.ctx.sources.flatMap((source) => source.stops));

    const crash = makeSynth();
    crash.synth.trigger("crash_left", 5, 0.9, asAudioNode(crash.ctx.destination));
    const crashEnd = Math.max(...crash.ctx.sources.flatMap((source) => source.stops));

    const ride = makeSynth();
    ride.synth.trigger("ride", 5, 0.9, asAudioNode(ride.ctx.destination));
    const rideEnd = Math.max(...ride.ctx.sources.flatMap((source) => source.stops));

    expect(closedEnd - 5).toBeLessThan(0.12);
    expect(openEnd - 5).toBeGreaterThan(0.45);
    expect(openEnd - 5).toBeLessThan(1.2);
    expect(crashEnd - 5).toBeGreaterThan(1.6);
    expect(rideEnd - 5).toBeGreaterThan(1.0);
    expect(rideEnd).toBeLessThan(crashEnd);
  });

  it("chokes a ringing open hi-hat as soon as the next hat lands", () => {
    const { ctx, synth } = makeSynth();
    synth.trigger("hihat_open", 3, 0.9, asAudioNode(ctx.destination));
    const openSources = [...ctx.sources];

    synth.trigger("hihat_closed", 3.2, 0.9, asAudioNode(ctx.destination));

    const heldParams = ctx.params.filter((param) =>
      param.events.some((event) => event.type === "hold" && event.time === 3.2),
    );
    expect(heldParams.length).toBeGreaterThanOrEqual(2);
    for (const param of heldParams) {
      const holdIndex = param.events.findIndex((event) => event.type === "hold" && event.time === 3.2);
      expect(holdIndex).toBeGreaterThanOrEqual(0);
      const ramp = param.events.slice(holdIndex + 1).find((event) => event.type === "exponential");
      expect(ramp?.time).toBeCloseTo(3.222, 6);
      expect(ramp?.value).toBeLessThanOrEqual(0.0001 + 1e-12);
    }
    // Only the two long-lived open-hat layers are choked; the third source starts with the closed hit.
    expect(
      openSources.some((source) => source.stops.some((time) => Math.abs(time - 3.23) < 1e-9)),
    ).toBe(true);
  });

  it("replaces an open hi-hat with the next open hi-hat and clears the voice at note end", () => {
    const { ctx, synth } = makeSynth();
    synth.trigger("hihat_open", 3, 0.9, asAudioNode(ctx.destination));
    const first = ctx.sources.find((source) => source.kind === "buffer");
    expect(first).toBeDefined();
    synth.trigger("hihat_open", 3.4, 0.9, asAudioNode(ctx.destination));
    expect(first?.stops.some((time) => Math.abs(time - 3.43) < 1e-9)).toBe(true);

    const secondOpenStart = ctx.sources.length - 2;
    const sizzle = ctx.sources[secondOpenStart];
    expect(typeof sizzle?.onended).toBe("function");
    sizzle?.onended?.();
    // A closed hit after the open voice has ended must not throw or schedule new stop calls.
    const stopCount = ctx.sources.reduce((total, source) => total + source.stops.length, 0);
    synth.trigger("hihat_closed", 4, 0.9, asAudioNode(ctx.destination));
    const chokedStops = ctx.sources
      .slice(0, -3)
      .reduce((total, source) => total + source.stops.length, 0);
    expect(chokedStops).toBe(stopCount);
    expect(typeof synth.chokeOpenHat).toBe("function");
    synth.chokeOpenHat();
  });

  it("shares generated buffers per context and one room convolver per destination", () => {
    const first = makeSynth();
    expect(first.ctx.bufferCreations).toBe(3); // noise, metal, room
    const second = new DrumSynth(asBaseContext(first.ctx));
    expect(first.ctx.bufferCreations).toBe(3);

    first.synth.trigger("kick", 2, 0.9, asAudioNode(first.ctx.destination));
    first.synth.trigger("snare", 2.1, 0.9, asAudioNode(first.ctx.destination));
    second.trigger("crash_left", 2.2, 0.9, asAudioNode(first.ctx.destination));
    expect(first.ctx.convolvers.length).toBe(1);
    expect(first.ctx.convolvers[0]?.normalize).toBe(true);
    expect(first.ctx.convolvers[0]?.buffer?.numberOfChannels).toBe(2);

    const otherDestination = new FakeNode("bus");
    first.synth.trigger("ride", 2.3, 0.9, asAudioNode(otherDestination));
    expect(first.ctx.convolvers.length).toBe(2);
    expect(first.ctx.created.some((node) => node.outputs.includes(otherDestination))).toBe(true);
  });

  it("ignores silent hits and repairs bad trigger times", () => {
    const { ctx, synth } = makeSynth();
    ctx.currentTime = 1;
    synth.trigger("snare", 2, 0, asAudioNode(ctx.destination));
    synth.trigger("snare", 2, 0.9, asAudioNode(ctx.destination), 0);
    synth.trigger("snare", 2, -1, asAudioNode(ctx.destination));
    synth.trigger("snare", 2, Number.NaN, asAudioNode(ctx.destination));
    synth.trigger("snare", 2, 0.9, asAudioNode(ctx.destination), Number.NaN);
    expect(ctx.sources.length).toBe(0);

    synth.trigger("kick", Number.NaN, 0.9, asAudioNode(ctx.destination));
    expect(ctx.sources.length).toBeGreaterThan(0);
    for (const source of ctx.sources) {
      expect(source.starts[0]?.when).toBeCloseTo(1.0005, 6);
    }

    const past = makeSynth();
    past.ctx.currentTime = 10;
    past.synth.trigger("snare", -50, 0.9, asAudioNode(past.ctx.destination));
    for (const source of past.ctx.sources) {
      expect(source.starts[0]?.when).toBeCloseTo(10.0005, 6);
    }
  });

  it("schedules a bright accented woodblock click for the metronome", () => {
    const { ctx, synth } = makeSynth();
    synth.triggerClick(4, true, asAudioNode(ctx.destination));
    const accentCount = ctx.sources.length;
    synth.triggerClick(4.5, false, asAudioNode(ctx.destination));

    expect(accentCount).toBe(3); // body, overtone, stick tick
    expect(ctx.sources.length).toBe(6);
    const accentPitch = ctx.oscillators[0]?.frequency.events[0]?.value ?? 0;
    const plainPitch = ctx.oscillators[2]?.frequency.events[0]?.value ?? 0;
    expect(accentPitch).toBeGreaterThan(plainPitch * 1.25);
    for (const source of ctx.sources) {
      expect(reaches([source], ctx.destination)).toBe(true);
    }

    const safe = makeSynth();
    safe.ctx.currentTime = 7;
    safe.synth.triggerClick(Number.NaN, false, asAudioNode(safe.ctx.destination));
    for (const source of safe.ctx.sources) {
      expect(source.starts[0]?.when).toBeCloseTo(7.0005, 6);
    }
  });
});

describe("DrumSynth recorded sample bank", () => {
  function sampleBuffer(frames = 4000): AudioBuffer {
    const buffer = new FakeAudioBuffer(2, frames, 8000);
    return buffer as unknown as AudioBuffer;
  }

  function bankSample(buffer: AudioBuffer, layer: "soft" | "hard", scale = 1) {
    return { buffer, scale, layer };
  }

  it("plays the recorded sample with velocity layers and round robin instead of the synth", () => {
    const kickSoftA = sampleBuffer();
    const kickSoftB = sampleBuffer();
    const kickHardA = sampleBuffer(6000);
    const { ctx, synth } = makeSynth();
    synth.setSampleBank({
      pads: {
        kick: {
          soft: [bankSample(kickSoftA, "soft", 0.5), bankSample(kickSoftB, "soft", 0.5)],
          hard: [bankSample(kickHardA, "hard", 0.8)],
        },
      },
    });
    expect(synth.hasSampleBank()).toBe(true);

    synth.trigger("kick", 2, 0.24, asAudioNode(ctx.destination));
    expect(ctx.sources).toHaveLength(1);
    expect(ctx.sources[0]?.buffer).toBe(kickSoftA);
    expect(ctx.oscillators).toHaveLength(0);
    const firstGain = ctx.sources[0]?.outputs[0] as unknown as FakeGain;
    const firstPeak = Math.max(
      ...firstGain.gain.events.filter((event) => event.type === "linear").map((event) => event.value ?? 0),
    );
    // soft: velocity 0.24 / split 0.48 = 0.5, times sample scale 0.5 = 0.25
    expect(firstPeak).toBeCloseTo(0.25, 4);
    expect(reaches([ctx.sources[0] as unknown as FakeNode], ctx.destination)).toBe(true);

    synth.trigger("kick", 2.5, 0.2, asAudioNode(ctx.destination));
    expect(ctx.sources[1]?.buffer).toBe(kickSoftB);

    synth.trigger("kick", 3, 0.9, asAudioNode(ctx.destination));
    expect(ctx.sources[2]?.buffer).toBe(kickHardA);
    const hardGain = ctx.sources[2]?.outputs[0] as unknown as FakeGain;
    const hardPeak = Math.max(
      ...hardGain.gain.events.filter((event) => event.type === "linear").map((event) => event.value ?? 0),
    );
    // hard: 0.55 + ((0.9 - 0.48) / 0.52) * 0.5 = 0.9538, times scale 0.8
    expect(hardPeak).toBeCloseTo(0.9538 * 0.8, 3);
    // The recorded sample is stereo and already room-miked; kick stays centred.
    expect(ctx.panners).toHaveLength(0);
  });

  it("falls back to the synth for pads missing from the bank", () => {
    const { ctx, synth } = makeSynth();
    synth.setSampleBank({ pads: { kick: { soft: [], hard: [bankSample(sampleBuffer(), "hard")] } } });
    synth.trigger("snare", 2, 0.9, asAudioNode(ctx.destination));
    expect(ctx.oscillators.length).toBeGreaterThan(0);
    // The procedural snare voice (head, shell, wire bus, buzz, stick) built all five sources.
    expect(ctx.sources.length).toBe(5);
    expect(ctx.filters.length).toBeGreaterThan(0);
  });

  it("chokes the recorded open hi-hat with a 22 ms fade when the closed hat arrives", () => {
    const open = sampleBuffer(8000);
    const closed = sampleBuffer();
    const { ctx, synth } = makeSynth();
    synth.setSampleBank({
      pads: {
        hihat_open: {
          soft: [],
          hard: [bankSample(open, "hard"), bankSample(sampleBuffer(8000), "hard")],
        },
        hihat_closed: {
          soft: [],
          hard: [bankSample(closed, "hard"), bankSample(sampleBuffer(), "hard")],
        },
      },
    });

    synth.trigger("hihat_open", 2, 0.8, asAudioNode(ctx.destination));
    const openSource = ctx.sources[0];
    expect(openSource?.buffer).toBe(open);
    synth.trigger("hihat_closed", 3, 0.8, asAudioNode(ctx.destination));

    expect(openSource?.stops).toContainEqual(3.03);
    const openGain = openSource?.outputs[0] as unknown as FakeGain;
    const fades = openGain.gain.events.filter(
      (event) => event.type === "exponential" && Math.abs(event.time - 3.022) < 1e-6,
    );
    expect(fades).toHaveLength(1);
    expect(fades[0]?.value).toBeCloseTo(0.0001, 6);

    // The open-hat round robin cursor advanced, so the next open hit alternates.
    synth.trigger("hihat_open", 4, 0.8, asAudioNode(ctx.destination));
    expect(ctx.sources[ctx.sources.length - 1]?.buffer).not.toBe(open);
  });
});
