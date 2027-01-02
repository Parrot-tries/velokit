// Generates Storage migration and VeloKitStorage operation parity fixtures from
// the live TypeScript implementation.
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_KEYBINDS, cloneStarterGroove } from "@velokit/chart-schema";
import {
  LEGACY_CHARTS_KEY,
  LEGACY_SETTINGS_KEY,
  LEGACY_STATE_KEY,
  STORAGE_KEY,
  VeloKitStorage,
  createDefaultState,
  createMemoryStorage,
  migrateStoredState,
  migrateV0State,
  type PracticeSessionRecord,
  type StorageLike,
} from "@/engine/Storage";

const here = path.dirname(fileURLToPath(import.meta.url));
const outDir = path.resolve(here, "..", "fixtures");
mkdirSync(outDir, { recursive: true });

const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

function makeSession(
  index: number,
  patch: Partial<PracticeSessionRecord> = {},
): PracticeSessionRecord {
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
    ...patch,
  };
}

const START_MS = Date.UTC(2026, 0, 1);

// ---------------------------------------------------------------------------
// Direct migration cases
// ---------------------------------------------------------------------------
const migrateCases: any[] = [];
function addMigrate(name: string, raw: unknown) {
  const safe = raw === undefined ? null : clone(raw);
  migrateCases.push({
    name,
    raw: safe,
    stored: migrateStoredState(safe),
    v0: migrateV0State(safe),
  });
}

for (const [index, raw] of [null, [], "x", 5, true, false, [1, 2], "0"].entries()) {
  addMigrate(`primitive-${index}`, raw);
}
addMigrate("empty-object", {});
addMigrate("v0-empty", { version: 0 });
addMigrate("v0-settings-null", { version: 0, settings: null, audioMs: 12 });
addMigrate("v0-settings-array", { version: 0, settings: [1, 2], inputMs: -8 });
addMigrate("v0-settings-string", { version: 0, settings: "x" });
addMigrate("v0-offsets-basic", { version: 0, settings: { audioMs: 42, inputMs: -7 } });
addMigrate("v0-offsets-offset-names", {
  version: 0,
  settings: { audioOffsetMs: 25, inputOffsetMs: -25 },
});
addMigrate("v0-offsets-coalesce", {
  version: 0,
  settings: { audioMs: null, audioOffsetMs: 33, inputMs: 9999, inputOffsetMs: -9999 },
});
addMigrate("v0-offsets-null-fallthrough", {
  version: 0,
  settings: { audioMs: null, audioOffsetMs: null, inputMs: null, inputOffsetMs: null },
});
addMigrate("v0-offsets-invalid-types", {
  version: 0,
  settings: { audioMs: "42", audioOffsetMs: 10, inputMs: true, inputOffsetMs: 20 },
});
addMigrate("v0-offsets-clamp", { version: 0, settings: { audioMs: 5000, inputMs: -9000 } });
addMigrate("v0-offsets-fractional", { version: 0, settings: { audioMs: -12.5, inputMs: 0.25 } });
addMigrate("v0-flat-top-level", {
  version: 0,
  audioMs: 18,
  inputMs: -18,
  velocity: 0.5,
  metronome: false,
});

addMigrate("v0-keybinds-valid", {
  version: 0,
  settings: { keybinds: { kick: ["KeyZ"], snare: ["KeyA", "KeyB"], ride: [] } },
});
addMigrate("v0-keybinds-slice-8", {
  version: 0,
  settings: {
    keybinds: {
      kick: ["K1", "K2", "K3", "K4", "K5", "K6", "K7", "K8", "K9", "K10"],
      snare: ["S1"],
    },
  },
});
addMigrate("v0-keybinds-invalid-ninth-rejects", {
  version: 0,
  settings: {
    keybinds: { kick: ["K1", "K2", "K3", "K4", "K5", "K6", "K7", "K8", 9] },
  },
});
addMigrate("v0-keybinds-invalid-values", {
  version: 0,
  settings: {
    keybinds: {
      kick: [""],
      snare: ["x".repeat(33)],
      hihat_closed: ["x".repeat(32)],
      hihat_open: [5],
      tom_high: "KeyA",
      tom_mid: null,
      tom_floor: ["ok", null],
      crash_left: ["\u{1F600}".repeat(16)],
      crash_right: ["\u{1F600}".repeat(17)],
      ride: ["a", "b"],
      extra: ["ignored"],
    },
  },
});
addMigrate("v0-keybinds-non-record", { version: 0, settings: { keybinds: ["KeyA"] } });

