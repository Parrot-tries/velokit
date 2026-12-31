import { z } from "zod";
import {
  ChartSchema,
  DEFAULT_KEYBINDS,
  DEFAULT_MIDI_MAPPING,
  MidiMappingSchema,
  cloneKeybinds,
  cloneMidiMapping,
  type KeybindMap,
  type MidiMapping,
  type VeloKitChart,
} from "@velokit/chart-schema";
import { hasModelAutoChart, withGridOriginFromNotes } from "@/engine/autoChartPost";

export const STORAGE_VERSION = 1;
export const STORAGE_KEY = "velokit.state.v1";
export const LEGACY_STATE_KEY = "velokit:v0:state";
export const LEGACY_SETTINGS_KEY = "velokit:v0:settings";
export const LEGACY_CHARTS_KEY = "velokit:v0:charts";

const MAX_HISTORY = 100;
const MAX_CUSTOM_CHARTS = 100;
const MAX_CALIBRATION_SAMPLES = 100;

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface CalibrationSample {
  deltaMs: number;
  capturedAt: string;
}

export interface CalibrationState {
  audioOffsetMs: number;
  inputOffsetMs: number;
  samples: CalibrationSample[];
  updatedAt: string | null;
}

export interface VeloKitSettings {
  audioOffsetMs: number;
  inputOffsetMs: number;
  keybinds: KeybindMap;
  midiMapping: MidiMapping;
  midiVelocityScale: number;
  metronome: boolean;
  guide: boolean;
}

export interface PracticeCounts {
  perfect: number;
  great: number;
  good: number;
  miss: number;
}

export interface PracticeSessionRecord {
  id: string;
  chartId: string;
  chartTitle: string;
  startedAt: string;
  endedAt: string;
  speed: number;
  score: number;
  accuracyPct: number;
  maxCombo: number;
  counts: PracticeCounts;
  averageDeltaMs: number | null;
  rushingMs: number | null;
  draggingMs: number | null;
  strayPresses: number;
}

export interface StorageStateV1 {
  version: 1;
  settings: VeloKitSettings;
  calibration: CalibrationState;
  customCharts: VeloKitChart[];
  history: PracticeSessionRecord[];
  activeChartId: string | null;
}

const offsetMsSchema = z.number().finite().min(-500).max(500);
const nonNegativeInt = z.number().int().min(0);

const KeybindMapSchema = z
  .object({
    kick: z.array(z.string().min(1).max(32)).max(8),
    snare: z.array(z.string().min(1).max(32)).max(8),
    hihat_closed: z.array(z.string().min(1).max(32)).max(8),
    hihat_open: z.array(z.string().min(1).max(32)).max(8),
    tom_high: z.array(z.string().min(1).max(32)).max(8),
    tom_mid: z.array(z.string().min(1).max(32)).max(8),
    tom_floor: z.array(z.string().min(1).max(32)).max(8),
    crash_left: z.array(z.string().min(1).max(32)).max(8),
    crash_right: z.array(z.string().min(1).max(32)).max(8),
    ride: z.array(z.string().min(1).max(32)).max(8),
  })
  .strict();

export const SettingsSchema = z
  .object({
    audioOffsetMs: offsetMsSchema,
    inputOffsetMs: offsetMsSchema,
    keybinds: KeybindMapSchema,
    midiMapping: MidiMappingSchema,
    midiVelocityScale: z.number().finite().min(0.25).max(2),
    metronome: z.boolean(),
    guide: z.boolean(),
  })
  .strict();

export const CalibrationSampleSchema = z
  .object({
    deltaMs: z.number().finite().min(-500).max(500),
    capturedAt: z.string().min(1).max(64),
  })
  .strict();

export const CalibrationStateSchema = z
  .object({
    audioOffsetMs: offsetMsSchema,
    inputOffsetMs: offsetMsSchema,
    samples: z.array(CalibrationSampleSchema).max(MAX_CALIBRATION_SAMPLES),
    updatedAt: z.string().min(1).max(64).nullable(),
  })
  .strict();

export const PracticeCountsSchema = z
  .object({
    perfect: nonNegativeInt,
    great: nonNegativeInt,
    good: nonNegativeInt,
    miss: nonNegativeInt,
  })
  .strict();

export const PracticeSessionSchema = z
  .object({
    id: z.string().min(1).max(128),
    chartId: z.string().min(1).max(128),
    chartTitle: z.string().min(1).max(160),
    startedAt: z.string().min(1).max(64),
    endedAt: z.string().min(1).max(64),
    speed: z.number().finite().min(0.25).max(2),
    score: nonNegativeInt,
    accuracyPct: z.number().finite().min(0).max(100),
    maxCombo: nonNegativeInt,
    counts: PracticeCountsSchema,
    averageDeltaMs: z.number().finite().nullable(),
    rushingMs: z.number().finite().nullable(),
    draggingMs: z.number().finite().nullable(),
    strayPresses: nonNegativeInt,
  })
  .strict();

