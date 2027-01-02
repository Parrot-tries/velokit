// Compares the live worker's TypeScript paths against the same worker running with the
// freshly built Rust/WASM package routed through its `/wasm/velokit_dsp.js` import.
// Run: node tools/parity/build.mjs check-worker-wasm.ts dist/check-worker-wasm.mjs
//      (after `node tools/parity/build-auto-chart-oracle.mjs --wasm-shim`)
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { mkdirSync, writeFileSync } from "node:fs";

// The bundled entry lives in tools/parity/dist next to the copied WASM package.
const here = path.dirname(fileURLToPath(import.meta.url));
const fixtures = path.resolve(here, "..", "fixtures");

(globalThis as any).self = { postMessage: () => {}, onmessage: null };
const plain: any = await import("./dist/auto_chart_oracle.mjs");
const rustWasm: any = await import("./dist/auto_chart_oracle_wasm.mjs");
const wasm: any = await import("./dist/velokit_dsp.mjs");
wasm.initSync({ module: readFileSync(path.join(here, "velokit_dsp_bg.wasm")) });
const wasmModule = {
  default: async () => {},
  detect_onsets_json: wasm.detect_onsets_json,
  detect_onsets_params_json: wasm.detect_onsets_params_json,
  pick_drum_model_hits_json: wasm.pick_drum_model_hits_json,
  finalize_model_hits_json: wasm.finalize_model_hits_json,
};

function plantPattern(callIndex: number, frames: number, mode: "mixed" | "regular") {
  const entries: Array<{ keyIndex: number; frame: number; prob: number; vel: number }> = [];
  const push = (keyIndex: number, frame: number, prob: number, vel: number) => {
    const clamped = Math.max(0, Math.min(frames - 1, Math.round(frame)));
    entries.push({ keyIndex, frame: clamped, prob, vel });
  };
  if (mode === "regular") {
    const beats = Math.min(48, Math.floor((frames - 30) / 25));
    for (let beat = 0; beat < beats; beat += 1) {
      const frame = 20 + beat * 25;
      if (beat % 8 === 0) push(22, frame, 0.76, 0.7);
      if (beat % 2 === 0) push(9, frame, 0.72 + 0.01 * (beat % 4), 0.7);
      else push(11, frame, 0.7 + 0.01 * (beat % 3), 0.65);
      if (beat % 4 === 2) push(15, frame + 12, 0.56, 0.5);
    }
    return entries;
  }
  const jitter = callIndex % 3;
  push(9, frames * 0.1 + jitter, 0.84 - 0.01 * jitter, 0.75);
  push(8, frames * 0.1 + 1 + jitter, 0.8, 0.6);
  push(11, frames * 0.33, 0.77, 0.65);
  push(13, frames * 0.33 + 2, 0.71, 0.55);
  push(15, frames * 0.33 + 1, 0.69, 0.7);
  push(15, frames * 0.62, 0.64, 0.6);
  push(19, frames * 0.33 + 2, 0.66, 0.7);
  push(14, frames * 0.5, 0.58, 0.5);
  push(24, frames * 0.8, 0.9, 0.8);
  push(22, 0, 0.72, 0.6);
  push(22, frames - 1, 0.73, 0.65);
  push(25, frames - 2, 0.68, 0.55);
  return entries;
}

function buildFakeModel(mode: "mixed" | "regular") {
  let callIndex = 0;
  class Tensor {
    data: any;
    dims: readonly number[];
    constructor(_type: string, data: any, dims: readonly number[]) {
      this.data = data;
      this.dims = dims;
    }
    dispose() {}
  }
  return {
    ort: { Tensor },
    session: {
      async run(feeds: any) {
        const frames = Number(feeds.frames.data[0]);
        const index = callIndex;
        callIndex += 1;
        const router = index % 3 === 1 ? 0.85 : 0.2;
        const probs = new Float32Array(frames * 61);
        const vels = new Float32Array(frames * 61);
        for (const entry of plantPattern(index, frames, mode)) {
          if (entry.frame < 0 || entry.frame >= frames) continue;
          probs[entry.frame * 61 + entry.keyIndex] = entry.prob;
          vels[entry.frame * 61 + entry.keyIndex] = entry.vel;
        }
        const zeros = new Float32Array(frames * 61);
        const kit =
          router >= 0.5
            ? new Tensor("float32", zeros, [1, frames, 61])
            : new Tensor("float32", probs, [1, frames, 61]);
        const kitVel =
          router >= 0.5
            ? new Tensor("float32", zeros, [1, frames, 61])
            : new Tensor("float32", vels, [1, frames, 61]);
        const drum =
          router >= 0.5
            ? new Tensor("float32", probs, [1, frames, 61])
            : new Tensor("float32", zeros, [1, frames, 61]);
        const vel =
          router >= 0.5
            ? new Tensor("float32", vels, [1, frames, 61])
            : new Tensor("float32", zeros, [1, frames, 61]);
        return {
          router: new Tensor("float32", new Float32Array([router]), []),
          kit,
          kit_vel: kitVel,
          drum,
          vel,
        };
      },
    },
  };
}

