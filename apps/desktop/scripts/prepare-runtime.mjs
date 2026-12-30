/**
 * Stages the built Next.js standalone server into apps/desktop/runtime so
 * electron-builder can ship it as an extra resource. Works for both the
 * monorepo standalone layout (.next/standalone/apps/web/server.js) and the
 * single-app layout (.next/standalone/server.js).
 */
import { cpSync, existsSync, readdirSync, renameSync, rmSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const desktopDir = path.resolve(scriptDir, "..");
const repoRoot = path.resolve(desktopDir, "..", "..");
const webDir = path.join(repoRoot, "apps", "web");
const standaloneDir = path.join(webDir, ".next", "standalone");
const runtimeDir = path.join(desktopDir, "runtime");

function fail(message) {
  console.error(`prepare-runtime: ${message}`);
  process.exit(1);
}

if (!existsSync(standaloneDir)) {
  fail(
    `Missing ${standaloneDir}. Run "pnpm --filter web build" first (next.config.ts must keep output: "standalone").`,
  );
}

const serverCandidates = [
  { serverRel: path.join("apps", "web", "server.js"), dirRel: path.join("apps", "web") },
  { serverRel: "server.js", dirRel: "" },
];
const layout = serverCandidates.find((candidate) =>
  existsSync(path.join(standaloneDir, candidate.serverRel)),
);
if (!layout) {
  const found = readdirSync(standaloneDir).join(", ");
  fail(`server.js not found inside .next/standalone (found: ${found}).`);
}

rmSync(runtimeDir, { recursive: true, force: true });
cpSync(standaloneDir, runtimeDir, { recursive: true, verbatimSymlinks: true });

// electron-builder's extraResources copy skips any folder named node_modules.
// Stage the traced dependencies as "vendor" and point the server child process
// at it through NODE_PATH (see main.cjs) so bare imports still resolve.
const standaloneModules = path.join(runtimeDir, "node_modules");
const vendorDir = path.join(runtimeDir, "vendor");
rmSync(vendorDir, { recursive: true, force: true });
if (existsSync(standaloneModules)) renameSync(standaloneModules, vendorDir);

function resolveInside(root, relative) {
  const resolved = path.resolve(root, relative || ".");
  if (resolved !== root && !resolved.startsWith(root + path.sep)) {
    throw new Error(`Path escapes runtime directory: ${relative}`);
  }
  return resolved;
}

const serverDir = resolveInside(runtimeDir, layout.dirRel);
const staticSource = path.join(webDir, ".next", "static");
// Next's standalone server resolves .next/static and public/ relative to server.js.
const staticTarget = path.join(serverDir, ".next", "static");
const publicSource = path.join(webDir, "public");
const publicTarget = path.join(serverDir, "public");

if (!existsSync(staticSource)) fail(`Missing ${staticSource}. Build the web app first.`);
rmSync(staticTarget, { recursive: true, force: true });
cpSync(staticSource, staticTarget, { recursive: true });
if (existsSync(publicSource)) {
  rmSync(publicTarget, { recursive: true, force: true });
  cpSync(publicSource, publicTarget, { recursive: true });
}

const hasWasm = existsSync(path.join(publicTarget, "wasm", "velokit_dsp.js"));
const hasWorklet = existsSync(path.join(publicTarget, "worklets", "clock-engine.worklet.js"));
const hasDrums = existsSync(path.join(publicTarget, "drums", "acoustic", "kick_hard_1.mp3"));
const hasModel = existsSync(path.join(publicTarget, "models", "dettato-drums.onnx"));
const hasOrt = existsSync(path.join(publicTarget, "ort", "ort.wasm.bundle.min.mjs"));

function directorySize(dir) {
  let total = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) total += directorySize(full);
    else if (entry.isFile()) total += statSync(full).size;
  }
  return total;
}

console.log(
  `prepare-runtime: staged ${layout.serverRel} -> apps/desktop/runtime (${(
    directorySize(runtimeDir) /
    (1024 * 1024)
  ).toFixed(1)} MB); vendor=${existsSync(vendorDir) ? "yes" : "NO"}; worklet=${
    hasWorklet ? "yes" : "NO"
  }; drums=${hasDrums ? "yes (recorded acoustic kit)" : "NO (synth fallback)"}; model=${
    hasModel && hasOrt ? "yes (Dettato drum ONNX + ORT)" : `NO (model=${hasModel}, ort=${hasOrt}; flux fallback)`
  }; wasm=${hasWasm ? "yes (flux fallback available)" : "no (TS fallback)"}`,
);
