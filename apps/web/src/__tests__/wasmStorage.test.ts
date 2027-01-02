import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { cloneStarterGroove } from "@velokit/chart-schema";
import { describe, expect, it } from "vitest";
import {
  createMemoryStorage,
  VeloKitStorage,
  type PracticeSessionRecord,
  type StorageLike,
} from "@/engine/Storage";
import { WasmStorageAdapter, type VelokitWasmModule } from "@/wasm/velokitCore";

const publicDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../public/wasm");
const modulePath = path.join(publicDir, "velokit_dsp.js");
const wasmPath = path.join(publicDir, "velokit_dsp_bg.wasm");
const hasWasm = existsSync(modulePath) && existsSync(wasmPath);

let cached: Promise<VelokitWasmModule> | null = null;
function loadWasm(): Promise<VelokitWasmModule> {
  cached ??= (async () => {
    const loaded = (await import(
      /* @vite-ignore */ pathToFileURL(modulePath).href
    )) as VelokitWasmModule & {
      initSync: (input: { module: Buffer }) => unknown;
    };
    loaded.initSync({ module: readFileSync(wasmPath) });
    return loaded;
  })();
  return cached;
}

function trackedBacking(): { backing: StorageLike; entries: () => Array<[string, string]> } {
  const map = new Map<string, string>();
  return {
    backing: {
      getItem: (key) => (map.has(key) ? map.get(key)! : null),
      setItem: (key, value) => {
        map.set(key, value);
      },
      removeItem: (key) => {
        map.delete(key);
      },
    },
    entries: () => [...map.entries()].sort(([a], [b]) => a.localeCompare(b)),
  };
}

function makeClock(): () => number {
  let tick = 1_767_225_600_000;
  return () => {
    tick += 1000;
    return tick;
  };
}

const sessionRecord: PracticeSessionRecord = {
  id: "session-1",
  chartId: "starter-pocket-backbeat",
  chartTitle: "Pocket Backbeat",
  startedAt: "2026-01-01T00:00:00.000Z",
  endedAt: "2026-01-01T00:02:00.000Z",
  speed: 1,
  score: 91234,
  accuracyPct: 97.5,
  maxCombo: 42,
  averageDeltaMs: 4.2,
  rushingMs: 10,
  draggingMs: 20,
  strayPresses: 0,
  counts: { perfect: 40, great: 2, good: 0, miss: 1 },
};

const maybe = hasWasm ? describe : describe.skip;

maybe("WasmStorageAdapter", () => {
  it("matches the TypeScript storage state machine across the public API", async () => {
    const wasm = await loadWasm();
    const tsBacking = trackedBacking();
    const wasmBacking = trackedBacking();
    const ts = new VeloKitStorage(tsBacking.backing, makeClock());
    const wasmStore = new WasmStorageAdapter(wasm, wasmBacking.backing, makeClock());
    const both = <T>(run: (storage: typeof ts | WasmStorageAdapter) => T): T => {
      const expected = run(ts);
      const actual = run(wasmStore);
      expect(actual).toEqual(expected);
      expect(wasmBacking.entries()).toEqual(tsBacking.entries());
      return expected as T;
    };

    both((storage) => storage.load());
    both((storage) => storage.getSettings());
    both((storage) => storage.getCalibration());
    both((storage) => storage.getHistory());
    both((storage) => storage.getCustomCharts());

    both((storage) =>
      storage.updateSettings({ guide: true, metronome: true, midiVelocityScale: 0.8 }),
    );
    both((storage) =>
      storage.saveCalibration({
        audioOffsetMs: 38,
        inputOffsetMs: -12,
        samples: [{ deltaMs: 38, capturedAt: "2026-01-01T00:00:00.000Z" }],
      }),
    );
    both((storage) => storage.saveCustomChart(cloneStarterGroove()));
    both((storage) => storage.addPracticeSession(sessionRecord));
    both((storage) => storage.setActiveChartId("starter-pocket-backbeat"));
    both((storage) => storage.getCustomCharts());
    both((storage) => storage.getHistory());
    both((storage) => storage.exportStateJson());

    const exported = ts.exportStateJson();
    both((storage) => storage.importStateJson(exported));
    both((storage) => storage.load());

    // Errors keep their original name/message envelope.
    const tsError = (() => {
      try {
        ts.updateSettings({ audioOffsetMs: 999 });
        return null;
      } catch (error) {
        return error as Error;
      }
    })();
    const wasmError = (() => {
      try {
        wasmStore.updateSettings({ audioOffsetMs: 999 });
        return null;
      } catch (error) {
        return error as Error;
      }
    })();
    expect(tsError).not.toBeNull();
    expect(wasmError).toBeInstanceOf(Error);
    expect(wasmError!.name).toBe(tsError!.name);
    if (tsError!.name === "ZodError") {
      expect(wasmError!.message).toContain("too_big");
    } else {
      expect(wasmError!.message).toBe(tsError!.message);
    }

    both((storage) => storage.resetAll());
    both((storage) => storage.deleteCustomChart("starter-pocket-backbeat"));
    both((storage) => storage.setActiveChartId(null));
    both((storage) => storage.exportStateJson());
  });

  it("migrates v0 state through the WASM storage callbacks", async () => {
    const wasm = await loadWasm();
    const tsBacking = createMemoryStorage();
    const wasmMap = new Map<string, string>([
      [
        "velokit:v0:state",
        JSON.stringify({
          settings: { guide: false, metronome: true, midiVelocityScale: 1.2 },
          charts: [cloneStarterGroove()],
        }),
      ],
    ]);
    tsBacking.setItem(
      "velokit:v0:state",
      JSON.stringify({
        settings: { guide: false, metronome: true, midiVelocityScale: 1.2 },
        charts: [cloneStarterGroove()],
      }),
    );
    const ts = new VeloKitStorage(tsBacking, makeClock());
    const wasmStore = new WasmStorageAdapter(
      wasm,
      {
        getItem: (key) => (wasmMap.has(key) ? wasmMap.get(key)! : null),
        setItem: (key, value) => {
          wasmMap.set(key, value);
        },
        removeItem: (key) => {
          wasmMap.delete(key);
        },
      },
      makeClock(),
    );
    expect(wasmStore.load()).toEqual(ts.load());
    expect(wasmStore.exportStateJson()).toBe(ts.exportStateJson());
  });
});
