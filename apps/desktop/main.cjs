"use strict";

const { app, BrowserWindow, dialog, ipcMain, session, shell } = require("electron");
const { spawn } = require("node:child_process");
const { existsSync, mkdtempSync } = require("node:fs");
const { rm, readFile, readdir, stat } = require("node:fs/promises");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const {
  MAX_FILE_BYTES,
  YouTubeLinkError,
  buildYtDlpArgs,
  describeYtDlpFailure,
  findAudioFile,
  metadataFromInfo,
  mimeForExtension,
  normalizeYouTubeUrl,
} = require("./lib/youtube.cjs");

const APP_NAME = "VeloKit";
const SERVER_START_TIMEOUT_MS = 45_000;
const YTDLP_TIMEOUT_MS = 4 * 60 * 1000;
const STDERR_LIMIT = 64 * 1024;

// Tests and side-by-side runs can point the single-instance lock and caches at
// a scratch profile so they never collide with an installed VeloKit window.
if (process.env.VELOKIT_USER_DATA) {
  app.setPath("userData", process.env.VELOKIT_USER_DATA);
}

let mainWindow = null;
let serverChild = null;
let serverPort = null;
let serverLog = [];
let serverStopping = false;

function binaryName() {
  return process.platform === "win32" ? "yt-dlp.exe" : "yt-dlp";
}

function runtimeDir() {
  return app.isPackaged ? path.join(process.resourcesPath, "runtime") : path.join(__dirname, "runtime");
}

function ytDlpPath() {
  return app.isPackaged
    ? path.join(process.resourcesPath, "bin", binaryName())
    : path.join(__dirname, "bin", binaryName());
}

function findServerScript(rootDir) {
  const candidates = [
    path.join(rootDir, "apps", "web", "server.js"),
    path.join(rootDir, "server.js"),
  ];
  return candidates.find((candidate) => existsSync(candidate)) || null;
}

function bufferToArrayBuffer(buffer) {
  return buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength);
}

function isLocalOrigin(rawUrl) {
  if (!serverPort) return false;
  try {
    const parsed = new URL(rawUrl);
    return (
      (parsed.protocol === "http:" || parsed.protocol === "https:") &&
      (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost") &&
      parsed.port === String(serverPort)
    );
  } catch {
    return false;
  }
}

function probePort(port) {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.unref();
    probe.on("error", reject);
    probe.listen(port, "127.0.0.1", () => {
      const address = probe.address();
      const boundPort = typeof address === "object" && address ? address.port : 0;
      probe.close(() =>
        boundPort ? resolve(boundPort) : reject(new Error("Could not reserve a local port")),
      );
    });
  });
}

// Browsers key localStorage and IndexedDB by origin, port included. Starting on
// a fresh random port every launch would hide saved charts and the audio cache
// from the next launch, so try a stable range first and fall back to any free
// port only when every preferred port is taken.
const PREFERRED_SERVER_PORT = 47321;
const STABLE_PORT_ATTEMPTS = 24;

async function getStableServerPort() {
  for (let offset = 0; offset < STABLE_PORT_ATTEMPTS; offset += 1) {
    try {
      return await probePort(PREFERRED_SERVER_PORT + offset);
    } catch {
      // Port in use; try the next one in the stable range.
    }
  }
  return probePort(0);
}

function rememberServerLog(chunk) {
  const text = String(chunk || "");
  serverLog.push(text);
  const joined = serverLog.join("");
  if (joined.length > 8000) serverLog = [joined.slice(-8000)];
  if (process.env.VELOKIT_LOG_SERVER === "1") process.stderr.write(text);
}

async function waitForServer(url, child) {
  const deadline = Date.now() + SERVER_START_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`The local VeloKit server exited with code ${child.exitCode}.`);
    }
    try {
      const response = await fetch(url, { redirect: "manual" });
      if (response.status < 500) return;
    } catch {
      // Server not accepting connections yet.
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error("The local VeloKit server did not become ready in time.");
}