addMigrate("v0-midi-valid", {
  version: 0,
  settings: { midiMap: { "36": "kick", "38": "snare", "99": "ride" } },
});
addMigrate("v0-midi-invalid-keys-filtered", {
  version: 0,
  settings: {
    midiMap: {
      abc: "kick",
      "1234": "snare",
      "": "ride",
      " 36": "kick",
      "٣٦": "snare",
      "40": "hihat_open",
      "036": "kick",
    },
  },
});
addMigrate("v0-midi-refine-failure-keeps-defaults", {
  version: 0,
  settings: { midiMap: { "36": "kick", "128": "snare" } },
});
addMigrate("v0-midi-invalid-pad-keeps-defaults", {
  version: 0,
  settings: { midiMap: { "36": "kick", "37": "cowbell" } },
});
addMigrate("v0-midi-nonstrings-filtered", {
  version: 0,
  settings: { midiMap: { "36": "kick", "37": 5, "38": null, "39": "snare" } },
});
addMigrate("v0-midi-leading-zero-overwrite", {
  version: 0,
  settings: { midiMap: { "036": "snare", "36": "kick" } },
});
addMigrate("v0-midi-leading-zero-reverse", {
  version: 0,
  settings: { midiMap: { "36": "kick", "036": "snare" } },
});
addMigrate("v0-midi-empty", { version: 0, settings: { midiMap: {} } });
addMigrate("v0-midi-fallback-midiMapping", {
  version: 0,
  settings: { midiMap: null, midiMapping: { "51": "ride" } },
});
addMigrate("v0-midi-both-null", {
  version: 0,
  settings: { midiMap: null, midiMapping: null },
});
addMigrate("v0-midi-non-record", { version: 0, settings: { midiMap: ["kick"] } });
addMigrate("v0-midi-boundary", {
  version: 0,
  settings: { midiMap: { "0": "kick", "127": "ride", "00": "snare" } },
});

addMigrate("v0-velocity-metronome-guide", {
  version: 0,
  settings: { velocity: 1.5, metronome: false, guide: false },
});
addMigrate("v0-velocity-clamps", {
  version: 0,
  settings: { velocity: 99, metronome: "no", guide: 1 },
});
addMigrate("v0-velocity-negative", { version: 0, settings: { velocity: -5, metronome: true } });
addMigrate("v0-velocity-invalid", { version: 0, settings: { velocity: null, metronome: false } });

{
  const g1 = cloneStarterGroove("ghost-note-funk");
  const g2 = cloneStarterGroove("half-time-shuffle");
  addMigrate("v0-charts-history", {
    version: 0,
    settings: { audioMs: 10 },
    charts: [g1, { id: "broken" }, { ...g2, title: "  Padded Title  ", extra: true }, g2],
    history: [makeSession(1), { id: "bad" }, makeSession(2)],
  });
}

{
  const charts = [];
  for (let i = 0; i < 105; i += 1) {
    const chart = cloneStarterGroove("pocket-backbeat");
    chart.id = `cap-${i}`;
    chart.title = `Cap ${i}`;
    charts.push(chart);
  }
  addMigrate("v0-charts-cap-100", { version: 0, charts });
  const history = [];
  for (let i = 0; i < 105; i += 1) history.push(makeSession(i));
  history[103] = { id: "invalid-beyond-slice" };
  addMigrate("v0-history-slice-before-parse", { version: 0, history });
}

