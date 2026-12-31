export const SCHEMA_VERSION = 1 as const;

export const DRUM_PAD_IDS = [
  "kick",
  "snare",
  "hihat_closed",
  "hihat_open",
  "tom_high",
  "tom_mid",
  "tom_floor",
  "crash_left",
  "crash_right",
  "ride",
] as const;

export type DrumPadId = (typeof DRUM_PAD_IDS)[number];

export const HAND_VALUES = ["L", "R", "ANY"] as const;
export type Hand = (typeof HAND_VALUES)[number];

export const DIFFICULTIES = ["beginner", "intermediate", "advanced"] as const;
export type Difficulty = (typeof DIFFICULTIES)[number];

export const AUDIO_MODES = ["synth", "local", "url"] as const;
export type AudioMode = (typeof AUDIO_MODES)[number];

export const PAD_GROUPS = ["low", "backbeat", "hihat", "tom", "cymbal"] as const;
export type PadGroup = (typeof PAD_GROUPS)[number];

/** Notes on the same pad closer than this are treated as accidental double-triggers. */
export const MIN_SAME_PAD_GAP_SEC = 0.012;

export const MIN_BPM = 20;
export const MAX_BPM = 400;
export const MAX_CHART_DURATION_SEC = 3600;
export const MAX_NOTES_PER_CHART = 50_000;

export interface PadDefinition {
  readonly id: DrumPadId;
  readonly label: string;
  readonly shortLabel: string;
  readonly gmNote: number;
  readonly group: PadGroup;
  readonly color: string;
  readonly glow: string;
  readonly laneIndex: number;
}

export const PAD_REGISTRY: Record<DrumPadId, PadDefinition> = {
  kick: {
    id: "kick",
    label: "Kick",
    shortLabel: "KICK",
    gmNote: 36,
    group: "low",
    color: "#f6a13a",
    glow: "rgba(246, 161, 58, 0.55)",
    laneIndex: 0,
  },
  snare: {
    id: "snare",
    label: "Snare",
    shortLabel: "SNARE",
    gmNote: 38,
    group: "backbeat",
    color: "#4bd7ff",
    glow: "rgba(75, 215, 255, 0.55)",
    laneIndex: 1,
  },
  hihat_closed: {
    id: "hihat_closed",
    label: "Closed Hi-Hat",
    shortLabel: "CH",
    gmNote: 42,
    group: "hihat",
    color: "#38e6a4",
    glow: "rgba(56, 230, 164, 0.5)",
    laneIndex: 2,
  },
  hihat_open: {
    id: "hihat_open",
    label: "Open Hi-Hat",
    shortLabel: "OH",
    gmNote: 46,
    group: "hihat",
    color: "#8af2c9",
    glow: "rgba(138, 242, 201, 0.5)",
    laneIndex: 3,
  },
  tom_high: {
    id: "tom_high",
    label: "High Tom",
    shortLabel: "T1",
    gmNote: 48,
    group: "tom",
    color: "#ff8d61",
    glow: "rgba(255, 141, 97, 0.5)",
    laneIndex: 4,
  },
  tom_mid: {
    id: "tom_mid",
    label: "Mid Tom",
    shortLabel: "T2",
    gmNote: 47,
    group: "tom",
    color: "#f56d92",
    glow: "rgba(245, 109, 146, 0.5)",
    laneIndex: 5,
  },
  tom_floor: {
    id: "tom_floor",
    label: "Floor Tom",
    shortLabel: "FT",
    gmNote: 43,
    group: "tom",
    color: "#dc64dd",
    glow: "rgba(220, 100, 221, 0.5)",
    laneIndex: 6,
  },
  crash_left: {
    id: "crash_left",
    label: "Left Crash",
    shortLabel: "CR-L",
    gmNote: 49,
    group: "cymbal",
    color: "#ffd166",
    glow: "rgba(255, 209, 102, 0.5)",
    laneIndex: 7,
  },
  crash_right: {
    id: "crash_right",
    label: "Right Crash",
    shortLabel: "CR-R",
    gmNote: 57,
    group: "cymbal",
    color: "#b59cff",
    glow: "rgba(181, 156, 255, 0.5)",
    laneIndex: 8,
  },
  ride: {
    id: "ride",
    label: "Ride",
    shortLabel: "RIDE",
    gmNote: 51,
    group: "cymbal",
    color: "#6fb7ff",
    glow: "rgba(111, 183, 255, 0.5)",
    laneIndex: 9,
  },
};

export const PAD_DEFINITIONS: readonly PadDefinition[] = DRUM_PAD_IDS.map(
  (id) => PAD_REGISTRY[id],
);

export function isDrumPadId(value: unknown): value is DrumPadId {
  return typeof value === "string" && (DRUM_PAD_IDS as readonly string[]).includes(value);
}