function makeRequest(
  sampleRate: number,
  durationSec: number,
  bpm: number,
  steps: number,
  sensitivity: number,
  minGapSec: number,
) {
  return {
    type: "analyze" as const,
    requestId: "check",
    samples: new Float32Array(Math.floor(sampleRate * durationSec)),
    sampleRate,
    bpm,
    stepsPerBeat: steps,
    sensitivity,
    minGapSec,
  };
}

let failures = 0;
async function checkModel(
  name: string,
  mode: "mixed" | "regular",
  sampleRate: number,
  durationSec: number,
  bpm: number,
  steps: number,
  sensitivity: number,
  minGapSec: number,
) {
  const progressPlain: Array<{ progress: number; stage: string }> = [];
  const progressWasm: Array<{ progress: number; stage: string }> = [];
  const request = makeRequest(sampleRate, durationSec, bpm, steps, sensitivity, minGapSec);
  const expected = await plain.runModelAnalysis(
    request,
    buildFakeModel(mode),
    (progress: number, stage: string) => progressPlain.push({ progress, stage }),
  );
  const actual = await rustWasm.runModelAnalysis(
    request,
    buildFakeModel(mode),
    (progress: number, stage: string) => progressWasm.push({ progress, stage }),
  );
  const same = JSON.stringify(actual) === JSON.stringify(expected);
  const progressSame = JSON.stringify(progressPlain) === JSON.stringify(progressWasm);
  if (!same || !progressSame) {
    failures += 1;
    console.log(`MODEL MISMATCH ${name} result=${same} progress=${progressSame}`);
    console.log(" expected:", JSON.stringify(expected).slice(0, 400));
    console.log(" actual  :", JSON.stringify(actual).slice(0, 400));
  } else {
    console.log(
      `model ${name}: identical (onsets=${expected.onsets.length}, bpm=${expected.estimatedBpm}, origin=${expected.gridOriginSec})`,
    );
  }
}

await checkModel("regular-10s-estimate", "regular", 16000, 10, 0, 4, 1, 0.06);
await checkModel("regular-10s-fixed", "regular", 16000, 10, 105, 4, 1, 0.06);
await checkModel("regular-10s-unsnapped", "regular", 16000, 10, 0, 0, 1, 0.06);
await checkModel("mixed-3s", "mixed", 16000, 3, 130, 4, 1, 0.06);
await checkModel("mixed-3s-high-sens", "mixed", 44100, 3, 0, 0, 4, 0.01);
await checkModel("mixed-30s-two-windows", "mixed", 16000, 30, 0, 4, 1, 0.06);
await checkModel("mixed-61s-three-windows", "mixed", 16000, 61, 0, 4, 2.5, 0.2);
await checkModel("mixed-short", "mixed", 16000, 0.2, 130, 4, 1, 0.06);

// Fallback path: the worker's WASM adapter fed by the Rust detector must match the
// TypeScript fallback for every sanitized request in the generated fixture.
const fallbackFixture = JSON.parse(
  readFileSync(path.join(fixtures, "auto_chart_fallback.json"), "utf8"),
);
let fallbackChecked = 0;
for (const testCase of fallbackFixture.cases) {
  const q = testCase.request;
  const values = [q.bpm, q.stepsPerBeat, q.sensitivity, q.minGapSec];
  if (typeof q.sampleRate !== "number" || typeof q.samples === "string") {
    // numerical tags are encoded as { $num: ... }; skip non-finite requests here
    if (values.some((value: any) => typeof value !== "number")) continue;
  }
  if (values.some((value: any) => typeof value !== "number")) continue;
  if (q.sampleRate < 8000 || q.sensitivity <= 0 || q.minGapSec < 0) continue;
  const request = {
    type: "analyze" as const,
    requestId: "fallback",
    samples: new Float32Array(testCase.samples),
    sampleRate: q.sampleRate,
    bpm: q.bpm,
    stepsPerBeat: q.stepsPerBeat,
    sensitivity: q.sensitivity,
    minGapSec: q.minGapSec,
  };
  const expected = plain.withGridOrigin(plain.runFallbackAnalysis(request, () => {}));
  const wasmRaw = rustWasm.runWasmAnalysis(request, wasmModule);
  const actual = wasmRaw ? plain.withGridOrigin(wasmRaw) : null;
  const ok =
    actual &&
    JSON.stringify(actual.onsets) === JSON.stringify(expected.onsets) &&
    actual.estimatedBpm === expected.estimatedBpm &&
    actual.gridOriginSec === expected.gridOriginSec &&
    actual.analyzedSec === expected.analyzedSec &&
    actual.frameSize === expected.frameSize &&
    actual.hopSize === expected.hopSize &&
    actual.sampleRate === expected.sampleRate;
  fallbackChecked += 1;
  if (!ok) {
    failures += 1;
    console.log(`FALLBACK MISMATCH ${testCase.name}`);
    console.log(" expected:", JSON.stringify(expected).slice(0, 300));
    console.log(" actual  :", JSON.stringify(actual).slice(0, 300));
  }
}
console.log(`fallback WASM path: ${fallbackChecked} sanitized cases checked, failures=${failures}`);
if (failures > 0) process.exit(1);