{
  const base = createDefaultState();
  addMigrate("v1-default", base);
  addMigrate("v1-default-float-version", { ...base, version: 1.0 });
  addMigrate("v1-unknown-top-key", { ...base, extra: true });
  addMigrate("v1-missing-field", { ...base, history: undefined });
  addMigrate("v1-wrong-version-string", { ...base, version: "1" });
  addMigrate("v1-wrong-version-77", { ...base, version: 77 });
  addMigrate("v1-negative-zero-version", { ...base, version: -0 });
  addMigrate("v1-null-raw-version", { ...base, version: null });

  const variants: Array<[string, (s: any) => void]> = [
    [
      "offset-high",
      (s) => {
        s.settings.audioOffsetMs = 501;
      },
    ],
    [
      "offset-low",
      (s) => {
        s.settings.inputOffsetMs = -501;
      },
    ],
    [
      "offset-string",
      (s) => {
        s.settings.audioOffsetMs = "0";
      },
    ],
    [
      "offset-int-ok",
      (s) => {
        s.settings.audioOffsetMs = -500;
        s.settings.inputOffsetMs = 500;
      },
    ],
    [
      "velocity-low",
      (s) => {
        s.settings.midiVelocityScale = 0.249;
      },
    ],
    [
      "velocity-high",
      (s) => {
        s.settings.midiVelocityScale = 2.001;
      },
    ],
    [
      "velocity-bounds",
      (s) => {
        s.settings.midiVelocityScale = 0.25;
        s.settings.inputOffsetMs = 0;
      },
    ],
    [
      "metronome-string",
      (s) => {
        s.settings.metronome = "true";
      },
    ],
    [
      "guide-missing",
      (s) => {
        delete s.settings.guide;
      },
    ],
    [
      "settings-extra",
      (s) => {
        s.settings.extra = 1;
        s.settings.audioOffsetMs = 5;
      },
    ],
    [
      "settings-null",
      (s) => {
        s.settings = null;
      },
    ],
    [
      "keybind-missing-pad",
      (s) => {
        delete s.settings.keybinds.kick;
      },
    ],
    [
      "keybind-empty-list-ok",
      (s) => {
        s.settings.keybinds.kick = [];
      },
    ],
    [
      "keybind-empty-string",
      (s) => {
        s.settings.keybinds.kick = [""];
      },
    ],
    [
      "keybind-too-long",
      (s) => {
        s.settings.keybinds.kick = ["x".repeat(33)];
      },
    ],
    [
      "keybind-nine",
      (s) => {
        s.settings.keybinds.kick = ["a", "b", "c", "d", "e", "f", "g", "h", "i"];
      },
    ],
    [
      "keybind-extra-pad",
      (s) => {
        s.settings.keybinds.extra = ["a"];
      },
    ],
    [
      "keybind-nonarray",
      (s) => {
        s.settings.keybinds.kick = "Space";
      },
    ],
    [
      "settings-midi-empty-ok",
      (s) => {
        s.settings.midiMapping = {};
      },
    ],
    [
      "settings-midi-leading-zero",
      (s) => {
        s.settings.midiMapping = { "036": "snare", "51": "ride" };
      },
    ],
    [
      "settings-midi-key-128",
      (s) => {
        s.settings.midiMapping = { "128": "kick" };
      },
    ],
    [
      "settings-midi-key-word",
      (s) => {
        s.settings.midiMapping = { abc: "kick" };
      },
    ],
    [
      "settings-midi-bad-pad",
      (s) => {
        s.settings.midiMapping = { "36": "cowbell" };
      },
    ],
    [
      "settings-midi-nonstring-key",
      (s) => {
        s.settings.midiMapping = { "1e2": "ride" };
      },
    ],
    [
      "calib-offset-bad",
      (s) => {
        s.calibration.audioOffsetMs = 999;
      },
    ],
    [
      "calib-extra",
      (s) => {
        s.calibration.extra = true;
      },
    ],
    [
      "calib-updatedAt-null-ok",
      (s) => {
        s.calibration.updatedAt = null;
      },
    ],
    [
      "calib-updatedAt-empty",
      (s) => {
        s.calibration.updatedAt = "";
      },
    ],
    [
      "calib-updatedAt-long",
      (s) => {
        s.calibration.updatedAt = "x".repeat(65);
      },
    ],
    [
      "calib-updatedAt-number",
      (s) => {
        s.calibration.updatedAt = 5;
      },
    ],
    [
      "calib-sample-ok",
      (s) => {
        s.calibration.samples = [{ deltaMs: -500, capturedAt: "x" }];
      },
    ],
    [
      "calib-sample-delta-high",
      (s) => {
        s.calibration.samples = [{ deltaMs: 501, capturedAt: "x" }];
      },
    ],
    [
      "calib-sample-empty-date",
      (s) => {
        s.calibration.samples = [{ deltaMs: 0, capturedAt: "" }];
      },
    ],
    [
      "calib-sample-long-date",
      (s) => {
        s.calibration.samples = [{ deltaMs: 0, capturedAt: "x".repeat(65) }];
      },
    ],
    [
      "calib-sample-extra",
      (s) => {
        s.calibration.samples = [{ deltaMs: 0, capturedAt: "x", extra: 1 }];
      },
    ],
    [
      "calib-101-samples",
      (s) => {
        s.calibration.samples = Array.from({ length: 101 }, () => ({
          deltaMs: 0,
          capturedAt: "x",
        }));
      },
    ],
    [
      "history-101",
      (s) => {
        s.history = Array.from({ length: 101 }, (_, i) => makeSession(i));
      },
    ],
    [
      "history-100-ok",
      (s) => {
        s.history = Array.from({ length: 100 }, (_, i) => makeSession(i));
      },
    ],
    [
      "history-invalid-entry",
      (s) => {
        s.history = [makeSession(1), { id: "bad" }];
      },
    ],
    [
      "history-nonarray",
      (s) => {
        s.history = {};
      },
    ],
    [
      "session-counts-missing",
      (s) => {
        delete s.history[0];
      },
    ],
    [
      "active-empty",
      (s) => {
        s.activeChartId = "";
      },
    ],
    [
      "active-null-ok",
      (s) => {
        s.activeChartId = null;
      },
    ],
    [
      "active-128-ok",
      (s) => {
        s.activeChartId = "a".repeat(128);
      },
    ],
    [
      "active-129",
      (s) => {
        s.activeChartId = "a".repeat(129);
      },
    ],
    [
      "custom-extra-array",
      (s) => {
        s.customCharts = [cloneStarterGroove("pocket-backbeat")];
        s.customCharts[0].zz = 1;
      },
    ],
    [
      "custom-valid",
      (s) => {
        s.customCharts = [cloneStarterGroove("pocket-backbeat")];
        s.activeChartId = "pocket-backbeat";
      },
    ],
    [
      "custom-bad-chart",
      (s) => {
        s.customCharts = [{ id: "bad" }];
      },
    ],
    [
      "custom-nonarray",
      (s) => {
        s.customCharts = null;
      },
    ],
  ];
  for (const [name, mutate] of variants) {
    const state = clone(base);
    mutate(state);
    addMigrate(`v1-${name}`, state);
  }
}