export interface ChartAudio {
  mode: AudioMode;
  url?: string;
  durationSec: number;
  offsetMs: number;
}

export interface TempoChange {
  timeSec: number;
  bpm: number;
}

export interface ChartTempo {
  bpm: number;
  timeSignature: [number, number];
  beats: TempoChange[];
  /**
   * Chart-timeline time of beat 0 (bar 1, beat 1). Defaults to 0. Auto-charts
   * set this so the beat grid, bar lines, count-in and metronome line up with
   * the recording when its first beat is not at t = 0.
   */
  originSec?: number;
}

export type KitMapping = Record<DrumPadId, string>;
export type MidiMapping = Record<number, DrumPadId>;
export type KeybindMap = Record<DrumPadId, string[]>;

export interface ChartNote {
  id: string;
  timeSec: number;
  pad: DrumPadId;
  hand: Hand;
  /** Normalized hit strength in [0, 1]. */
  velocity: number;
  accent?: boolean;
}

export interface VeloKitChart {
  schemaVersion: 1;
  id: string;
  title: string;
  artist: string;
  license: string;
  difficulty: Difficulty;
  audio: ChartAudio;
  tempo: ChartTempo;
  kitMapping: KitMapping;
  midiMapping: MidiMapping;
  notes: ChartNote[];
}

export const DEFAULT_KIT_MAPPING: KitMapping = {
  kick: "Kick 1",
  snare: "Snare 1",
  hihat_closed: "Closed Hi-Hat",
  hihat_open: "Open Hi-Hat",
  tom_high: "High Tom",
  tom_mid: "Mid Tom",
  tom_floor: "Floor Tom",
  crash_left: "Crash Left",
  crash_right: "Crash Right",
  ride: "Ride 1",
};

/** General MIDI percussion-map defaults required by the Chart v1 contract. */
export const DEFAULT_MIDI_MAPPING: MidiMapping = {
  36: "kick",
  38: "snare",
  42: "hihat_closed",
  46: "hihat_open",
  48: "tom_high",
  50: "tom_high",
  45: "tom_mid",
  47: "tom_mid",
  41: "tom_floor",
  43: "tom_floor",
  49: "crash_left",
  57: "crash_right",
  51: "ride",
};

export const DEFAULT_KEYBINDS: KeybindMap = {
  kick: ["Space", "KeyV"],
  snare: ["KeyF", "KeyJ"],
  hihat_closed: ["KeyD", "KeyK"],
  hihat_open: ["KeyS", "KeyL"],
  tom_high: ["KeyE", "KeyI"],
  tom_mid: ["KeyR", "KeyU"],
  tom_floor: ["KeyW", "KeyY"],
  crash_left: ["KeyQ", "KeyA"],
  crash_right: ["KeyP", "Semicolon"],
  ride: ["KeyO", "KeyH"],
};

const NAMED_KEY_LABELS: Record<string, string> = {
  Space: "Space",
  Semicolon: ";",
  Quote: "'",
  Comma: ",",
  Period: ".",
  Slash: "/",
  Backslash: "\\",
  BracketLeft: "[",
  BracketRight: "]",
  Minus: "-",
  Equal: "=",
  Backquote: "`",
  Enter: "Enter",
  Escape: "Esc",
  Tab: "Tab",
  Backspace: "Bksp",
  ShiftLeft: "L-Shift",
  ShiftRight: "R-Shift",
  ControlLeft: "L-Ctrl",
  ControlRight: "R-Ctrl",
  AltLeft: "L-Alt",
  AltRight: "R-Alt",
  ArrowLeft: "←",
  ArrowRight: "→",
  ArrowUp: "↑",
  ArrowDown: "↓",
};

/** Human-readable label for a KeyboardEvent.code value. */
export function formatKeyCode(code: string): string {
  const named = NAMED_KEY_LABELS[code];
  if (named) return named;
  if (code.startsWith("Key")) return code.slice(3);
  if (code.startsWith("Digit")) return code.slice(5);
  if (code.startsWith("Numpad")) return `Num${code.slice(6)}`;
  return code;
}

export function cloneMidiMapping(mapping: MidiMapping): MidiMapping {
  const next: MidiMapping = {};
  for (const [note, pad] of Object.entries(mapping)) {
    const numeric = Number(note);
    if (Number.isInteger(numeric) && isDrumPadId(pad)) next[numeric] = pad;
  }
  return next;
}

export function cloneKeybinds(keybinds: KeybindMap): KeybindMap {
  const next = {} as KeybindMap;
  for (const pad of DRUM_PAD_IDS) {
    next[pad] = [...(keybinds[pad] ?? [])];
  }
  return next;
}

export function cloneKitMapping(mapping: KitMapping): KitMapping {
  return { ...mapping };
}
