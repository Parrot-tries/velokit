/**
 * Builds the web client for the desktop runtime with VELOKIT_ENABLE_SAB=1 so
 * the baked Next.js headers enable COOP/COEP on the localhost origin. That
 * gives the desktop window cross-origin isolation, which is required for the
 * seqlock SharedArrayBuffer telemetry path in the worklet clock.
 */
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(scriptDir, "..", "..", "..");
const isWindows = process.platform === "win32";
const pnpm = isWindows ? "pnpm.cmd" : "pnpm";

const result = spawnSync(pnpm, ["--filter", "web", "build"], {
  cwd: repoRoot,
  stdio: "inherit",
  shell: isWindows,
  env: { ...process.env, VELOKIT_ENABLE_SAB: "1" },
});

if (result.error) {
  console.error(`build-web: could not start pnpm: ${result.error.message}`);
  process.exit(1);
}
process.exit(result.status ?? 1);
