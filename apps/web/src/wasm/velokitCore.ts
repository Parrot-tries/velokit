// Typed browser bridge over the Rust velokit-core WebAssembly package.
//
// The generated package lives in /wasm/velokit_dsp.js and is produced by
// `pnpm wasm:build` from crates/velokit-dsp. Loading is async; once loaded, every export
// is synchronous, so adapters such as WasmStorageAdapter are drop-in replacements for the
// TypeScript domain implementations after the app's WASM gate resolves.
import type {
  CalibrationSample,
  CalibrationState,
  PracticeSessionRecord,
  StorageLike,
  StorageStateV1,
  VeloKitSettings,
} from "@/engine/Storage";
import { MidiImportError, type MidiImportErrorCode } from "@/engine/midiFile";
import type { ValidationIssue, ValidationResult, VeloKitChart } from "@velokit/chart-schema";

export interface WasmVeloKitStorageHandle {
  load(): string;
  save(state_json: string): string;
  get_settings(): string;
  update_settings(patch_json: string): string;
  get_calibration(): string;
  save_calibration(
    audio_offset_ms: number,
    input_offset_ms: number,
    samples_json?: string | null,
  ): string;
  get_custom_charts(): string;
  save_custom_chart(chart_json: string): string;
  delete_custom_chart(id: string): string;
  set_active_chart_id(id?: string | null): string;
  get_history(): string;
  add_practice_session(record_json: string): string;
  export_state_json(): string;
  import_state_json(json: string): string;
  reset_all(): string;
}

export interface VelokitWasmModule {
  default: (moduleOrPath?: unknown) => Promise<unknown>;
  initSync?: (input: unknown) => unknown;
  WasmVeloKitStorage: new (
    getItem: (key: string) => string | null,
    setItem: (key: string, value: string) => void,
    removeItem: (key: string) => void,
    clock?: (() => number) | null,
  ) => WasmVeloKitStorageHandle;
  validate_chart_json: (json: string) => string;
  parse_chart_json: (json: string) => string;
  midi_to_chart_json: (midi: Uint8Array, title: string) => string;
  detect_onsets_json: (
    samples: Float32Array,
    sampleRate: number,
    bpm: number,
    stepsPerBeat: number,
  ) => string;
  detect_onsets_params_json: (
    samples: Float32Array,
    sampleRate: number,
    bpm: number,
    stepsPerBeat: number,
    sensitivity: number,
    minGapSec: number,
  ) => string;
  pick_drum_model_hits_json: (
    probs: Float32Array,
    vels: Float32Array,
    frames: number,
    threshold: number,
    minGapSec: number,
    peakRadiusFrames: number,
  ) => string;
  finalize_model_hits_json: (
    hitsJson: string,
    durationSec: number,
    sampleRate: number,
    bpm: number,
    stepsPerBeat: number,
    minGapSec: number,
  ) => string;
}

export const VELOKIT_WASM_URL = "/wasm/velokit_dsp.js";

/** Loads and initializes the Rust package. Returns null when the optional WASM build is absent. */
export async function loadVelokitCore(
  moduleUrl: string = VELOKIT_WASM_URL,
): Promise<VelokitWasmModule | null> {
  try {
    const loaded = (await import(
      /* webpackIgnore: true */ /* turbopackIgnore: true */ moduleUrl
    )) as Partial<VelokitWasmModule>;
    if (typeof loaded.default !== "function" || typeof loaded.WasmVeloKitStorage !== "function") {
      return null;
    }
    await loaded.default();
    return loaded as VelokitWasmModule;
  } catch {
    return null;
  }
}

let corePromise: Promise<VelokitWasmModule | null> | null = null;

/** Loads the package at most once per page; later callers share the same promise. */
export function preloadVelokitCore(
  moduleUrl: string = VELOKIT_WASM_URL,
): Promise<VelokitWasmModule | null> {
  corePromise ??= loadVelokitCore(moduleUrl);
  return corePromise;
}

/** Error returned by the core chart/MIDI/auto-chart exports (`{ ok:false, error }`). */
export class WasmCoreError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "WasmCoreError";
    this.code = code;
  }
}

interface CoreEnvelope<T> {
  ok?: boolean;
  data?: T;
  error?: { code?: string; message?: string };
}

function unwrapCoreEnvelope<T>(raw: string): T {
  const envelope = JSON.parse(raw) as CoreEnvelope<T>;
  if (!envelope.ok) {
    throw new WasmCoreError(
      envelope.error?.code ?? "WASM_ERROR",
      envelope.error?.message ?? "WASM call failed",
    );
  }
  return envelope.data as T;
}

/** Runs `validateChart` from `velokit_core::validators` and returns the same result shape. */
export function validateChartWithWasm(wasm: VelokitWasmModule, chart: unknown): ValidationResult {
  return unwrapCoreEnvelope<ValidationResult>(wasm.validate_chart_json(JSON.stringify(chart)));
}

