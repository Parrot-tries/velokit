// Builds crates/velokit-dsp as a browser ES module package and copies it into the web app.
// Uses wasm-pack when it is installed; otherwise falls back to cargo + the wasm-bindgen CLI.
import { spawnSync } from "node:child_process";
import { existsSync, rmSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function run(command, args) {
  const result = spawnSync(command, args, {
    cwd: root,
    stdio: "inherit",
  });
  if (result.status !== 0) {
    console.error(`[velokit] ${command} ${args.join(" ")} failed with exit code ${result.status}`);
    process.exit(result.status ?? 1);
  }
}

function has(command, args) {
  const result = spawnSync(command, args, {
    cwd: root,
    stdio: "ignore",
  });
  return result.status === 0;
}

if (has("wasm-pack", ["--version"])) {
  run("wasm-pack", [
    "build",
    "crates/velokit-dsp",
    "--target",
    "web",
    "--out-dir",
    "pkg",
    "--release",
  ]);
} else {
  if (!has("wasm-bindgen", ["--version"])) {
    console.error(
      "[velokit] Neither wasm-pack nor wasm-bindgen-cli is installed. Install wasm-pack, or install wasm-bindgen-cli matching the wasm-bindgen crate version (cargo install wasm-bindgen-cli).",
    );
    process.exit(1);
  }
  run("cargo", ["build", "-p", "velokit-dsp", "--target", "wasm32-unknown-unknown", "--release"]);
  const pkg = resolve(root, "crates", "velokit-dsp", "pkg");
  if (existsSync(pkg)) rmSync(pkg, { recursive: true, force: true });
  run("wasm-bindgen", [
    "--target",
    "web",
    "--out-dir",
    "crates/velokit-dsp/pkg",
    "target/wasm32-unknown-unknown/release/velokit_dsp.wasm",
  ]);
}

run("node", ["scripts/copy-wasm.mjs"]);