// Session field validation cases in a full state (valid or invalid state).
{
  const base = createDefaultState();
  const sessionMutations: Array<[string, (r: any) => void]> = [
    [
      "id-empty",
      (r) => {
        r.id = "";
      },
    ],
    [
      "id-129",
      (r) => {
        r.id = "x".repeat(129);
      },
    ],
    [
      "chartId-empty",
      (r) => {
        r.chartId = "";
      },
    ],
    [
      "chartTitle-161",
      (r) => {
        r.chartTitle = "x".repeat(161);
      },
    ],
    [
      "startedAt-empty",
      (r) => {
        r.startedAt = "";
      },
    ],
    [
      "endedAt-65",
      (r) => {
        r.endedAt = "x".repeat(65);
      },
    ],
    [
      "speed-low",
      (r) => {
        r.speed = 0.249;
      },
    ],
    [
      "speed-high",
      (r) => {
        r.speed = 2.01;
      },
    ],
    [
      "speed-bounds-ok",
      (r) => {
        r.speed = 0.25;
      },
    ],
    [
      "score-negative",
      (r) => {
        r.score = -1;
      },
    ],
    [
      "score-float",
      (r) => {
        r.score = 1.5;
      },
    ],
    [
      "score-large-ok",
      (r) => {
        r.score = 1e20;
      },
    ],
    [
      "accuracy-high",
      (r) => {
        r.accuracyPct = 100.1;
      },
    ],
    [
      "accuracy-negative",
      (r) => {
        r.accuracyPct = -0.1;
      },
    ],
    [
      "accuracy-bounds-ok",
      (r) => {
        r.accuracyPct = 100;
      },
    ],
    [
      "maxCombo-float",
      (r) => {
        r.maxCombo = 2.5;
      },
    ],
    [
      "maxCombo-negative",
      (r) => {
        r.maxCombo = -1;
      },
    ],
    [
      "counts-great-negative",
      (r) => {
        r.counts.great = -1;
      },
    ],
    [
      "counts-good-float",
      (r) => {
        r.counts.good = 0.5;
      },
    ],
    [
      "counts-miss-extra",
      (r) => {
        r.counts.extra = 1;
      },
    ],
    [
      "avg-delta-null-ok",
      (r) => {
        r.averageDeltaMs = null;
      },
    ],
    [
      "rushing-infinity-string",
      (r) => {
        r.rushingMs = "0";
      },
    ],
    [
      "dragging-large-ok",
      (r) => {
        r.draggingMs = 1e300;
      },
    ],
    [
      "stray-negative",
      (r) => {
        r.strayPresses = -1;
      },
    ],
    [
      "stray-float",
      (r) => {
        r.strayPresses = 1.2;
      },
    ],
    [
      "unknown-field",
      (r) => {
        r.extra = 1;
      },
    ],
    [
      "missing-endedAt",
      (r) => {
        delete r.endedAt;
      },
    ],
  ];
  for (const [name, mutate] of sessionMutations) {
    const state = clone(base);
    const record = makeSession(0);
    mutate(record);
    state.history = [record];
    addMigrate(`session-${name}`, state);
  }
}

// ---------------------------------------------------------------------------
// VeloKitStorage action scenarios
// ---------------------------------------------------------------------------
interface Scenario {
  name: string;
  initial: Record<string, string>;
  clock?: "normal" | "nan";
  ops: any[];
}

const scenarios: Scenario[] = [];
const op = (name: string, ...args: any[]) => ({ op: name, args });
const hidden = (name: string, ...args: any[]) => ({ op: name, args, hideResult: true });