export type WasmParseChartResult =
  { ok: true; chart: VeloKitChart } | { ok: false; errors: ValidationIssue[] };

/** Runs `parseChart` from `velokit_core::validate`, returning Zod-ordered issues on failure. */
export function parseChartWithWasm(wasm: VelokitWasmModule, chart: unknown): WasmParseChartResult {
  const data = unwrapCoreEnvelope<VeloKitChart | { valid: false; errors: ValidationIssue[] }>(
    wasm.parse_chart_json(JSON.stringify(chart)),
  );
  if (data && typeof data === "object" && "valid" in data && data.valid === false) {
    return { ok: false, errors: data.errors };
  }
  return { ok: true, chart: data as VeloKitChart };
}

/** Imports a Standard MIDI File through `velokit_core::midi_file` with typed errors. */
export function importMidiWithWasm(
  wasm: VelokitWasmModule,
  midi: Uint8Array,
  title: string,
): VeloKitChart {
  try {
    return unwrapCoreEnvelope<VeloKitChart>(wasm.midi_to_chart_json(midi, title));
  } catch (error) {
    if (error instanceof WasmCoreError) {
      throw new MidiImportError(error.code as MidiImportErrorCode, error.message);
    }
    throw error;
  }
}

/** Error reconstructed from the storage envelope; carries the original name and Zod issues. */
export class WasmStorageError extends Error {
  issues?: unknown;
  constructor(name: string, message: string, issues?: unknown) {
    super(message);
    this.name = name;
    this.issues = issues;
  }
}

interface StorageEnvelope<T> {
  ok?: boolean;
  data?: T;
  error?: { name?: string; message?: string; issues?: unknown };
}

function unwrapEnvelope<T>(raw: string): T {
  const envelope = JSON.parse(raw) as StorageEnvelope<T>;
  if (!envelope.ok) {
    throw new WasmStorageError(
      envelope.error?.name ?? "Error",
      envelope.error?.message ?? "storage error",
      envelope.error?.issues,
    );
  }
  return envelope.data as T;
}

/**
 * Synchronous storage adapter backed by `velokit_core::storage::VeloKitStorage` inside
 * WASM. Mirrors the public surface of `apps/web/src/engine/Storage.ts`'s VeloKitStorage.
 */
export class WasmStorageAdapter {
  private readonly inner: WasmVeloKitStorageHandle;

  constructor(wasm: VelokitWasmModule, backing: StorageLike, now: () => number = () => Date.now()) {
    this.inner = new wasm.WasmVeloKitStorage(
      (key) => backing.getItem(key),
      (key, value) => backing.setItem(key, value),
      (key) => backing.removeItem(key),
      now,
    );
  }

  load(): StorageStateV1 {
    return unwrapEnvelope(this.inner.load());
  }

  save(state: StorageStateV1): void {
    unwrapEnvelope(this.inner.save(JSON.stringify(state)));
  }

  getSettings(): VeloKitSettings {
    return unwrapEnvelope(this.inner.get_settings());
  }

  updateSettings(patch: Partial<VeloKitSettings>): VeloKitSettings {
    return unwrapEnvelope(this.inner.update_settings(JSON.stringify(patch)));
  }

  getCalibration(): CalibrationState {
    return unwrapEnvelope(this.inner.get_calibration());
  }

  saveCalibration(input: {
    audioOffsetMs: number;
    inputOffsetMs: number;
    samples?: CalibrationSample[];
  }): CalibrationState {
    const samples = Array.isArray(input.samples) ? JSON.stringify(input.samples) : null;
    return unwrapEnvelope(
      this.inner.save_calibration(input.audioOffsetMs, input.inputOffsetMs, samples),
    );
  }

  getCustomCharts(): VeloKitChart[] {
    return unwrapEnvelope(this.inner.get_custom_charts());
  }

  saveCustomChart(chart: unknown): VeloKitChart {
    return unwrapEnvelope(this.inner.save_custom_chart(JSON.stringify(chart ?? null)));
  }

  deleteCustomChart(id: string): boolean {
    return unwrapEnvelope(this.inner.delete_custom_chart(id));
  }

  setActiveChartId(id: string | null): void {
    unwrapEnvelope(this.inner.set_active_chart_id(id));
  }

  getHistory(): PracticeSessionRecord[] {
    return unwrapEnvelope(this.inner.get_history());
  }

  addPracticeSession(record: PracticeSessionRecord): PracticeSessionRecord[] {
    return unwrapEnvelope(this.inner.add_practice_session(JSON.stringify(record)));
  }

  exportStateJson(): string {
    return unwrapEnvelope(this.inner.export_state_json());
  }

  importStateJson(json: string): StorageStateV1 {
    return unwrapEnvelope(this.inner.import_state_json(json));
  }

  resetAll(): StorageStateV1 {
    return unwrapEnvelope(this.inner.reset_all());
  }
}