async function startLocalServer() {
  const runtime = runtimeDir();
  const serverScript = findServerScript(runtime);
  if (!serverScript) {
    throw new Error(
      `The bundled app runtime was not found under ${runtime}. Run "pnpm --filter @velokit/desktop prepare-runtime" after building the web app.`,
    );
  }
  if (!existsSync(path.join(runtime, "vendor", "next"))) {
    throw new Error(
      `The bundled app runtime under ${runtime} is incomplete (missing vendor/next). Reinstall VeloKit from https://github.com/Parrot-tries/velokit/releases/latest or run "pnpm --filter @velokit/desktop dist" to rebuild it.`,
    );
  }

  serverPort = await getStableServerPort();
  const url = `http://127.0.0.1:${serverPort}`;
  serverChild = spawn(process.execPath, [serverScript], {
    cwd: path.dirname(serverScript),
    env: {
      ...process.env,
      ELECTRON_RUN_AS_NODE: "1",
      NODE_ENV: "production",
      PORT: String(serverPort),
      HOSTNAME: "127.0.0.1",
      // prepare-runtime.mjs stages traced dependencies as runtime/vendor because
      // extraResources copies skip node_modules folders.
      NODE_PATH: path.join(runtime, "vendor"),
      VELOKIT_ENABLE_SAB: "1",
      NEXT_TELEMETRY_DISABLED: "1",
    },
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  serverChild.stdout.on("data", rememberServerLog);
  serverChild.stderr.on("data", rememberServerLog);
  serverChild.on("exit", (code, signal) => {
    if (!serverStopping && code !== 0 && code !== null) {
      rememberServerLog(`\n[server exited code=${code} signal=${signal}]\n`);
    }
  });

  try {
    await waitForServer(url, serverChild);
  } catch (error) {
    throw new Error(`${error.message}\n${serverLog.join("").slice(-1600)}`);
  }
  return url;
}

function stopLocalServer() {
  if (!serverChild) return;
  serverStopping = true;
  const child = serverChild;
  serverChild = null;
  try {
    child.kill();
  } catch {
    // Already gone.
  }
}

async function importYouTube(rawUrl) {
  const { videoId, canonicalUrl } = normalizeYouTubeUrl(rawUrl);
  const binary = ytDlpPath();
  if (!existsSync(binary)) {
    throw new Error(
      "The bundled yt-dlp helper is missing from this build. Reinstall the app or run the fetch:ytdlp script before packaging.",
    );
  }

  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "velokit-yt-"));
  try {
    const outputTemplate = path.join(tmpDir, "audio.%(ext)s");
    const args = buildYtDlpArgs(canonicalUrl, outputTemplate);

    await new Promise((resolve, reject) => {
      const child = spawn(binary, args, { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
      let stderr = "";
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try {
          child.kill();
        } catch {
          // Ignore.
        }
        reject(new Error("Fetching audio from YouTube timed out after 4 minutes. Try a shorter video."));
      }, YTDLP_TIMEOUT_MS);

      child.stderr.on("data", (chunk) => {
        stderr += String(chunk);
        if (stderr.length > STDERR_LIMIT) stderr = stderr.slice(-STDERR_LIMIT);
      });
      child.stdout.resume();

      child.on("error", (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(new Error(`Could not start yt-dlp: ${error.message}`));
      });
      child.on("close", (code) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (code !== 0) {
          reject(new Error(describeYtDlpFailure(stderr, code)));
          return;
        }
        resolve();
      });
    });

    const entries = await readdir(tmpDir);
    const audio = findAudioFile(entries);
    if (!audio) {
      throw new Error("No audio track was downloaded. The video may be a live stream, a playlist or region-locked.");
    }
    const audioPath = path.join(tmpDir, audio.name);
    const audioStat = await stat(audioPath);
    if (audioStat.size > MAX_FILE_BYTES) {
      throw new Error("That audio file is larger than the 120 MB import limit.");
    }
    if (audioStat.size < 1024) {
      throw new Error("The downloaded audio file was empty. Try another video.");
    }

    let info = {};
    const infoName = entries.find((name) => name.endsWith(".info.json"));
    if (infoName) {
      try {
        info = JSON.parse(await readFile(path.join(tmpDir, infoName), "utf8"));
      } catch {
        info = {};
      }
    }

    const meta = metadataFromInfo(info, "YouTube import");
    const audioBuffer = await readFile(audioPath);
    return {
      videoId,
      sourceUrl: canonicalUrl,
      title: meta.title,
      artist: meta.artist,
      durationSec: meta.durationSec,
      ext: audio.ext,
      mime: mimeForExtension(audio.ext),
      sizeBytes: audioStat.size,
      data: bufferToArrayBuffer(audioBuffer),
    };
  } finally {
    await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}

