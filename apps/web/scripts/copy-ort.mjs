/**
 * Stages the ONNX Runtime Web WASM bundle under public/ort so the auto-chart
 * worker can load it with a plain dynamic import at runtime. Files are only
 * copied when missing or stale, keeping predev/prebuild fast.
 */
import { copyFileSync, existsSync, mkdirSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const scriptDir = dirname(fileURLToPath(import.meta.url));
const appRoot = resolve(scriptDir, "..");
const require = createRequire(resolve(appRoot, "package.json"));
// package.json is not exported by onnxruntime-web, so resolve its entry point
// and step up to the package's dist directory.
const distDir = dirname(require.resolve("onnxruntime-web"));
const outDir = resolve(appRoot, "public", "ort");

const files = [
  "ort.wasm.bundle.min.mjs",
  "ort-wasm-simd-threaded.mjs",
  "ort-wasm-simd-threaded.wasm",
];

mkdirSync(outDir, { recursive: true });
for (const file of files) {
  const source = resolve(distDir, file);
  const target = resolve(outDir, file);
  if (!existsSync(source)) {
    console.error(`[velokit] copy-ort: missing ${source}`);
    process.exit(1);
  }
  if (existsSync(target) && statSync(target).size === statSync(source).size) continue;
  copyFileSync(source, target);
  console.log(`[velokit] copied ${file} -> public/ort`);
}
