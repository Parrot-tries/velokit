# VeloKit

An open-source drum-learning rhythm game and practice studio that runs entirely in the browser.

VeloKit pairs a canvas highway (Strum view by default, plus the classic ten-lane view) with a
playable ten-piece SVG drum kit, a bundled recorded acoustic drum kit, a sample-accurate AudioWorklet
clock, Web MIDI Learn, a guided latency calibration wizard and a waveform chart editor.
It runs in a browser tab and ships as a Windows desktop app. No accounts, no uploads: bring local
audio files, Standard MIDI files or `.velokit.json` charts, start immediately with four bundled CC0
grooves, or paste a YouTube link in the desktop app to fetch its audio on your machine, cache it and
run the auto-chart worker. A timestamped Song map breaks every chart into parts with per-drum step
grids so you can see exactly what plays when.

- **Releases:** <https://github.com/Parrot-tries/velokit/releases> (latest: v1.6.4)
- **Windows installer:** <https://github.com/Parrot-tries/velokit/releases/latest/download/VeloKit-Setup.exe>
- **Portable exe:** <https://github.com/Parrot-tries/velokit/releases/latest/download/VeloKit-Portable.exe>
- **Changelog:** [CHANGELOG.md](CHANGELOG.md)

## Install VeloKit for Windows

The desktop app is a 64-bit Windows 10/11 build that wraps the built web client in an Electron
window, serves it from `127.0.0.1` on a stable port range starting at `47321` (so
cross-origin isolation, the WASM DSP and saved browser data keep working across launches without
browser flags) and bundles `yt-dlp.exe` for YouTube audio import.

### Installer (recommended)

