# @velokit/desktop

Windows desktop shell for VeloKit. Electron starts the traced Next.js standalone server on a free
`127.0.0.1` port, opens it in a native window and exposes one bridge to the page:
`window.velokitDesktop.importYouTube(url)`.

## What it does

- `main.cjs`: picks a free localhost port, spawns the bundled Next.js `server.js` with Electron's
  own Node runtime (`ELECTRON_RUN_AS_NODE=1`, `VELOKIT_ENABLE_SAB=1`), waits for readiness, opens the
  window on `/start` (`VELOKIT_START_URL` overrides), grants only MIDI and clipboard-read permissions
  to the local origin and stops the server on quit. YouTube imports run the bundled `yt-dlp.exe` in a
  temp directory and return an ArrayBuffer plus metadata. `VELOKIT_USER_DATA` selects a separate
  profile folder for side-by-side tests.
- `preload.cjs`: `contextBridge` surface — `isDesktop`, `platform`, `versions`, `importYouTube`.
  Node and Electron APIs are not exposed to the page.
- `lib/youtube.cjs`: pure helpers for link validation, yt-dlp arguments, output discovery, MIME
  mapping, metadata clamping and error messages. Covered by `node --test`.
- `scripts/fetch-ytdlp.mjs`: downloads `yt-dlp.exe` from the official GitHub releases into `bin/`.
- `scripts/prepare-runtime.mjs`: stages `.next/standalone`, `.next/static`, `public/` (worklets,
  WASM) into `runtime/` for electron-builder's `extraResources`.

## Limits

- Windows x64 only is packaged in this pass.
- Imports are capped at 15 minutes duration and 120 MB; playlists, live streams and sign-in or
  bot-check pages return plain error messages instead of importing.
- The build is unsigned, so SmartScreen shows "More info → Run anyway" on first launch.
- Guide hits start off for recorded audio (including YouTube imports); a four-beat count-in plays
  before a fresh start. Both can be toggled under Sound in Play.
- yt-dlp is downloaded at build time and is not committed (`apps/desktop/bin/` is gitignored).

## Commands

Run from the repository root:

```bash
pnpm install
pnpm --filter @velokit/desktop fetch:ytdlp  # once (or to refresh yt-dlp)
pnpm --filter @velokit/desktop test
pnpm --filter @velokit/desktop dist         # web build (SAB) + runtime staging + Setup + Portable exe
```

`dist` runs `build-web.mjs` first, which builds the web client with `VELOKIT_ENABLE_SAB=1` so the
desktop origin is cross-origin isolated (SharedArrayBuffer telemetry). `prepare-runtime.mjs` renames
the standalone `node_modules` folder to `vendor` inside `runtime/`; electron-builder's
`extraResources` copy skips folders named `node_modules`, and `main.cjs` passes `NODE_PATH` pointing
at `resources/runtime/vendor` to the server child process.

Development without packaging (needs `apps/web` running on port 3000):

```powershell
$env:VELOKIT_DEV_URL = "http://127.0.0.1:3000"
pnpm --filter @velokit/desktop start
```
