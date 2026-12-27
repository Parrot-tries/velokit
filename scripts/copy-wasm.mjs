import { cp, rm, stat } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const source = resolve(root, "crates/velokit-dsp/pkg");
const destination = resolve(root, "apps/web/public/wasm");

try {
  await stat(source);
} catch {
  console.error(
    "[velokit] crates/velokit-dsp/pkg is missing. Run: wasm-pack build crates/velokit-dsp --target web --out-dir pkg --release",
  );
  process.exit(1);
}

await rm(destination, { recursive: true, force: true });
await cp(source, destination, { recursive: true });
console.log(`[velokit] copied WASM package -> ${destination}`);