function runScenario(scenario: Scenario) {
  const map = new Map<string, string>(Object.entries(scenario.initial));
  const backing: StorageLike = {
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => {
      map.set(key, value);
    },
    removeItem: (key) => {
      map.delete(key);
    },
  };
  let tick = START_MS;
  const clock =
    scenario.clock === "nan"
      ? () => Number.NaN
      : () => {
          tick += 1000;
          return tick;
        };
  const storage = new VeloKitStorage(backing, clock);
  const steps: any[] = [];
  for (const action of scenario.ops) {
    const method = action.op as string;
    const args = action.args ?? [];
    try {
      let result: unknown;
      switch (method) {
        case "load":
          result = storage.load();
          break;
        case "getSettings":
          result = storage.getSettings();
          break;
        case "getCalibration":
          result = storage.getCalibration();
          break;
        case "getCustomCharts":
          result = storage.getCustomCharts();
          break;
        case "getHistory":
          result = storage.getHistory();
          break;
        case "exportStateJson":
          result = storage.exportStateJson();
          break;
        case "updateSettings":
          result = storage.updateSettings(args[0]);
          break;
        case "saveCalibration":
          result = storage.saveCalibration(args[0]);
          break;
        case "saveCustomChart":
          result = storage.saveCustomChart(args[0]);
          break;
        case "deleteCustomChart":
          result = storage.deleteCustomChart(args[0]);
          break;
        case "setActiveChartId":
          result = storage.setActiveChartId(args[0]);
          break;
        case "addPracticeSession":
          result = storage.addPracticeSession(args[0]);
          break;
        case "importStateJson":
          result = storage.importStateJson(args[0]);
          break;
        case "resetAll":
          result = storage.resetAll();
          break;
        case "snapshot":
          result = Object.fromEntries(
            [...map.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
          );
          break;
        default:
          throw new Error(`Unknown op ${method}`);
      }
      const recorded = !action.hideResult;
      steps.push({
        op: method,
        args,
        ok: true,
        recorded,
        result: recorded
          ? result === undefined
            ? null
            : JSON.parse(JSON.stringify(result))
          : null,
      });
    } catch (error) {
      const err = error as Error;
      steps.push({
        op: method,
        args,
        ok: false,
        recorded: true,
        error: { name: err.name, message: err.message },
      });
    }
  }
  return {
    name: scenario.name,
    initial: scenario.initial,
    clock: scenario.clock ?? "normal",
    steps,
  };
}

function addScenario(
  name: string,
  initial: Record<string, string>,
  ops: any[],
  clock: "normal" | "nan" = "normal",
) {
  scenarios.push({ name, initial, ops, clock });
}

const groove = (id = "pocket-backbeat") => cloneStarterGroove(id);

// 1. Defaults and fresh reads.
addScenario("defaults", {}, [
  op("load"),
  op("load"),
  op("getSettings"),
  op("getCalibration"),
  op("getCustomCharts"),
  op("getHistory"),
  op("snapshot"),
]);

// 2. Calibration, settings persistence and offset syncing.
addScenario("calibration-and-settings", {}, [
  op("saveCalibration", {
    audioOffsetMs: 38,
    inputOffsetMs: -12,
    samples: [{ deltaMs: 38, capturedAt: "2026-01-01T00:00:00.000Z" }],
  }),
  op("snapshot"),
  op("load"),
  op("getSettings"),
  op("getCalibration"),
  op("updateSettings", { midiVelocityScale: 1.4, metronome: false }),
  op("snapshot"),
  op("getSettings"),
  op("updateSettings", { audioOffsetMs: 999 }),
  op("getSettings"),
  op("updateSettings", { audioOffsetMs: 20 }),
  op("getCalibration"),
  op("snapshot"),
  op("updateSettings", { inputOffsetMs: -30, guide: false }),
  op("getCalibration"),
  op("getSettings"),
]);

// 3. updateSettings keybind / MIDI mapping / validation quirks.
{
  const fullBinds = clone(DEFAULT_KEYBINDS);
  fullBinds.kick = ["KeyC", "KeyV"];
  addScenario("settings-patch-edges", {}, [
    op("updateSettings", { keybinds: { kick: ["KeyC", "KeyV"] } }),
    op("snapshot"),
    op("updateSettings", { keybinds: fullBinds }),
    op("updateSettings", { midiMapping: { 36: "kick", 38: "snare", 40: "hihat_open" } }),
    op("getSettings"),
    op("snapshot"),
    op("updateSettings", { keybinds: null, midiMapping: null }),
    op("getSettings"),
    op("updateSettings", { keybinds: false, midiMapping: 0 }),
    op("getSettings"),
    op("updateSettings", {
      midiMapping: { "36": "kick", "036": "snare", "1e2": "ride", x: "snare", "37": "bogus" },
    }),
    op("getSettings"),
    op("updateSettings", { midiMapping: { "128": "snare" } }),
    op("updateSettings", { midiMapping: { "036": "hihat_closed" } }),
    op("getSettings"),
    op("updateSettings", { midiMapping: "abc" }),
    op("getSettings"),
    op("updateSettings", { midiMapping: [] }),
    op("getSettings"),
    op("updateSettings", { keybinds: { kick: [] } }),
    op("getSettings"),
    op("updateSettings", { keybinds: ["Stuff"] }),
    op("getSettings"),
    op("updateSettings", { keybinds: { kick: ["x".repeat(32)] } }),
    op("updateSettings", { keybinds: { kick: ["x".repeat(33)] } }),
    op("updateSettings", { keybinds: { kick: [""] } }),
    op("updateSettings", { keybinds: { kick: [5] } }),
    op("updateSettings", { keybinds: { kick: ["a", "b", "c", "d", "e", "f", "g", "h"] } }),
    op("updateSettings", { keybinds: { kick: ["a", "b", "c", "d", "e", "f", "g", "h", "i"] } }),
    op("getSettings"),
    op("updateSettings", { keybinds: fullBinds }),
    op("updateSettings", { audioOffsetMs: null }),
    op("getSettings"),
    op("updateSettings", { midiVelocityScale: 0.25 }),
    op("updateSettings", { midiVelocityScale: 0.249 }),
    op("updateSettings", { midiVelocityScale: 2 }),
    op("updateSettings", { midiVelocityScale: 2.0001 }),
    op("updateSettings", { metronome: "yes" }),
    op("updateSettings", { guide: false }),
    op("updateSettings", { unknownSetting: 1 }),
    op("updateSettings", { unknownSetting: 1, metronome: false }),
    op("updateSettings", { audioOffsetMs: "12" }),
    op("getSettings"),
    op("getCalibration"),
    op("snapshot"),
    op("updateSettings", {}),
    op("getSettings"),
  ]);
}

// 4. Custom chart operations.
addScenario("custom-charts", {}, [
  op("saveCustomChart", { ...groove(), id: "my-pocket", title: "  My Pocket  " }),
  op("snapshot"),
  op("getCustomCharts"),
  op("load"),
  op("saveCustomChart", { ...groove(), id: "my-pocket", title: "My Pocket v2" }),
  op("getCustomCharts"),
  op("saveCustomChart", { id: "broken" }),
  op("saveCustomChart", { ...groove(), id: "extra-key", zzz: 1 }),
  op("saveCustomChart", { ...groove(), id: "Bad Id" }),
  op("getCustomCharts"),
  op("deleteCustomChart", "missing"),
  op("setActiveChartId", "ghost-note-funk"),
  op("load"),
  op("setActiveChartId", ""),
  op("setActiveChartId", null),
  op("saveCustomChart", { ...groove("ghost-note-funk"), id: "second" }),
  op("deleteCustomChart", "my-pocket"),
  op("load"),
  op("getCustomCharts"),
  op("deleteCustomChart", "second"),
  op("load"),
  op("getCustomCharts"),
  op("snapshot"),
]);

// 5. History operations and validation.
addScenario("history", {}, [
  op("addPracticeSession", makeSession(0)),
  op("addPracticeSession", makeSession(1)),
  op(
    "addPracticeSession",
    makeSession(2, { averageDeltaMs: null, rushingMs: null, draggingMs: null }),
  ),
  op("snapshot"),
  op("getHistory"),
  op("addPracticeSession", makeSession(3, { score: -1 })),
  op("addPracticeSession", makeSession(3, { score: 1.5 })),
  op("addPracticeSession", { ...makeSession(3), extra: 1 }),
  op("addPracticeSession", { ...makeSession(3), counts: { perfect: 1, great: 2, good: 3 } }),
  op(
    "addPracticeSession",
    makeSession(3, { counts: { perfect: 1, great: 0.5, good: 3, miss: 4 } }),
  ),
  op("addPracticeSession", makeSession(3, { accuracyPct: 100.1 })),
  op("addPracticeSession", makeSession(3, { speed: 0.1 })),
  op("addPracticeSession", makeSession(3, { strayPresses: -1 })),
  op("addPracticeSession", makeSession(3, { startedAt: "x".repeat(65) })),
  op("addPracticeSession", makeSession(3, { chartTitle: "x".repeat(161) })),
  op("addPracticeSession", makeSession(3, { id: "" })),
  op("addPracticeSession", { ...makeSession(3), extra: true }),
  op("getHistory"),
  op("snapshot"),
]);

// 6. History cap at 100 (bulk results hidden except final read).
{
  const ops: any[] = [];
  for (let i = 0; i < 105; i += 1) ops.push(hidden("addPracticeSession", makeSession(i)));
  ops.push(op("getHistory"), op("snapshot"));
  addScenario("history-cap", {}, ops);
}

// 7. Fallback scenarios for corrupt / invalid / future payloads.
{
  const fallbackEntries: Array<[string, Record<string, string>]> = [
    ["fallback-corrupt-json", { [STORAGE_KEY]: "{not json" }],
    ["fallback-empty-string", { [STORAGE_KEY]: "" }],
    ["fallback-json-null", { [STORAGE_KEY]: "null" }],
    ["fallback-json-array", { [STORAGE_KEY]: "[]" }],
    ["fallback-json-number", { [STORAGE_KEY]: "5" }],
    ["fallback-partial-v1", { [STORAGE_KEY]: JSON.stringify({ version: 1, settings: {} }) }],
    [
      "fallback-future",
      { [STORAGE_KEY]: JSON.stringify({ ...createDefaultState(), version: 77 }) },
    ],
    [
      "fallback-unknown-top",
      { [STORAGE_KEY]: JSON.stringify({ ...createDefaultState(), extra: 1 }) },
    ],
    [
      "fallback-bad-nested",
      {
        [STORAGE_KEY]: JSON.stringify({
          ...createDefaultState(),
          calibration: { audioOffsetMs: 999 },
        }),
      },
    ],
    [
      "fallback-valid-custom-onset",
      {
        [STORAGE_KEY]: JSON.stringify(
          (() => {
            const s = createDefaultState();
            s.settings.audioOffsetMs = 12;
            s.settings.keybinds.kick = ["KeyZ"];
            s.history = [makeSession(1)];
            s.activeChartId = "x";
            return s;
          })(),
        ),
      },
    ],
  ];
  for (const [name, initial] of fallbackEntries) {
    addScenario(name, initial, [op("load"), op("load"), op("getSettings"), op("snapshot")]);
  }
  // A mutating operation after a corrupt payload heals storage with defaults + patch.
  addScenario("fallback-then-update", { [STORAGE_KEY]: "{not json" }, [
    op("updateSettings", { metronome: false }),
    op("snapshot"),
    op("load"),
  ]);
}

// 8. Legacy v0 migration through load.
{
  const ghost = cloneStarterGroove("ghost-note-funk");
  const half = cloneStarterGroove("half-time-shuffle");
  addScenario(
    "legacy-state",
    {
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
        charts: [ghost],
        history: [makeSession(1)],
      }),
    },
    [op("load"), op("snapshot"), op("load"), op("getSettings"), op("getCalibration")],
  );

  addScenario(
    "legacy-split-keys",
    {
      [LEGACY_SETTINGS_KEY]: JSON.stringify({ audioMs: 15, inputMs: 5, guide: false }),
      [LEGACY_CHARTS_KEY]: JSON.stringify([half, { id: "invalid" }]),
    },
    [op("load"), op("snapshot"), op("getCustomCharts")],
  );

  addScenario(
    "legacy-state-plus-keys-override",
    {
      [LEGACY_STATE_KEY]: JSON.stringify({
        version: 0,
        settings: { audioMs: 1 },
        charts: [ghost],
        history: [makeSession(1)],
      }),
      [LEGACY_SETTINGS_KEY]: JSON.stringify({ audioMs: 99, inputMs: -99 }),
      [LEGACY_CHARTS_KEY]: JSON.stringify([half]),
    },
    [op("load"), op("snapshot")],
  );

  addScenario(
    "legacy-state-array-settings-only",
    {
      [LEGACY_STATE_KEY]: "[]",
      [LEGACY_SETTINGS_KEY]: JSON.stringify({ audioMs: 22, velocity: 0.3 }),
    },
    [op("load"), op("snapshot")],
  );

  addScenario(
    "legacy-invalid-state-json-with-settings",
    {
      [LEGACY_STATE_KEY]: "{broken",
      [LEGACY_SETTINGS_KEY]: JSON.stringify({ inputMs: -4, midiMap: { "36": "snare" } }),
      [LEGACY_CHARTS_KEY]: "not json",
    },
    [op("load"), op("snapshot")],
  );

  addScenario(
    "legacy-json-null",
    {
      [LEGACY_STATE_KEY]: "null",
    },
    [op("load"), op("snapshot")],
  );

  addScenario(
    "legacy-settings-only-flat",
    {
      [LEGACY_SETTINGS_KEY]: JSON.stringify({
        audioMs: 5000,
        inputMs: -5000,
        velocity: 9,
        keybinds: { kick: ["KeyQ"] },
        midiMap: { "36": "kick", "128": "snare" },
        guide: false,
      }),
    },
    [op("load"), op("snapshot")],
  );
}