function registerIpc() {
  ipcMain.handle("velokit:import-youtube", async (event, rawUrl) => {
    if (!mainWindow || event.sender !== mainWindow.webContents) {
      return { ok: false, error: "Unexpected sender for the import request." };
    }
    try {
      const data = await importYouTube(rawUrl);
      return { ok: true, data };
    } catch (error) {
      const message =
        error instanceof YouTubeLinkError || error instanceof Error
          ? error.message
          : "YouTube import failed for an unknown reason.";
      return { ok: false, error: message };
    }
  });
}

function configurePermissions() {
  // clipboard-read powers the Studio's "Paste & chart" button; only the local app origin is allowed.
  const allowed = new Set(["midi", "midiSysex", "clipboard-read"]);
  session.defaultSession.setPermissionCheckHandler((_webContents, permission, requestingOrigin) => {
    return allowed.has(permission) && isLocalOrigin(requestingOrigin);
  });
  session.defaultSession.setPermissionRequestHandler((_webContents, permission, callback, details) => {
    callback(allowed.has(permission) && isLocalOrigin(details.requestingUrl));
  });
}

function createWindow(origin) {
  mainWindow = new BrowserWindow({
    width: 1440,
    height: 940,
    minWidth: 960,
    minHeight: 660,
    backgroundColor: "#06090f",
    title: APP_NAME,
    autoHideMenuBar: true,
    show: false,
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      spellcheck: false,
      // Playback timers and the highway's requestAnimationFrame loop keep full speed even when
      // another window covers VeloKit; audio never waits on an occluded renderer.
      backgroundThrottling: false,
      additionalArguments: [`--velokit-app-version=${app.getVersion()}`],
    },
  });
  mainWindow.once("ready-to-show", () => mainWindow && mainWindow.show());

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url) && !isLocalOrigin(url)) {
      void shell.openExternal(url);
    }
    return { action: "deny" };
  });

  mainWindow.webContents.on("will-navigate", (event, targetUrl) => {
    if (isLocalOrigin(targetUrl)) return;
    event.preventDefault();
    if (/^https?:\/\//i.test(targetUrl)) void shell.openExternal(targetUrl);
  });

  mainWindow.on("closed", () => {
    mainWindow = null;
  });

  // The desktop app opens on the plain-language Start here page instead of the website landing.
  const startUrl = `${origin.replace(/\/+$/, "")}/start`;
  void mainWindow.loadURL(process.env.VELOKIT_START_URL || startUrl);
}

async function boot() {
  registerIpc();
  configurePermissions();

  let origin = process.env.VELOKIT_DEV_URL || "";
  if (!origin) {
    origin = await startLocalServer();
  } else {
    try {
      serverPort = Number(new URL(origin).port) || null;
    } catch {
      serverPort = null;
    }
  }
  createWindow(origin);
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on("second-instance", () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });

  app.whenReady().then(() =>
    boot().catch((error) => {
      dialog.showErrorBox(
        "VeloKit could not start",
        error instanceof Error ? error.message : String(error),
      );
      app.quit();
    }),
  );

  app.on("before-quit", () => {
    stopLocalServer();
  });

  app.on("window-all-closed", () => {
    app.quit();
  });

  process.on("exit", () => {
    stopLocalServer();
  });
}

// Kept for tools that load this file outside Electron (for example tests).
module.exports = { APP_NAME, SERVER_START_TIMEOUT_MS };