1. Download `VeloKit-Setup.exe` from the [latest release](https://github.com/Parrot-tries/velokit/releases/latest/download/VeloKit-Setup.exe).
2. Run it. The build is not code-signed yet, so Windows SmartScreen may show "Windows protected
   your PC": choose **More info**, then **Run anyway**.
3. Keep the default per-user folder or pick another one. Setup adds a **VeloKit** Start Menu entry
   and a desktop shortcut. No administrator rights are required.
4. Launch VeloKit. The app starts its local server and opens the **Start here** page: choose
   **Start easy — Pocket Backbeat** for a guided first run (Easy mode = 0.65× speed, metronome on,
   four count-in clicks before the groove starts), or head to **Studio** to bring in a song. Web
   MIDI permission is requested on demand.
5. Go to **Studio**, paste a public `youtube.com/watch?v=…` or `youtu.be/…` link and press
   **Paste & chart** (or press **Import & chart** after typing the link). VeloKit downloads the best
   audio track with yt-dlp (videos up to 15 minutes and 120 MB), decodes it locally, caches it in
   IndexedDB for Play and runs the auto-chart worker (the Dettato drum-kit model over the full song),
   placing the detected hits on the timeline and saving the chart. Review the hits, fix pad labels,
   then press **Open in Play**. Pasting the same link again reopens the saved chart and cached audio
   without downloading anything.
6. In Play, a fresh start plays a four-beat count-in before the first note and audio. Strum view
   (the default) puts every hit on one wide, timestamped lane and a **Coach** bar above it always
   says what to press next. Press **Space** (or tap the lane) to start; press it again as each named
   block reaches the amber line and every drum in that block plays. The Song map below the kit lists
   each part with timestamps and a drum-by-drum grid, and loops any part on one click. Easy mode
   slows to 0.65× and enables the metronome; guide hits start **off** for recorded songs, so VeloKit
   never adds drums to a track that has none (starter grooves still use guide hits). Loop, offset,
   sound toggles, file import, calibration and telemetry sit under **More controls**; guide hits
   live under **Sound** and the **Count-in** chip turns the lead-in off.
7. Internet access is needed only for the YouTube import itself. Playback uses the pre-decoded
   AudioBuffer, so no network latency is in the hit path.

Setup is a per-user NSIS installer; uninstalling removes the app but keeps your charts and settings
in the browser profile unless you clear the app data.

### Portable exe

`VeloKit-Portable.exe` is the same app as a single executable: no install step, no shortcuts, same
local server, runtime, yt-dlp helper and audio cache.

### Build the Windows app from source

Requirements: Node.js >= 22, pnpm 12.30.1 (`pnpm.cmd` on PowerShell), and Rust (with `wasm-pack`, or
`wasm-bindgen-cli`) only if you want the Rust/WASM paths.

```bash
pnpm install
pnpm wasm:build                                # optional: Rust core + DSP -> WASM
pnpm --filter @velokit/desktop fetch:ytdlp     # downloads yt-dlp.exe into apps/desktop/bin
pnpm --filter @velokit/desktop dist            # builds web with SAB, stages runtime, builds Setup + Portable
```

`dist` rebuilds the web client with `VELOKIT_ENABLE_SAB=1` so the baked Next.js headers enable
COOP/COEP on the localhost origin and the desktop window is cross-origin isolated. It then stages the
Next.js standalone server (dependencies are placed in `runtime/vendor` and resolved with `NODE_PATH`,
because electron-builder's `extraResources` copy skips folders named `node_modules`) and builds both
Windows artifacts. Artifacts land in `apps/desktop/release/`: `VeloKit-Setup.exe` and
`VeloKit-Portable.exe`. The workspace uses `nodeLinker: hoisted` in `pnpm-workspace.yaml` so the
traced server contains real files instead of pnpm junctions and can be copied into the installer.

## Why VeloKit

- **Beginner-first, guided by default.** The app opens on `/start`: three plain-language steps,
  four one-click **Pick a groove** cards (each opens in Easy mode), a ten-pad key map and a glossary
  of every label. On Play, a big **Coach** bar always names the next move — "Press Space or Enter to
  start", "Next: Kick + Closed Hi-Hat", "STRUM NOW" — and Space both starts playback and strums the
  nearest block. Secondary controls (A-B loop, offset, sound toggles, calibration, telemetry) stay
  folded under **More controls**, the HUD shows Combo / Accuracy / Score with timing bias under
  **More stats**, and Pad focus sits under **More song options**. Easy mode slows to 0.65× with the
  metronome on; a four-beat count-in plays before a fresh start, and guide hits stay off for recorded
  songs so no guide drums are layered over a drumless track.
- **Strum view and Song map.** Every hit sits on one wide lane with `m:ss` timestamps and bar
  numbers; simultaneous drums merge into one named block (`KICK + CLOSED HI-HAT`). One key (Space)
  starts playback, then plays the nearest block as its drums fire together; dense 16th-note runs
  collapse into slim colour-coded bars so they never stack. Below the kit, the Song map lists each
  part with start/end timestamps, hit counts, a per-drum 16th-note grid and a button to loop that
  part. The ten-lane **Highway view** is one click away.
- **Real recorded drums, bundled offline.** The kit is a recorded acoustic set by Re: TUNES
  (CC BY 4.0): soft/hard velocity layers, round-robin alternates and 21 stereo samples (624 KB,
  192 kbps MP3) shipped inside the app under `apps/web/public/drums/acoustic/`. The synthesized
  `DrumSynth` voices remain only as a fallback while the samples decode.
- **One room for play and study.** The falling-note highway, spatial drum kit, A-B loop, speed control
  (`0.50×`–`1.25×`), chart offset, count-in, metronome and hit guide are all on one screen.
- **Honest timing.** Judging runs on the AudioContext timeline through a dedicated clock worklet.
  Offsets are explicit and measured, never faked: `effectivePressSec = pressCtxTime − (inputOffsetMs + audioOffsetMs) / 1000`, graded at ±35 ms Perfect, ±75 ms Great, ±120 ms Good, beyond that Miss.
- **Silky UI under load.** The canvas highway paints in its own `requestAnimationFrame` loop and reads
  song time through a ref; the SVG kit animates through the Web Animations API. React only re-renders on
  discrete events (a judged hit, a transport change, a settings change).
- **Local-first.** Settings, calibrations, custom charts and practice history persist in versioned
  `localStorage` validated by Zod, and imported audio is cached in IndexedDB (up to 160 MB per chart)
  so Studio and Play can preload it on the same machine. Nothing leaves your machine.
- **Learned drum transcription, locally.** The auto-chart worker runs the Dettato drum-kit model
  (`apps/web/public/models/dettato-drums.onnx`, Apache-2.0, 61 GM drum keys at 50 fps) through ONNX
  Runtime Web inside the Web Worker, in 28-second windows over the whole song. Hits map onto kick,
  snare, closed/open hi-hat, three toms, crash left/right and ride. Grid snapping is **off** by
  default so hits keep the recording's real timing. Raw onsets are never double-quantized.
- **A real Rust core.** `crates/velokit-core` is the single source of truth for the Chart v1
  contract, JavaScript-compatible numeric formatting, timing math, hit judging, song parts, the coach,
  starter grooves, storage validation/migrations, Standard MIDI File import, count-in scheduling, MIDI
  bridge mapping, auto-chart post-processing and the Dettato model glue. Each module is pinned to the
  live TypeScript oracle by fixtures generated in `tools/parity/`. `crates/velokit-dsp` is the thin
  native/WASM boundary: it re-exports the core and exposes JSON-envelope exports for chart validation
  and parsing, MIDI import, the spectral-flux fallback detector, drum-model hit picking/finalization
  and a stateful storage adapter. The auto-chart worker and `/play` MIDI import prefer the WASM path
  and keep the TypeScript mirrors as offline fallbacks.
- **Windows desktop app.** `apps/desktop` is an Electron shell that starts the traced Next.js server
  on a free localhost port, grants only MIDI permissions to that local origin and exposes a single
  `importYouTube(url)` bridge. The main process validates the link, runs the bundled `yt-dlp.exe` in
  a temp folder, checks the download size and duration, and hands the page an ArrayBuffer plus
  metadata. The full song is transcribed; review the hits on the timeline, and note the import only
  works for videos the network will serve without sign-in.

## Quick start

Requirements: Node.js ≥ 22, pnpm ≥ 10 (the repo pins `pnpm@12.30.1`), and optionally Rust ≥ 1.75 with
`wasm-pack` (or `wasm-bindgen-cli`) if you want the WASM paths.

```bash
pnpm install
pnpm dev              # http://localhost:3000
```

On Windows PowerShell where `pnpm.ps1` is blocked by execution policy, call `pnpm.cmd` instead
(`pnpm.cmd install`, `pnpm.cmd dev`).

Production build and checks:

```bash
pnpm build                          # builds worklet bundle + Next.js app (and chart-schema declarations)
pnpm -r typecheck                   # strict TypeScript across the workspace
pnpm -r test                        # Vitest (schema, hit detector, storage, auto-chart post) + desktop node:test
pnpm --filter @velokit/desktop test # desktop helper tests only (yt-dlp args, link validation, errors)
cargo test --workspace              # Rust core parity tests + DSP tests
cargo clippy --workspace --all-targets -- -D warnings
cargo fmt --all -- --check
pnpm --filter web exec playwright install chromium   # once, for e2e
pnpm build && pnpm --filter web exec playwright test # Playwright smoke, playback, beginner, studio worker
```

Auto-chart assets are committed under `apps/web/public/models/` (Dettato drum model + Apache-2.0
licence and notice) and `apps/web/public/ort/` (ONNX Runtime Web WASM, staged by
`apps/web/scripts/copy-ort.mjs` on `predev`/`prebuild`). The ONNX model runs first; the optional WASM
build supplies the Rust paths (detector fallback, model hit picking/finalization, MIDI import and the
storage adapter):

```bash
pnpm wasm:build                     # wasm-pack (or cargo + wasm-bindgen) build + copy into apps/web/public/wasm
```

`scripts/build-wasm.mjs` uses `wasm-pack` when it is on PATH and otherwise falls back to
`cargo build -p velokit-dsp --target wasm32-unknown-unknown --release` plus `wasm-bindgen` (see
[Troubleshooting](docs/troubleshooting.md#auto-chart-says-it-is-using-the-typescript-fallback)).
The Playwright studio spec accepts `Dettato drum model`, `Rust WASM detector` or
`pure-TypeScript fallback detector`, so the e2e suite passes even if the model files are missing.

Cross-origin isolation for SharedArrayBuffer telemetry is opt-in:

```bash
VELOKIT_ENABLE_SAB=1 pnpm build && VELOKIT_ENABLE_SAB=1 pnpm start
```

With the flag, Next.js sends `Cross-Origin-Opener-Policy: same-origin` and
`Cross-Origin-Embedder-Policy: require-corp`; the engine publishes worklet telemetry through a seqlock
`SharedArrayBuffer`. Without it (the default), the engine automatically uses the `MessagePort`
telemetry fallback.

## Routes

| Route | Purpose |
| --- | --- |
| `/` | Landing page: flat print-sheet hero and highway figure, Windows download + install guide, quick start, CC0 grooves, architecture highlights, repository sheet with layout, commands and links |
| `/start` | Beginner guide (desktop default): three steps, Start easy preset, key map, YouTube import card, glossary |
| `/play` | Practice studio: Strum view (single timestamped lane, Space/tap chord blocks) or ten-lane highway, SVG kit, Song map with per-part loop, recorded acoustic kit status/credit, transport, count-in, Easy mode, A-B loop, speed, offsets, telemetry, modals, shareable URL state, cached local audio preload; guide hits off by default for recorded audio |
| `/studio` | Chart studio: local audio decode + waveform peaks, desktop YouTube import + Paste & chart, timeline editor, details form, experimental auto-chart worker with percussion gate and phase-aligned snapping, saved chart library |
| `/calibrate` | Standalone calibration wizard page (same component as the in-play modal) |

Shareable practice state lives in the URL:

```
/play?groove=ghost-note-funk&speed=0.75&loop=1&a=1.50&b=4.00&pad=snare
/play?custom=custom-mh3k2a1x
/play?easy=1&groove=pocket-backbeat
/play?groove=pocket-backbeat&view=highway
/play?groove=pocket-backbeat&view=strum
```

## Keyboard defaults

| Pad | Keys (first shown in UI) | GM MIDI note |
| --- | --- | --- |
| Kick | Space, V | 36 |
| Snare | F, J | 38 |
| Closed hi-hat | D, K | 42 |
| Open hi-hat | S, L | 46 |
| High tom | E, I | 48 / 50 |
| Mid tom | R, U | 45 / 47 |
| Floor tom | W, Y | 41 / 43 |
| Left crash | Q, A | 49 |
| Right crash | P, ; | 57 |
| Ride | O, H | 51 |

`Enter` toggles play/pause. `Esc` closes calibration and MIDI Learn modals. On the SVG kit, every pad
is a focusable button (Tab + Enter/Space). MIDI mappings, velocity scale, calibration and keybinds live
in local storage; MIDI Learn can remap any note to any pad.

## Monorepo layout

```
velokit/
├── apps/web/                    Next.js 16 + React 19 client
│   ├── src/app/                 Landing, /start, /play, /studio, /calibrate, global CSS
│   ├── src/audio/               AudioEngine, DrumSynth, worklet protocol + clock worklet
│   ├── src/engine/              HitDetector, Storage, MidiBridge, TS MIDI parser,
│   │                            autoChartPost (phase snapping + onset merge), audioLibrary (IndexedDB)
│   ├── src/components/          HighwayCanvas, DrumKitSvg, TransportBar, TelemetryPanel,
│   │                            CalibrationModal, MidiLearnModal, ChartTimelineEditor, ErrorBoundary
│   ├── src/types/               velokit-desktop.d.ts (typed window.velokitDesktop bridge)
│   ├── src/wasm/                typed bridge over /wasm/velokit_dsp.js (validator, MIDI, storage adapter)
│   ├── src/workers/             autoChart.worker.ts (model -> WASM -> pure-TS fallback, phase-snapped grid)
│   ├── src/__tests__/           HitDetector, Storage, DrumSynth, songParts, coach, autoChartPost, WASM tests
│   ├── e2e/                     Playwright smoke, playback + A-B loop, beginner/count-in, coach/strum, studio audio/worker specs
│   └── scripts/build-worklets.mjs   esbuild bundle -> public/worklets/clock-engine.worklet.js
├── apps/desktop/                Electron shell for Windows: main.cjs, preload.cjs, lib/youtube.cjs,
│                                scripts/fetch-ytdlp.mjs, scripts/prepare-runtime.mjs, assets/icon.ico
├── packages/chart-schema/       @velokit/chart-schema: types, Zod schema, validators, timing helpers, 4 starter grooves
├── crates/velokit-core/         Rust domain core: schema, JS numerics, timing, judging, storage, MIDI, auto-chart
├── crates/velokit-dsp/          Rust/WASM boundary: re-exports core, JSON-envelope exports, storage adapter
├── tools/parity/                esbuild harness + fixtures pinning the Rust core to the TypeScript oracle
├── docs/                        architecture.md, chart-format-v1.md, troubleshooting.md
├── scripts/build-wasm.mjs       wasm-pack, or cargo + wasm-bindgen, into crates/velokit-dsp/pkg
├── scripts/copy-wasm.mjs        copies WASM pkg into apps/web/public/wasm
└── .github/workflows/ci.yml     CI: web typecheck/test/build/e2e + Rust fmt/clippy/test + WASM build
```

## Documentation

- [Architecture](docs/architecture.md) — audio engine timing model, worklet + SAB layout, judging,
  rendering strategy, storage, MIDI, auto-chart pipeline, build pipeline.
- [Chart format v1](docs/chart-format-v1.md) — canonical `.velokit.json` schema, invariants, units,
  examples and MIDI mapping rules.
- [Troubleshooting](docs/troubleshooting.md) — audio unlock, worklet fallback, MIDI support, WASM
  fallback, calibration, import errors and known browser limits.
- [Contributing](CONTRIBUTING.md) and [Security](SECURITY.md).

## Browser support

Chromium-based browsers (Chrome, Edge, Opera, Brave) get the full feature set including Web MIDI and
`SharedArrayBuffer` when isolation is enabled. Firefox supports everything except Web MIDI (Firefox
ships Web MIDI behind a preference); Safari supports the game and editor but Web MIDI availability
varies by version, and Safari may require a user gesture before every new AudioContext. Web Audio,
AudioWorklet, Canvas and Web Animations fall back gracefully where features are missing.

## License and content notes

- Code: MIT (see [LICENSE](LICENSE)).
- Starter grooves (`pocket-backbeat`, `ghost-note-funk`, `linear-fill-study`, `half-time-shuffle`):
  CC0-1.0, authored for VeloKit.
- Recorded acoustic drum kit (`apps/web/public/drums/acoustic/`, see `CREDITS.txt` there): Acoustic
  kit by Re: TUNES for fingerdrum.io, edited from DRSKit by DrumGizmo & Jes Eiler (DRSDrums,
  CC BY 4.0), Virtuosity Drums by Versilian Studios & Karoryfer Samples (CC0 1.0) and VCSL by
  Versilian Studios (CC0 1.0). The sound files were converted from 16-bit 48 kHz stereo WAV to
  192 kbps MP3 for VeloKit; the Re: TUNES credit and CC BY 4.0 attribution are shown in Play.
  Metronome clicks and the fallback `DrumSynth` kit are generated at runtime.
- Drum transcription model: `apps/web/public/models/dettato-drums.onnx` is the ONNX export of the
  Dettato drum-kit model by KobiMusic / Nathan Mills, exported by fpp-ableton, licensed
  **Apache-2.0** (see `dettato-drums.LICENSE` and `dettato-drums.NOTICE.md` next to the model).
  ONNX Runtime Web (`apps/web/public/ort/`) is MIT-licensed by Microsoft.
- `yt-dlp` is fetched from its official GitHub releases into `apps/desktop/bin` for packaging and is
  distributed under the Unlicense; it is not stored in this repository.
- Local audio you load stays on your machine: in memory for `audio.url` charts fetched with CORS, and
  in IndexedDB for files and YouTube imports you add in Studio/Play. Desktop YouTube imports use
  yt-dlp on your own machine for videos the network will serve you; respect creators' rights and
  the platform's terms when choosing what to import.
- Auto-chart is a transcription aid, not a source separator: the Dettato model can still miss ghost
  notes, double-trigger dense hi-hats or confuse crash left/right (both come from one cymbal class).
  Review and edit hits before practice. Grid snapping is optional and off by default.