// 9. Export / import / reset roundtrip.
let backupForImport = "";
{
  const mem = createMemoryStorage();
  let tick = START_MS;
  const s = new VeloKitStorage(mem, () => {
    tick += 1000;
    return tick;
  });
  s.updateSettings({ audioOffsetMs: 12, midiVelocityScale: 1.25 });
  s.saveCustomChart(cloneStarterGroove("pocket-backbeat"));
  s.saveCalibration({
    audioOffsetMs: 12,
    inputOffsetMs: -3,
    samples: [{ deltaMs: 12, capturedAt: "t" }],
  });
  s.addPracticeSession(makeSession(9));
  backupForImport = s.exportStateJson();
}

addScenario("export-import-reset", {}, [
  op("exportStateJson"),
  op("updateSettings", { audioOffsetMs: 12, midiVelocityScale: 1.25 }),
  op("saveCustomChart", groove()),
  op("saveCalibration", {
    audioOffsetMs: 12,
    inputOffsetMs: -3,
    samples: [{ deltaMs: 12, capturedAt: "t" }],
  }),
  op("addPracticeSession", makeSession(9)),
  op("exportStateJson"),
  op("snapshot"),
  op("importStateJson", "not json"),
  op("importStateJson", "null"),
  op("importStateJson", "[]"),
  op("snapshot"),
  op("load"),
  op("importStateJson", JSON.stringify({ ...createDefaultState(), version: 77 })),
  op("load"),
  op(
    "importStateJson",
    JSON.stringify({ version: 0, audioMs: 5000, inputMs: -9000, midiMap: { "36": "kick" } }),
  ),
  op("snapshot"),
  op("load"),
  op("resetAll"),
  op("snapshot"),
  op("exportStateJson"),
]);