export const StorageStateSchema = z
  .object({
    version: z.literal(STORAGE_VERSION),
    settings: SettingsSchema,
    calibration: CalibrationStateSchema,
    customCharts: z.array(ChartSchema).max(MAX_CUSTOM_CHARTS),
    history: z.array(PracticeSessionSchema).max(MAX_HISTORY),
    activeChartId: z.string().min(1).max(128).nullable(),
  })
  .strict();

export function createDefaultSettings(): VeloKitSettings {
  return {
    audioOffsetMs: 0,
    inputOffsetMs: 0,
    keybinds: cloneKeybinds(DEFAULT_KEYBINDS),
    midiMapping: cloneMidiMapping(DEFAULT_MIDI_MAPPING),
    midiVelocityScale: 1,
    metronome: true,
    guide: true,
  };
}

export function createDefaultCalibration(): CalibrationState {
  return {
    audioOffsetMs: 0,
    inputOffsetMs: 0,
    samples: [],
    updatedAt: null,
  };
}

export function createDefaultState(): StorageStateV1 {
  return {
    version: STORAGE_VERSION,
    settings: createDefaultSettings(),
    calibration: createDefaultCalibration(),
    customCharts: [],
    history: [],
    activeChartId: null,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function finiteOr(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function clamp(value: number, minimum: number, maximum: number): number {
  return Math.min(maximum, Math.max(minimum, value));
}

function rawToMidiMapping(value: unknown): Record<string, string> | null {
  if (!isRecord(value)) return null;
  const output: Record<string, string> = {};
  for (const [key, pad] of Object.entries(value)) {
    if (typeof pad === "string" && /^\d{1,3}$/.test(key)) output[key] = pad;
  }
  return output;
}

function migrateKeybinds(value: unknown): KeybindMap {
  const defaults = cloneKeybinds(DEFAULT_KEYBINDS);
  if (!isRecord(value)) return defaults;
  for (const pad of Object.keys(defaults) as Array<keyof KeybindMap>) {
    const candidate = value[pad];
    if (
      Array.isArray(candidate) &&
      candidate.length > 0 &&
      candidate.every((item) => typeof item === "string" && item.length > 0 && item.length <= 32)
    ) {
      defaults[pad] = candidate.slice(0, 8);
    }
  }
  return defaults;
}

/**
 * Migrates the v0 prototype shape into the v1 state. The v0 settings blob used
 * `audioMs` / `inputMs`, `keybinds`, `midiMap` and unsigned velocity. Charts and history
 * were stored under separate keys and are merged by `Storage.load`.
 */
export function migrateV0State(raw: unknown): StorageStateV1 {
  const state = createDefaultState();
  if (!isRecord(raw)) return state;
  const settings = isRecord(raw.settings) ? raw.settings : raw;
  const audioOffsetMs = clamp(finiteOr(settings.audioMs ?? settings.audioOffsetMs, 0), -500, 500);
  const inputOffsetMs = clamp(finiteOr(settings.inputMs ?? settings.inputOffsetMs, 0), -500, 500);
  state.settings.audioOffsetMs = audioOffsetMs;
  state.settings.inputOffsetMs = inputOffsetMs;
  state.settings.keybinds = migrateKeybinds(settings.keybinds);
  const midiMap = rawToMidiMapping(settings.midiMap ?? settings.midiMapping);
  if (midiMap) {
    const parsed = MidiMappingSchema.safeParse(midiMap);
    if (parsed.success) state.settings.midiMapping = parsed.data;
  }
  state.settings.midiVelocityScale = clamp(finiteOr(settings.velocity ?? 1, 1), 0.25, 2);
  if (typeof settings.metronome === "boolean") state.settings.metronome = settings.metronome;
  if (typeof settings.guide === "boolean") state.settings.guide = settings.guide;
  state.calibration.audioOffsetMs = audioOffsetMs;
  state.calibration.inputOffsetMs = inputOffsetMs;

  const charts = Array.isArray(raw.charts) ? raw.charts : [];
  for (const candidate of charts) {
    const parsed = ChartSchema.safeParse(candidate);
    if (parsed.success && state.customCharts.length < MAX_CUSTOM_CHARTS) {
      state.customCharts.push(parsed.data);
    }
  }
  if (Array.isArray(raw.history)) {
    for (const item of raw.history.slice(0, MAX_HISTORY)) {
      const parsed = PracticeSessionSchema.safeParse(item);
      if (parsed.success) state.history.push(parsed.data);
    }
  }
  return state;
}

/** Validates and migrates any persisted payload into the current schema. */
export function migrateStoredState(raw: unknown): StorageStateV1 {
  if (!isRecord(raw)) return createDefaultState();
  if (raw.version === 0) return migrateV0State(raw);
  if (raw.version !== STORAGE_VERSION) return createDefaultState();
  const parsed = StorageStateSchema.safeParse(raw);
  return parsed.success ? parsed.data : createDefaultState();
}

function parseJson(raw: string | null): unknown {
  if (raw === null) return null;
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return null;
  }
}

class MemoryStorage implements StorageLike {
  private values = new Map<string, string>();

  getItem(key: string): string | null {
    return this.values.get(key) ?? null;
  }

  setItem(key: string, value: string): void {
    this.values.set(key, value);
  }

  removeItem(key: string): void {
    this.values.delete(key);
  }
}

function resolveDefaultStorage(): StorageLike {
  try {
    if (typeof window !== "undefined" && window.localStorage) {
      return window.localStorage;
    }
  } catch {
    // Private-mode or sandboxed iframes can throw on access; fall through to memory.
  }
  return new MemoryStorage();
}

function cloneState(state: StorageStateV1): StorageStateV1 {
  return {
    version: STORAGE_VERSION,
    settings: {
      ...state.settings,
      keybinds: cloneKeybinds(state.settings.keybinds),
      midiMapping: cloneMidiMapping(state.settings.midiMapping),
    },
    calibration: {
      ...state.calibration,
      samples: state.calibration.samples.map((sample) => ({ ...sample })),
    },
    customCharts: state.customCharts.map((chart) => structuredClone(chart)),
    history: state.history.map((record) => ({ ...record, counts: { ...record.counts } })),
    activeChartId: state.activeChartId,
  };
}

/**
 * Versioned localStorage persistence. Every read validates through Zod; malformed or
 * unknown payloads fall back to defaults instead of crashing the application.
 */
export class VeloKitStorage {
  private readonly backing: StorageLike;
  private readonly now: () => number;

  constructor(backing?: StorageLike | null, now: () => number = () => Date.now()) {
    this.backing = backing ?? resolveDefaultStorage();
    this.now = now;
  }

  private nowIso(): string {
    return new Date(this.now()).toISOString();
  }

  load(): StorageStateV1 {
    const currentRaw = this.backing.getItem(STORAGE_KEY);
    if (currentRaw !== null) {
      const state = cloneState(migrateStoredState(parseJson(currentRaw)));
      // Saved model charts from before tempo.originSec existed get their beat
      // grid aligned to their own notes once, so Play's bar lines and Easy-mode
      // metronome stop assuming beat 1 is at t = 0.
      let aligned = false;
      for (let index = 0; index < state.customCharts.length; index += 1) {
        const chart = state.customCharts[index];
        if (!chart || chart.tempo.originSec !== undefined) continue;
        if (!hasModelAutoChart(this.backing, chart.id)) continue;
        const next = withGridOriginFromNotes(chart);
        if (next !== chart) {
          state.customCharts[index] = next;
          aligned = true;
        }
      }
      if (aligned) {
        try {
          this.persist(state);
        } catch {
          // A full or read-only store still gets the aligned chart for this read.
        }
      }
      return state;
    }

    const legacyStateRaw = this.backing.getItem(LEGACY_STATE_KEY);
    const legacySettingsRaw = this.backing.getItem(LEGACY_SETTINGS_KEY);
    const legacyChartsRaw = this.backing.getItem(LEGACY_CHARTS_KEY);
    if (legacyStateRaw !== null || legacySettingsRaw !== null || legacyChartsRaw !== null) {
      const legacyState = parseJson(legacyStateRaw);
      const legacySettings = parseJson(legacySettingsRaw);
      const legacyCharts = parseJson(legacyChartsRaw);
      const merged: Record<string, unknown> = isRecord(legacyState) ? { ...legacyState } : {};
      if (isRecord(legacySettings)) {
        merged.settings = legacySettings;
      }
      if (Array.isArray(legacyCharts)) merged.charts = legacyCharts;
      const migrated = migrateV0State(merged);
      this.persist(migrated);
      for (const key of [LEGACY_STATE_KEY, LEGACY_SETTINGS_KEY, LEGACY_CHARTS_KEY]) {
        this.backing.removeItem(key);
      }
      return clonedOrThrow(migrated);
    }

    return createDefaultState();
  }

  save(state: StorageStateV1): void {
    const validated = StorageStateSchema.parse({
      ...state,
      version: STORAGE_VERSION,
    });
    this.persist(validated as StorageStateV1);
  }

  private persist(state: StorageStateV1): void {
    this.backing.setItem(STORAGE_KEY, JSON.stringify(state));
  }

  getSettings(): VeloKitSettings {
    return this.load().settings;
  }

  updateSettings(patch: Partial<VeloKitSettings>): VeloKitSettings {
    const state = this.load();
    const next: VeloKitSettings = {
      ...state.settings,
      ...patch,
      keybinds: patch.keybinds ? cloneKeybinds(patch.keybinds) : state.settings.keybinds,
      midiMapping: patch.midiMapping
        ? cloneMidiMapping(patch.midiMapping)
        : state.settings.midiMapping,
    };
    const validated = SettingsSchema.parse(next) as VeloKitSettings;
    state.settings = validated;
    if (patch.audioOffsetMs !== undefined || patch.inputOffsetMs !== undefined) {
      state.calibration.audioOffsetMs = validated.audioOffsetMs;
      state.calibration.inputOffsetMs = validated.inputOffsetMs;
    }
    this.save(state);
    return cloneState(state).settings;
  }

  getCalibration(): CalibrationState {
    return this.load().calibration;
  }

  saveCalibration(input: {
    audioOffsetMs: number;
    inputOffsetMs: number;
    samples?: CalibrationSample[];
  }): CalibrationState {
    const state = this.load();
    const calibration: CalibrationState = {
      audioOffsetMs: clamp(finiteOr(input.audioOffsetMs, 0), -500, 500),
      inputOffsetMs: clamp(finiteOr(input.inputOffsetMs, 0), -500, 500),
      samples: (input.samples ?? []).slice(-MAX_CALIBRATION_SAMPLES),
      updatedAt: this.nowIso(),
    };
    const validated = CalibrationStateSchema.parse(calibration) as CalibrationState;
    state.calibration = validated;
    state.settings.audioOffsetMs = validated.audioOffsetMs;
    state.settings.inputOffsetMs = validated.inputOffsetMs;
    this.save(state);
    return { ...validated, samples: validated.samples.map((sample) => ({ ...sample })) };
  }

  getCustomCharts(): VeloKitChart[] {
    return this.load().customCharts;
  }

  saveCustomChart(chart: unknown): VeloKitChart {
    const parsed = ChartSchema.parse(chart);
    const state = this.load();
    const existingIndex = state.customCharts.findIndex((item) => item.id === parsed.id);
    if (existingIndex >= 0) {
      state.customCharts[existingIndex] = parsed;
    } else {
      if (state.customCharts.length >= MAX_CUSTOM_CHARTS) {
        throw new Error(`Custom chart limit reached (${MAX_CUSTOM_CHARTS})`);
      }
      state.customCharts.push(parsed);
    }
    state.activeChartId = parsed.id;
    this.save(state);
    return structuredClone(parsed);
  }

  deleteCustomChart(id: string): boolean {
    const state = this.load();
    const nextCharts = state.customCharts.filter((chart) => chart.id !== id);
    if (nextCharts.length === state.customCharts.length) return false;
    state.customCharts = nextCharts;
    if (state.activeChartId === id) state.activeChartId = null;
    this.save(state);
    return true;
  }

  setActiveChartId(id: string | null): void {
    const state = this.load();
    state.activeChartId = id;
    this.save(state);
  }

  getHistory(): PracticeSessionRecord[] {
    return this.load().history;
  }

  addPracticeSession(record: PracticeSessionRecord): PracticeSessionRecord[] {
    const parsed = PracticeSessionSchema.parse(record);
    const state = this.load();
    state.history = [parsed, ...state.history].slice(0, MAX_HISTORY);
    this.save(state);
    return cloneState(state).history;
  }

  exportStateJson(): string {
    return `${JSON.stringify(this.load(), null, 2)}\n`;
  }

  importStateJson(json: string): StorageStateV1 {
    const parsed = parseJson(json);
    if (parsed === null) throw new Error("Backup is not valid JSON");
    const migrated = migrateStoredState(parsed);
    this.save(migrated);
    return cloneState(migrated);
  }

  resetAll(): StorageStateV1 {
    const fresh = createDefaultState();
    this.persist(fresh);
    return fresh;
  }
}

function clonedOrThrow(state: StorageStateV1): StorageStateV1 {
  return cloneState(StorageStateSchema.parse(state) as StorageStateV1);
}

export function createMemoryStorage(): StorageLike {
  return new MemoryStorage();
}
