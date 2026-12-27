/**
 * Downloads the yt-dlp helper used by the desktop app to fetch YouTube audio.
 * Run before packaging (electron-builder copies bin/yt-dlp.exe as an extra resource).
 *
 * yt-dlp is released under the Unlicense: https://github.com/yt-dlp/yt-dlp
 */
import { chmodSync, existsSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const desktopDir = path.resolve(scriptDir, "..");
const isWindows = process.platform === "win32";
const asset =
  process.env.VELOKIT_YTDLP_ASSET ||
  (isWindows ? "yt-dlp.exe" : process.platform === "darwin" ? "yt-dlp_macos" : "yt-dlp_linux");
const targetName = isWindows ? "yt-dlp.exe" : "yt-dlp";
const target = path.join(desktopDir, "bin", targetName);
const url = `https://github.com/yt-dlp/yt-dlp/releases/latest/download/${asset}`;

mkdirSync(path.dirname(target), { recursive: true });

if (existsSync(target) && existsSync(path.join(desktopDir, "bin", ".ytdlp-stamp"))) {
  console.log(`yt-dlp already present at ${target} (delete bin/.ytdlp-stamp to refresh).`);
  process.exit(0);
}

console.log(`Fetching ${asset} from GitHub releases...`);
const response = await fetch(url, { redirect: "follow" });
if (!response.ok) {
  console.error(`Download failed: HTTP ${response.status} for ${url}`);
  process.exit(1);
}
const bytes = new Uint8Array(await response.arrayBuffer());
if (bytes.byteLength < 1_000_000) {
  console.error(`Downloaded file is unexpectedly small (${bytes.byteLength} bytes).`);
  process.exit(1);
}
writeFileSync(target, bytes);
if (!isWindows) chmodSync(target, 0o755);
writeFileSync(path.join(desktopDir, "bin", ".ytdlp-stamp"), new Date().toISOString());

const version = spawnSync(target, ["--version"], { encoding: "utf8" });
console.log(
  `Saved ${target} (${(statSync(target).size / (1024 * 1024)).toFixed(1)} MB) ${
    version.status === 0 ? "yt-dlp " + version.stdout.trim() : "(version check skipped)"
  }`,
);
