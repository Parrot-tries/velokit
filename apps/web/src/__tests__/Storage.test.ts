import { describe, expect, it } from "vitest";
import {
  DEFAULT_KEYBINDS,
  DEFAULT_MIDI_MAPPING,
  cloneStarterGroove,
  normalizeChart,
} from "@velokit/chart-schema";
import {
  LEGACY_CHARTS_KEY,
  LEGACY_SETTINGS_KEY,
  LEGACY_STATE_KEY,
  STORAGE_KEY,
  VeloKitStorage,
  createDefaultState,
  createMemoryStorage,
  migrateStoredState,
  type PracticeSessionRecord,
  type StorageLike,
} from "@/engine/Storage";

function makeClock(start = Date.UTC(2026, 0, 1)): () => number {
  let tick = start;
  return () => {
    tick += 1000;
    return tick;
  };
}

function makeSession(index: number): PracticeSessionRecord {
  return {
    id: `session-${index}`,
    chartId: "pocket-backbeat",
    chartTitle: "Pocket Backbeat",
    startedAt: "2026-01-01T00:00:00.000Z",
    endedAt: "2026-01-01T00:01:00.000Z",
    speed: 1,
    score: 12345 + index,
    accuracyPct: 88.5,
    maxCombo: 14,
    counts: { perfect: 10, great: 2, good: 1, miss: 1 },
    averageDeltaMs: -4.2,
    rushingMs: -6.1,
    draggingMs: 2.4,
    strayPresses: 1,
  };
}

function memoryWith(entries: Record<string, string> = {}): StorageLike {
  const memory = createMemoryStorage();
  for (const [key, value] of Object.entries(entries)) memory.setItem(key, value);
  return memory;
}