addScenario("import-backup", {}, [
  op("importStateJson", backupForImport),
  op("getSettings"),
  op("getCalibration"),
  op("getCustomCharts"),
  op("getHistory"),
  op("snapshot"),
]);

// 10. Model auto-chart alignment on load.
{
  const modelChart = cloneStarterGroove("ghost-note-funk");
  modelChart.id = "model-chart";
  modelChart.title = "Model Chart";
  const marker = (id: string) => `velokit:auto-chart-model:${id}`;
  const stateJson = (charts: any[]) => {
    const s = createDefaultState();
    s.customCharts = charts;
    s.activeChartId = charts[0]?.id ?? null;
    return JSON.stringify(s);
  };

  addScenario(
    "align-model-chart",
    {
      [STORAGE_KEY]: stateJson([modelChart]),
      [marker("model-chart")]: "1",
    },
    [op("load"), op("snapshot"), op("getCustomCharts"), op("load")],
  );

  addScenario(
    "align-no-marker",
    {
      [STORAGE_KEY]: stateJson([modelChart]),
    },
    [op("load"), op("snapshot")],
  );

  addScenario(
    "align-marker-zero",
    {
      [STORAGE_KEY]: stateJson([modelChart]),
      [marker("model-chart")]: "0",
    },
    [op("load"), op("snapshot")],
  );

  const withOrigin = clone(modelChart);
  withOrigin.id = "model-origin";
  withOrigin.tempo.originSec = 0;
  addScenario(
    "align-existing-origin",
    {
      [STORAGE_KEY]: stateJson([withOrigin]),
      [marker("model-origin")]: "1",
    },
    [op("load"), op("snapshot")],
  );

  const fewNotes = clone(modelChart);
  fewNotes.id = "model-few";
  fewNotes.notes = fewNotes.notes.slice(0, 7);
  addScenario(
    "align-too-few-notes",
    {
      [STORAGE_KEY]: stateJson([fewNotes]),
      [marker("model-few")]: "1",
    },
    [op("load"), op("snapshot")],
  );

  const other = cloneStarterGroove("half-time-shuffle");
  other.id = "other-chart";
  addScenario(
    "align-mixed-charts",
    {
      [STORAGE_KEY]: stateJson([other, modelChart]),
      [marker("model-chart")]: "1",
    },
    [op("load"), op("snapshot"), op("getCustomCharts")],
  );
}

