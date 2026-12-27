import type { DrumPadId, MidiMapping } from "@velokit/chart-schema";

export type MidiPermissionState = "idle" | "requesting" | "granted" | "denied" | "unsupported";

export interface MidiDeviceInfo {
  id: string;
  name: string;
  manufacturer: string;
  state: "connected" | "disconnected";
}

export interface MidiMonitorMessage {
  id: number;
  kind: "noteon" | "noteoff" | "cc";
  note: number | null;
  velocity: number;
  channel: number;
  controller: number | null;
  value: number | null;
  receivedAtMs: number;
  mappedPad: DrumPadId | null;
}

export interface MidiBridgeState {
  supported: boolean;
  permission: MidiPermissionState;
  devices: MidiDeviceInfo[];
  selectedDeviceId: string | null;
  error: string | null;
  messages: MidiMonitorMessage[];
  jitterMs: number | null;
  learnPad: DrumPadId | null;
}

export interface MidiPadEvent {
  pad: DrumPadId;
  note: number;
  rawVelocity: number;
  velocity: number;
  velocityScale: number;
  channel: number;
  /** Audio-context timestamp for judgment, derived from the MIDI event timestamp. */
  ctxTimeSec: number;
  performanceTimeMs: number;
  deviceId: string | null;
  deviceName: string;
}

export interface MidiLearnAssignment {
  pad: DrumPadId;
  note: number;
  channel: number;
  velocity: number;
}

export interface MidiContextClock {
  ctxTimeSec: number;
  performanceNowMs: number;
}

export type MidiClockProvider = () => MidiContextClock | null;

const MAX_MESSAGES = 12;
const MAX_JITTER_SAMPLES = 24;

function emptyState(supported: boolean): MidiBridgeState {
  return {
    supported,
    permission: supported ? "idle" : "unsupported",
    devices: [],
    selectedDeviceId: null,
    error: null,
    messages: [],
    jitterMs: null,
    learnPad: null,
  };
}

/**
 * Web MIDI manager: hot-plug tracking, note-to-pad mapping, velocity scaling, callback
 * jitter telemetry, and one-click MIDI Learn. All browser API access is lazy so the module
 * is safe to import during SSR.
 */
export class MidiBridge {
  private state: MidiBridgeState;
  private mapping: MidiMapping = {};
  private velocityScale = 1;
  private access: MIDIAccess | null = null;
  private enablePromise: Promise<boolean> | null = null;
  private readonly stateListeners = new Set<(state: MidiBridgeState) => void>();
  private readonly padListeners = new Set<(event: MidiPadEvent) => void>();
  private readonly learnListeners = new Set<(assignment: MidiLearnAssignment) => void>();
  private clockProvider: MidiClockProvider | null = null;
  private jitterSamples: number[] = [];
  private messageId = 0;
  private boundInputs = new Map<string, MIDIInput>();
  private inputNames = new Map<string, string>();

  constructor() {
    this.state = emptyState(typeof navigator !== "undefined" && "requestMIDIAccess" in navigator);
  }

  getState(): MidiBridgeState {
    return {
      ...this.state,
      devices: this.state.devices.map((device) => ({ ...device })),
      messages: this.state.messages.map((message) => ({ ...message })),
    };
  }

  getMapping(): MidiMapping {
    return { ...this.mapping };
  }

  setMapping(mapping: MidiMapping): void {
    this.mapping = { ...mapping };
  }

  setVelocityScale(scale: number): void {
    if (Number.isFinite(scale)) this.velocityScale = Math.min(2, Math.max(0.25, scale));
  }

  getVelocityScale(): number {
    return this.velocityScale;
  }

  setClockProvider(provider: MidiClockProvider | null): void {
    this.clockProvider = provider;
  }

  subscribeState(listener: (state: MidiBridgeState) => void): () => void {
    this.stateListeners.add(listener);
    return () => {
      this.stateListeners.delete(listener);
    };
  }

  subscribePad(listener: (event: MidiPadEvent) => void): () => void {
    this.padListeners.add(listener);
    return () => {
      this.padListeners.delete(listener);
    };
  }