describe("VeloKitStorage", () => {
  it("returns fresh defaults when empty", () => {
    const storage = new VeloKitStorage(memoryWith(), makeClock());
    const state = storage.load();
    expect(state.version).toBe(1);
    expect(state.settings.audioOffsetMs).toBe(0);
    expect(state.settings.inputOffsetMs).toBe(0);
    expect(state.settings.keybinds).toEqual(DEFAULT_KEYBINDS);
    expect(state.settings.midiMapping).toEqual(DEFAULT_MIDI_MAPPING);
    expect(state.settings.midiVelocityScale).toBe(1);
    expect(state.customCharts).toEqual([]);
    expect(state.history).toEqual([]);
    expect(state).not.toBe(storage.load());
  });

  it("persists calibration offsets and settings across instances", () => {
    const backing = createMemoryStorage();
    const storage = new VeloKitStorage(backing, makeClock());
    storage.saveCalibration({
      audioOffsetMs: 38,
      inputOffsetMs: -12,
      samples: [{ deltaMs: 38, capturedAt: "2026-01-01T00:00:00.000Z" }],
    });
    expect(backing.getItem(STORAGE_KEY)).toContain('"audioOffsetMs":38');

    const second = new VeloKitStorage(backing, makeClock());
    const settings = second.getSettings();
    expect(settings.audioOffsetMs).toBe(38);
    expect(settings.inputOffsetMs).toBe(-12);
    const calibration = second.getCalibration();
    expect(calibration.samples).toHaveLength(1);
    expect(calibration.updatedAt).toBe("2026-01-01T00:00:01.000Z");

    const updated = second.updateSettings({ midiVelocityScale: 1.4, metronome: false });
    expect(updated.midiVelocityScale).toBe(1.4);
    expect(updated.metronome).toBe(false);
    expect(updated.audioOffsetMs).toBe(38);
  });

  it("rejects out-of-range settings without corrupting stored state", () => {
    const storage = new VeloKitStorage(memoryWith(), makeClock());
    expect(() => storage.updateSettings({ audioOffsetMs: 999 })).toThrow();
    expect(storage.getSettings().audioOffsetMs).toBe(0);
  });

  it("persists keybinds and numeric MIDI mappings", () => {
    const backing = createMemoryStorage();
    const storage = new VeloKitStorage(backing, makeClock());
    storage.updateSettings({
      keybinds: { ...DEFAULT_KEYBINDS, kick: ["KeyC", "KeyV"] },
      midiMapping: { 36: "kick", 38: "snare", 40: "hihat_open" },
    });
    const reloaded = new VeloKitStorage(backing).getSettings();
    expect(reloaded.keybinds.kick).toEqual(["KeyC", "KeyV"]);
    expect(reloaded.midiMapping[40]).toBe("hihat_open");
    expect(Object.keys(reloaded.midiMapping).sort()).toEqual(["36", "38", "40"]);
  });

  it("saves, replaces and deletes validated custom charts", () => {
    const storage = new VeloKitStorage(memoryWith(), makeClock());
    const groove = cloneStarterGroove("pocket-backbeat");
    const saved = storage.saveCustomChart({ ...groove, id: "my-pocket", title: "My Pocket" });
    expect(saved.id).toBe("my-pocket");
    expect(storage.getCustomCharts()).toHaveLength(1);
    expect(storage.load().activeChartId).toBe("my-pocket");

    const revised = normalizeChart({ ...saved, title: "My Pocket v2" });
    storage.saveCustomChart(revised);
    expect(storage.getCustomCharts()).toHaveLength(1);
    expect(storage.getCustomCharts()[0]?.title).toBe("My Pocket v2");

    expect(storage.deleteCustomChart("missing")).toBe(false);
    expect(storage.deleteCustomChart("my-pocket")).toBe(true);
    expect(storage.getCustomCharts()).toHaveLength(0);
    expect(storage.load().activeChartId).toBeNull();
  });

  it("rejects invalid custom chart payloads", () => {
    const storage = new VeloKitStorage(memoryWith(), makeClock());
    expect(() => storage.saveCustomChart({ id: "broken" })).toThrow();
    expect(storage.getCustomCharts()).toHaveLength(0);
  });

  it("prepends history and caps it at 100 entries", () => {
    const storage = new VeloKitStorage(memoryWith(), makeClock());
    for (let index = 0; index < 105; index += 1) {
      storage.addPracticeSession(makeSession(index));
    }
    const history = storage.getHistory();
    expect(history).toHaveLength(100);
    expect(history[0]?.id).toBe("session-104");
    expect(history[99]?.id).toBe("session-5");
  });

  it("falls back to defaults for corrupt, invalid or future payloads", () => {
    const corrupt = new VeloKitStorage(memoryWith({ [STORAGE_KEY]: "{not json" }));
    expect(corrupt.load().history).toEqual([]);

    const invalid = new VeloKitStorage(
      memoryWith({ [STORAGE_KEY]: JSON.stringify({ version: 1, settings: {} }) }),
    );
    expect(invalid.load().settings.audioOffsetMs).toBe(0);

    const future = new VeloKitStorage(
      memoryWith({ [STORAGE_KEY]: JSON.stringify({ ...createDefaultState(), version: 77 }) }),
    );
    expect(future.load().version).toBe(1);
    expect(future.load().customCharts).toEqual([]);
  });

  it("migrates a v0 state payload and clamps legacy ranges", () => {
    const groove = cloneStarterGroove("ghost-note-funk");
    const legacy = memoryWith({
      [LEGACY_STATE_KEY]: JSON.stringify({
        version: 0,
        settings: {
          audioMs: 42,
          inputMs: -7,
          keybinds: { kick: ["KeyZ"] },
          midiMap: { "36": "snare", "99": "ride" },
          velocity: 1.5,
          metronome: false,
        },
        charts: [groove],
        history: [makeSession(1)],
      }),
    });
    const storage = new VeloKitStorage(legacy, makeClock());
    const migrated = storage.load();

    expect(migrated.version).toBe(1);
    expect(migrated.settings.audioOffsetMs).toBe(42);
    expect(migrated.settings.inputOffsetMs).toBe(-7);
    expect(migrated.settings.keybinds.kick).toEqual(["KeyZ"]);
    expect(migrated.settings.keybinds.snare).toEqual(DEFAULT_KEYBINDS.snare);
    expect(migrated.settings.midiMapping[36]).toBe("snare");
    expect(migrated.settings.midiMapping[99]).toBe("ride");
    expect(migrated.settings.midiVelocityScale).toBe(1.5);
    expect(migrated.settings.metronome).toBe(false);
    expect(migrated.customCharts).toHaveLength(1);
    expect(migrated.customCharts[0]?.id).toBe(groove.id);
    expect(migrated.history).toHaveLength(1);
    expect(legacy.getItem(LEGACY_STATE_KEY)).toBeNull();
    expect(legacy.getItem(STORAGE_KEY)).not.toBeNull();
  });

  it("migrates split legacy settings and charts keys", () => {
    const groove = cloneStarterGroove("half-time-shuffle");
    const legacy = memoryWith({
      [LEGACY_SETTINGS_KEY]: JSON.stringify({ audioMs: 15, inputMs: 5 }),
      [LEGACY_CHARTS_KEY]: JSON.stringify([groove]),
    });
    const storage = new VeloKitStorage(legacy, makeClock());
    const migrated = storage.load();
    expect(migrated.settings.audioOffsetMs).toBe(15);
    expect(migrated.customCharts[0]?.id).toBe("half-time-shuffle");
    expect(legacy.getItem(LEGACY_SETTINGS_KEY)).toBeNull();
    expect(legacy.getItem(LEGACY_CHARTS_KEY)).toBeNull();
  });

  it("normalizes direct version-0 payloads", () => {
    const state = migrateStoredState({
      version: 0,
      audioMs: 5000,
      inputMs: -9000,
      midiMap: { "36": "kick" },
    });
    expect(state.settings.audioOffsetMs).toBe(500);
    expect(state.settings.inputOffsetMs).toBe(-500);
    expect(state.settings.midiMapping[36]).toBe("kick");
    expect(state.version).toBe(1);
  });

  it("exports and imports state JSON, and resets all data", () => {
    const backing = createMemoryStorage();
    const storage = new VeloKitStorage(backing, makeClock());
    storage.updateSettings({ audioOffsetMs: 12 });
    storage.saveCustomChart(cloneStarterGroove("pocket-backbeat"));
    const backup = storage.exportStateJson();

    const other = new VeloKitStorage(createMemoryStorage(), makeClock());
    const imported = other.importStateJson(backup);
    expect(imported.settings.audioOffsetMs).toBe(12);
    expect(imported.customCharts).toHaveLength(1);
    expect(() => other.importStateJson("not json")).toThrow();

    const fresh = storage.resetAll();
    expect(fresh.settings.audioOffsetMs).toBe(0);
    expect(fresh.customCharts).toEqual([]);
  });
});
