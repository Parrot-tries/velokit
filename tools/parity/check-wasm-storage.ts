// Replays the generated storage scenarios through WasmVeloKitStorage and compares every
// result/error against the TypeScript oracle fixture.
// Run: node tools/parity/build.mjs check-wasm-storage.ts dist/check-wasm-storage.mjs
//      node tools/parity/dist/check-wasm-storage.mjs
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const fixtures = path.resolve(here, "..", "fixtures");
const wasm: any = await import("./dist/velokit_dsp.mjs");
wasm.initSync({ module: readFileSync(path.join(here, "velokit_dsp_bg.wasm")) });

function canonical(value: any): any {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object") {
    const out: Record<string, any> = {};
    for (const key of Object.keys(value).sort()) out[key] = canonical(value[key]);
    return out;
  }
  return value;
}
const compact = (value: any) => JSON.stringify(canonical(value));

const fixture = JSON.parse(readFileSync(path.join(fixtures, "storage.json"), "utf8"));
let failures = 0;
let operations = 0;

for (const scenario of fixture.scenarios) {
  const backing = new Map<string, string>(Object.entries(scenario.initial ?? {}));
  let tick = 1_767_225_600_000;
  const clock =
    scenario.clock === "nan"
      ? () => NaN
      : () => {
          tick += 1000;
          return tick;
        };
  const storage = new wasm.WasmVeloKitStorage(
    (key: string) => (backing.has(key) ? backing.get(key)! : null),
    (key: string, value: string) => {
      backing.set(key, value);
    },
    (key: string) => {
      backing.delete(key);
    },
    clock,
  );

  for (let index = 0; index < scenario.steps.length; index += 1) {
    const step = scenario.steps[index];
    const args = step.args ?? [];
    const op = step.op;
    operations += 1;
    let envelope: any;
    try {
      switch (op) {
        case "load":
          envelope = JSON.parse(storage.load());
          break;
        case "getSettings":
          envelope = JSON.parse(storage.get_settings());
          break;
        case "getCalibration":
          envelope = JSON.parse(storage.get_calibration());
          break;
        case "getCustomCharts":
          envelope = JSON.parse(storage.get_custom_charts());
          break;
        case "getHistory":
          envelope = JSON.parse(storage.get_history());
          break;
        case "exportStateJson":
          envelope = JSON.parse(storage.export_state_json());
          break;
        case "updateSettings":
          envelope = JSON.parse(storage.update_settings(JSON.stringify(args[0] ?? null)));
          break;
        case "saveCalibration": {
          const input = args[0] ?? {};
          const samples = Array.isArray(input.samples) ? JSON.stringify(input.samples) : undefined;
          envelope = JSON.parse(
            storage.save_calibration(
              input.audioOffsetMs ?? NaN,
              input.inputOffsetMs ?? NaN,
              samples,
            ),
          );
          break;
        }
        case "saveCustomChart":
          envelope = JSON.parse(storage.save_custom_chart(JSON.stringify(args[0] ?? null)));
          break;
        case "deleteCustomChart":
          envelope = JSON.parse(storage.delete_custom_chart(args[0] ?? ""));
          break;
        case "setActiveChartId":
          envelope = JSON.parse(storage.set_active_chart_id(args[0] ?? null));
          break;
        case "addPracticeSession":
          envelope = JSON.parse(storage.add_practice_session(JSON.stringify(args[0] ?? null)));
          break;
        case "importStateJson":
          envelope = JSON.parse(storage.import_state_json(args[0] ?? ""));
          break;
        case "resetAll":
          envelope = JSON.parse(storage.reset_all());
          break;
        case "snapshot":
          envelope = { ok: true, data: Object.fromEntries(backing) };
          break;
        default:
          throw new Error(`unknown op ${op}`);
      }
    } catch (error) {
      failures += 1;
      console.log(`EXCEPTION ${scenario.name} step ${index} (${op}):`, error);
      continue;
    }

    const context = `${scenario.name} step ${index} (${op})`;
    if (step.ok) {
      if (!envelope.ok) {
        failures += 1;
        console.log(
          `FAIL ${context}: expected success, got`,
          JSON.stringify(envelope.error).slice(0, 260),
        );
        continue;
      }
      if (step.recorded === false) continue;
      if (op === "exportStateJson") {
        if (envelope.data !== step.result) {
          failures += 1;
          console.log(`FAIL ${context}: export string mismatch`);
          console.log(" expected:", JSON.stringify(step.result).slice(0, 200));
          console.log(" actual  :", JSON.stringify(envelope.data).slice(0, 200));
        }
      } else if (compact(envelope.data) !== compact(step.result)) {
        failures += 1;
        console.log(`FAIL ${context}: result mismatch`);
        console.log(" expected:", compact(step.result).slice(0, 260));
        console.log(" actual  :", compact(envelope.data).slice(0, 260));
      }
    } else {
      if (envelope.ok) {
        failures += 1;
        console.log(`FAIL ${context}: expected error, got`, compact(envelope.data).slice(0, 200));
        continue;
      }
      const expectedName = step.error?.name ?? "Error";
      if (envelope.error.name !== expectedName) {
        failures += 1;
        console.log(
          `FAIL ${context}: error name expected ${expectedName} got ${envelope.error.name}`,
        );
      }
      if (expectedName !== "ZodError" && envelope.error.message !== (step.error?.message ?? "")) {
        failures += 1;
        console.log(`FAIL ${context}: error message mismatch`);
        console.log(" expected:", step.error?.message);
        console.log(" actual  :", envelope.error.message);
      }
      if (
        expectedName === "ZodError" &&
        !(Array.isArray(envelope.error.issues) && envelope.error.issues.length > 0)
      ) {
        failures += 1;
        console.log(`FAIL ${context}: ZodError is missing issues`);
      }
    }
  }
}

console.log(
  `WASM storage scenarios: ${fixture.scenarios.length} scenarios, ${operations} operations, failures=${failures}`,
);
if (failures > 0) process.exit(1);
