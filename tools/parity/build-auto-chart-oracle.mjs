// Bundles the live auto-chart worker with its internal helpers exported so parity fixtures
// exercise the worker's own fallback detector, WASM adapter, window planner and model glue.
//
//   node tools/parity/build-auto-chart-oracle.mjs              -> dist/auto_chart_oracle.mjs
//   node tools/parity/build-auto-chart-oracle.mjs --wasm-shim  -> dist/auto_chart_oracle_wasm.mjs
//     (routes the worker's `/wasm/velokit_dsp.js` import to the freshly built Rust package)
import { build } from "esbuild";
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..", "..");
const workerPath = path.join(root, "apps", "web", "src", "workers", "autoChart.worker.ts");
const wasmShim = process.argv.includes("--wasm-shim");
const outfile = path.join(
  here,
  "dist",
  wasmShim ? "auto_chart_oracle_wasm.mjs" : "auto_chart_oracle.mjs",
);
const shimPath = path.join(here, "dist", "wasm_shim.mjs");

function resolveTs(base) {
  const candidates = [
    base,
    `${base}.ts`,
    `${base}.tsx`,
    path.join(base, "index.ts"),
    path.join(base, "index.tsx"),
  ];
  return candidates.find((candidate) => existsSync(candidate)) ?? base;
}

if (wasmShim) {
  mkdirSync(path.join(here, "dist"), { recursive: true });
  const pkg = path.join(root, "crates", "velokit-dsp", "pkg");
  copyFileSync(path.join(pkg, "velokit_dsp.js"), path.join(here, "dist", "velokit_dsp.mjs"));
  copyFileSync(
    path.join(pkg, "velokit_dsp_bg.wasm"),
    path.join(here, "dist", "velokit_dsp_bg.wasm"),
  );
  writeFileSync(
    shimPath,
    `import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import {
  initSync,
  detect_onsets_json,
  detect_onsets_params_json,
  pick_drum_model_hits_json,
  finalize_model_hits_json,
} from "./velokit_dsp.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
initSync({ module: readFileSync(path.join(here, "velokit_dsp_bg.wasm")) });
export default async function init() {}
export {
  detect_onsets_json,
  detect_onsets_params_json,
  pick_drum_model_hits_json,
  finalize_model_hits_json,
};
`,
  );
}

const aliasPlugin = {
  name: "velokit-alias",
  setup(build) {
    build.onResolve({ filter: /^@\// }, (args) => ({
      path: resolveTs(path.join(root, "apps", "web", "src", args.path.slice(2))),
    }));
    build.onResolve({ filter: /^@velokit\/chart-schema$/ }, () => ({
      path: path.join(root, "packages", "chart-schema", "src", "index.ts"),
    }));
    build.onResolve({ filter: /^\/wasm\// }, (args) =>
      wasmShim ? { path: shimPath } : { path: args.path, external: true },
    );
    build.onResolve({ filter: /^\/ort\// }, (args) => ({
      path: args.path,
      external: true,
    }));
  },
};

const source = readFileSync(workerPath, "utf8");
const exportTail = `
export {
  runFallbackAnalysis,
  runWasmAnalysis,
  runModelAnalysis,
  buildModelWindows,
  suppressAcrossWindows,
  withGridOrigin,
  handleAnalyze,
};
`;

mkdirSync(path.dirname(outfile), { recursive: true });
await build({
  stdin: {
    contents: `${source}\n${exportTail}`,
    resolveDir: path.dirname(workerPath),
    sourcefile: "autoChart.worker.ts",
    loader: "ts",
  },
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  outfile,
  plugins: [aliasPlugin],
  logLevel: "warning",
});