  subscribeLearn(listener: (assignment: MidiLearnAssignment) => void): () => void {
    this.learnListeners.add(listener);
    return () => {
      this.learnListeners.delete(listener);
    };
  }

  /** Requests Web MIDI access. Must be called from a user gesture in most browsers. */
  async enable(): Promise<boolean> {
    if (!this.isSupported()) {
      this.patchState({
        supported: false,
        permission: "unsupported",
        error: "Web MIDI is not available in this browser. Keyboard input still works.",
      });
      return false;
    }
    if (this.state.permission === "granted" && this.access) return true;
    if (this.enablePromise) return this.enablePromise;

    this.patchState({ permission: "requesting", error: null });
    this.enablePromise = (async () => {
      try {
        const access = await navigator.requestMIDIAccess({ sysex: false });
        this.access = access;
        access.onstatechange = () => {
          this.refreshDevices();
          this.bindInputs();
        };
        this.patchState({ permission: "granted", error: null });
        this.refreshDevices();
        this.bindInputs();
        return true;
      } catch (error) {
        const denied = error instanceof Error && error.name === "SecurityError";
        const message =
          error instanceof Error ? error.message : "The browser rejected the MIDI access request";
        this.access = null;
        this.patchState({
          permission: denied ? "denied" : "idle",
          devices: [],
          error: denied
            ? "MIDI access was denied. Allow MIDI permission in your browser's site settings and retry."
            : `MIDI access failed: ${message}`,
        });
        return false;
      } finally {
        this.enablePromise = null;
      }
    })();
    return this.enablePromise;
  }

  isSupported(): boolean {
    return (
      typeof navigator !== "undefined" && typeof navigator.requestMIDIAccess === "function"
    );
  }

  selectDevice(id: string | null): void {
    if (id !== null && !this.state.devices.some((device) => device.id === id)) return;
    this.patchState({ selectedDeviceId: id });
    this.bindInputs();
  }

  /** Arms the next incoming note-on to be reported as a mapping assignment for `pad`. */
  armLearn(pad: DrumPadId): void {
    this.patchState({ learnPad: pad });
  }

  cancelLearn(): void {
    if (this.state.learnPad !== null) this.patchState({ learnPad: null });
  }

  dispose(): void {
    for (const input of this.boundInputs.values()) {
      input.onmidimessage = null;
    }
    this.boundInputs.clear();
    if (this.access) this.access.onstatechange = null;
    this.access = null;
    this.stateListeners.clear();
    this.padListeners.clear();
    this.learnListeners.clear();
  }

  private patchState(patch: Partial<MidiBridgeState>): void {
    this.state = { ...this.state, ...patch };
    const snapshot = this.getState();
    for (const listener of this.stateListeners) listener(snapshot);
  }

  private refreshDevices(): void {
    if (!this.access) {
      this.patchState({ devices: [] });
      return;
    }
    const devices: MidiDeviceInfo[] = [];
    this.inputNames.clear();
    for (const input of this.access.inputs.values()) {
      const name = input.name?.trim() || input.manufacturer?.trim() || `MIDI Input ${input.id}`;
      this.inputNames.set(input.id, name);
      devices.push({
        id: input.id,
        name,
        manufacturer: input.manufacturer?.trim() || "Unknown manufacturer",
        state: input.state === "connected" ? "connected" : "disconnected",
      });
    }
    devices.sort((a, b) => a.name.localeCompare(b.name));
    const selected = this.state.selectedDeviceId;
    const selectedStillExists = selected === null || devices.some((device) => device.id === selected);
    this.patchState({
      devices,
      selectedDeviceId: selectedStillExists ? selected : null,
    });
  }

  private bindInputs(): void {
    if (!this.access) return;
    const selected = this.state.selectedDeviceId;
    const current = new Set<string>();
    for (const input of this.access.inputs.values()) {
      current.add(input.id);
      if (selected === null || input.id === selected) {
        if (!this.boundInputs.has(input.id)) {
          input.onmidimessage = (event: MIDIMessageEvent) => {
            this.handleMidiMessage(event, input.id);
          };
          this.boundInputs.set(input.id, input);
        }
      } else {
        input.onmidimessage = null;
        this.boundInputs.delete(input.id);
      }
    }
    for (const [id, input] of this.boundInputs) {
      if (!current.has(id)) {
        input.onmidimessage = null;
        this.boundInputs.delete(id);
      }
    }
  }

