import { mkdir } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const appRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const entry = resolve(appRoot, "src/audio/worklets/clock-engine.worklet.ts");
const outfile = resolve(appRoot, "public/worklets/clock-engine.worklet.js");

await mkdir(dirname(outfile), { recursive: true });
await build({
  entryPoints: [entry],
  outfile,
  bundle: true,
  format: "iife",
  platform: "browser",
  target: "es2022",
  minify: false,
  sourcemap: false,
  legalComments: "none",
  logLevel: "warning",
});

console.log(`[velokit] built audio worklet -> ${outfile}`);