// 11. Custom chart cap at 100.
{
  const ops: any[] = [];
  for (let i = 0; i < 100; i += 1) {
    const chart = groove();
    chart.id = `chart-${i}`;
    chart.title = `Chart ${i}`;
    ops.push(hidden("saveCustomChart", chart));
  }
  ops.push(op("saveCustomChart", { ...groove(), id: "chart-overflow" }));
  ops.push(op("load"), op("getCustomCharts"), op("snapshot"));
  addScenario("custom-chart-cap", {}, ops);
}

// 12. Calibration edge cases and clock edge cases.
{
  const samples = Array.from({ length: 105 }, (_, i) => ({
    deltaMs: i - 50,
    capturedAt: `sample-${i}`,
  }));
  addScenario("calibration-edges", {}, [
    op("saveCalibration", { audioOffsetMs: 9999, inputOffsetMs: -9999, samples }),
    op("getCalibration"),
    op("saveCalibration", { audioOffsetMs: -3.5, inputOffsetMs: 7.25 }),
    op("getCalibration"),
    op("saveCalibration", {
      audioOffsetMs: 0,
      inputOffsetMs: 0,
      samples: [{ deltaMs: 501, capturedAt: "x" }],
    }),
    op("saveCalibration", {
      audioOffsetMs: 0,
      inputOffsetMs: 0,
      samples: [{ deltaMs: 0, capturedAt: "" }],
    }),
    op("saveCalibration", {
      audioOffsetMs: 0,
      inputOffsetMs: 0,
      samples: [{ deltaMs: 0, capturedAt: "x".repeat(65) }],
    }),
    op("getCalibration"),
    op("snapshot"),
  ]);

  addScenario(
    "calibration-nan-clock",
    {},
    [
      op("saveCalibration", { audioOffsetMs: 10, inputOffsetMs: 20 }),
      op("snapshot"),
      op("getCalibration"),
    ],
    "nan",
  );
}

const results = scenarios.map(runScenario);
writeFileSync(
  path.join(outDir, "storage.json"),
  JSON.stringify({ migrateCases, scenarios: results, backupForImport }),
);
console.log(`Wrote ${migrateCases.length} migrate cases and ${results.length} scenarios`);