  private resolveClock(performanceTimeMs: number): number {
    if (!this.clockProvider) return 0;
    const clock = this.clockProvider();
    if (!clock) return 0;
    return clock.ctxTimeSec + (performanceTimeMs - clock.performanceNowMs) / 1000;
  }

  private recordJitter(deliveryLagMs: number): number | null {
    if (!Number.isFinite(deliveryLagMs)) return this.state.jitterMs;
    this.jitterSamples.push(Math.min(250, Math.max(0, deliveryLagMs)));
    if (this.jitterSamples.length > MAX_JITTER_SAMPLES) this.jitterSamples.shift();
    if (this.jitterSamples.length < 3) return null;
    const mean = this.jitterSamples.reduce((sum, value) => sum + value, 0) / this.jitterSamples.length;
    const variance =
      this.jitterSamples.reduce((sum, value) => sum + (value - mean) ** 2, 0) /
      this.jitterSamples.length;
    return Math.sqrt(variance);
  }

  private pushMessage(message: Omit<MidiMonitorMessage, "id">): MidiMonitorMessage[] {
    this.messageId += 1;
    const next = [{ ...message, id: this.messageId }, ...this.state.messages].slice(0, MAX_MESSAGES);
    return next;
  }

  private handleMidiMessage(event: MIDIMessageEvent, deviceId: string): void {
    const data = event.data;
    if (!data || data.length < 2) return;
    const status = data[0];
    if (status === undefined) return;
    const kind = status & 0xf0;
    const channel = (status & 0x0f) + 1;
    if (kind !== 0x80 && kind !== 0x90 && kind !== 0xb0) return;

    const now = performance.now();
    let performanceTimeMs = Number.isFinite(event.timeStamp) ? event.timeStamp : now;
    if (performanceTimeMs > now + 1_000 || performanceTimeMs < now - 60_000) {
      performanceTimeMs = now;
    }
    const deliveryLagMs = now - performanceTimeMs;
    const jitterMs = this.recordJitter(deliveryLagMs);

    if (kind === 0xb0) {
      const controller = data[1] ?? 0;
      const value = data[2] ?? 0;
      this.patchState({
        jitterMs,
        messages: this.pushMessage({
          kind: "cc",
          note: null,
          velocity: 0,
          channel,
          controller,
          value,
          receivedAtMs: now,
          mappedPad: null,
        }),
      });
      return;
    }

    const note = data[1] ?? 0;
    const rawVelocity = data[2] ?? 0;
    const isNoteOn = kind === 0x90 && rawVelocity > 0;
    const mappedPad = this.mapping[note] ?? null;

    const messages = this.pushMessage({
      kind: isNoteOn ? "noteon" : "noteoff",
      note,
      velocity: rawVelocity,
      channel,
      controller: null,
      value: null,
      receivedAtMs: now,
      mappedPad,
    });

    if (!isNoteOn) {
      this.patchState({ jitterMs, messages });
      return;
    }

    if (this.state.learnPad) {
      const pad = this.state.learnPad;
      this.patchState({ jitterMs, messages, learnPad: null });
      const assignment: MidiLearnAssignment = { pad, note, channel, velocity: rawVelocity };
      for (const listener of this.learnListeners) listener(assignment);
      return;
    }

    this.patchState({ jitterMs, messages });
    if (!mappedPad) return;

    const velocity = Math.min(1, Math.max(0, (rawVelocity / 127) * this.velocityScale));
    const padEvent: MidiPadEvent = {
      pad: mappedPad,
      note,
      rawVelocity,
      velocity,
      velocityScale: this.velocityScale,
      channel,
      ctxTimeSec: this.resolveClock(performanceTimeMs),
      performanceTimeMs,
      deviceId,
      deviceName: this.inputNames.get(deviceId) ?? "MIDI Input",
    };
    for (const listener of this.padListeners) listener(padEvent);
  }
}

/** Shared bridge used by the play page, MIDI Learn modal and calibration wizard. */
export const midiBridge = new MidiBridge();
