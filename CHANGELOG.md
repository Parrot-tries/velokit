# Changelog

All notable changes to VeloKit are recorded here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses
[Semantic Versioning](https://semver.org/).

## [1.7.0] - 2027-01-02

VeloKit's domain logic now lives in one Rust core, pinned to the TypeScript behavior by generated
parity fixtures, with a thin WebAssembly boundary that the browser worker and MIDI import prefer.

### Added

- **Rust domain core (`crates/velokit-core`).** Single source of truth for the Chart v1 schema and
  limits, Zod-compatible validation with the same issue codes, messages and ordering, normalization
  and canonical JSON export, JavaScript-compatible `Math.round`, `toFixed` and number formatting,
  beat/time math, snapping, beat grids and timeline grids, starter grooves, hit judging and
  summaries, song map parts and strum groups, Coach states and chord naming, storage validation and
  v0 migration with the full `VeloKitStorage` state machine, Standard MIDI File import, Web MIDI
  bridge parsing and statistics, count-in scheduling, drum-model GM mapping, peak picking and NMS,
  auto-chart post-processing, and the worker pipeline (request sanitization, fallback detector,
  model window planning, cross-window suppression, finalization and WASM result decoding).
- **Parity harness (`tools/parity/`).** An esbuild harness bundles the live TypeScript modules and
  writes fixtures replayed by the Rust tests and Vitest WASM suites: validation, normalization,
  timing and starter data, detector, song parts, coach, drum model and auto-chart post, MIDI
  import, count-in, MIDI bridge, storage migrations and scenarios, and the auto-chart worker.
- **WASM boundary (`crates/velokit-dsp`).** JSON-envelope exports for full `ValidationResult`
  validation (`validate_chart_json`), Zod-ordered parse issues (`parse_chart_json`), MIDI import
  with typed error codes (`midi_to_chart_json`), fallback onset detection with default or request
  parameters (`detect_onsets_json`, `detect_onsets_params_json`), drum-model hit picking and result
  finalization (`pick_drum_model_hits_json`, `finalize_model_hits_json`) and a stateful browser
  storage adapter (`WasmVeloKitStorage`).
- **Browser integration.** The auto-chart worker routes drum-model hit picking, finalization and
  the parameterized fallback detector through WASM when the package is present; `/play` MIDI import
  prefers the Rust parser; `apps/web/src/wasm/velokitCore.ts` adds a typed loader, storage adapter
  and validator/MIDI helpers. TypeScript implementations stay as offline fallbacks.
- **WASM client tests.** `wasmCore.test.ts` replays all 120 validation cases and 51 MIDI cases
  through WASM against the TypeScript oracle; `wasmStorage.test.ts` exercises the public storage
  API and v0 migration with byte-identical backing state and reconstructed errors.
- **Portable WASM build script.** `pnpm wasm:build` runs `scripts/build-wasm.mjs`, using
  `wasm-pack` when available and otherwise `cargo build -p velokit-dsp --target
  wasm32-unknown-unknown --release` plus `wasm-bindgen`.

### Changed

- `crates/velokit-dsp` is now a boundary crate; its schema, validation, MIDI and onset
  implementations moved into `velokit-core` with compatibility re-exports.
- The web CI job downloads the WASM build artifact before typechecking and tests so the WASM
  adapter suites run against the built package.
- Docs and architecture notes describe the `velokit-core` / `velokit-dsp` split, the parity
  harness and the updated WASM rebuild steps.
- Verified at release: 121 TypeScript tests (97 web including the WASM suites, 24 chart schema),
  7 desktop tests, 57 Rust tests (36 core, 21 DSP), 20 Playwright checks, plus the WASM parity
  checks (8 model scenarios, 13 fallback cases, 437 storage operations).

## [1.6.4] - 2026-12-31

Beat-grid alignment so imported songs click, count and line up with the recording instead of
assuming the first beat sits at `t = 0`.

### Fixed

- **Grid phase ignored the recording.** Tempo estimation only stored one BPM and every grid
  consumer assumed beat 1 started at `0:00`. Real songs start their first drum downbeat later
  (often seconds into an intro) and the beat phase sits somewhere inside the first bar. The chart
  tempo now has an optional `originSec` (validated by the schema, defaulting to `0` for existing
  charts). `secondsToBeat`, `beatToSeconds`, `buildBeatGrid`, `buildTimelineGrid`,
  `snapTimeToGrid` and `getBarIndexAtTime` all respect it, so Play bar lines, Studio grid lines and
  snapping, count-in and metronome agree with the recording.
- **Auto-chart estimates the real downbeat.** The drum-model worker now refines the tempo against
  a weighted beat lattice (two-pass search to hundredths of a BPM) and picks the bar position with
  the strongest kick/crash/snare evidence as `tempo.originSec`, instead of trusting autocorrelation
  alone. The same downbeat is estimated for Rust-WASM and fallback detector results.
- **Count-in clicks land on the song's beat lattice.** Instead of four fixed clicks starting at
  nothing, the count-in counts down the last four beats before song time zero on the chart's own
  grid. The in-song metronome also schedules pickup beats before bar 1 when `originSec` is later
  than zero, so the pulse runs unbroken from the count-in into the intro and bar 1.
- **Existing model charts re-align on load.** Saved auto-charts from v1.6.0–v1.6.3 have no
  `originSec`; `Storage.load()` estimates it from their own notes and persists it once without
  moving any timestamps.

## [1.6.3] - 2026-12-31

Tempo fixes so imported songs play on the beat in Play, Strum view and Easy mode.

### Fixed

- **Imported charts kept the 100 BPM template.** Pasting a YouTube link ran the model, placed the
  hits and saved the chart, but the chart's tempo stayed at the blank template's 100 BPM. Play's
  bar counter, lane beat lines, count-in clicks and metronome therefore ran at 100 BPM against a
  115 BPM song. When the auto-chart Tempo field is left at `0` (estimate), applying hits now
  adopts the estimated tempo (`withEstimatedTempo`) before the chart is saved, for both the
  auto-applied YouTube import path and the manual **Replace notes with hits** path. A manually
  entered BPM is kept as typed.

## [1.6.2] - 2026-12-30

Long-song reliability and speed for the drum-model auto-chart.

### Fixed

- **Auto-chart no longer dies on 4–5 minute songs.** The model worker used to resample the whole
  song into full-length 44.1 kHz and 16 kHz copies before windowing. On a 278 s track those extra
  buffers pushed the desktop renderer over its memory ceiling and the window closed mid-analysis.
  Each 28 s window is now resampled from the source samples on demand, so memory stays flat.
- **Faster inference in the desktop app.** The worker uses the threaded ONNX Runtime WASM build
  (up to 4 threads) when the page is cross-origin isolated; plain browser origins stay on one
  thread. A 278 s song now finishes with the Dettato model in about 3.5–4 minutes on this machine
  instead of failing, and shorter tracks are proportionally quicker.
- **Orchestral route no longer discards hits.** When the router prefers the orchestral experts
  (`router >= 0.5`), the worker now reads the averaged `drum` / `vel` outputs instead of skipping
  the window and falling back to the spectral-flux detector at the end.
- **No double hi-hat notes.** If the model fires closed and open hi-hat keys within 35 ms of each
  other on the same stroke, only the stronger one is kept.

## [1.6.1] - 2026-12-30

Fixes for songs imported with an older VeloKit build, where re-importing a link kept showing the
old spectral-flux chart and saved charts/audio did not survive an app restart.

### Fixed

- **Stale auto-chart reuse.** Studio now marks charts that were transcribed by the Dettato model
  (`velokit:auto-chart-model:<chartId>` in `localStorage`). Importing a link whose saved chart has
  no model marker no longer reopens the old flux notes: the cached audio is decoded and
  re-transcribed with the drum model, keeping the saved title, artist and the chart id, then saved
  over the old chart. Manually applying model hits with **Replace notes with hits** also sets the
  marker, and manual edits to a model chart are preserved on later imports.
- **Saved data lost between desktop launches.** The Electron shell picked a random free localhost
  port on every launch, and browsers scope `localStorage` and IndexedDB per origin including the
  port. Saved charts and cached audio therefore lived under a different origin each run. The
  desktop server now prefers a stable port range starting at `47321` (24 attempts) and only falls
  back to an ephemeral port when the whole range is busy.
- **No silent re-open of old notes.** Importing a legacy saved link now shows
  “Rebuilding … with the drum model from the cached audio” (or downloads the audio once if the
  cache entry is missing) instead of claiming the old chart is current.

## [1.6.0] - 2026-12-30

Auto-chart now hears real drum parts in real songs instead of guessing from coarse spectral bands.
The old detector got pad labels wrong almost every time and snapped hits onto a fixed grid; the new
pipeline transcribes the full song with a trained drum-kit model.

### Added

- **Dettato drum-kit model in the auto-chart worker.** `apps/web/public/models/dettato-drums.onnx`
  (47.6 MB, Apache-2.0, KobiMusic / Nathan Mills, ONNX export by fpp-ableton) runs locally through
  ONNX Runtime Web 1.31.1 (`apps/web/public/ort/`, staged by `scripts/copy-ort.mjs`). No audio leaves
  the machine.
- **`apps/web/src/engine/drumModel.ts`.** Band-limited polyphase windowed-sinc resampler (48 kHz →
  44.1 kHz + 16 kHz), GM-drum-key → VeloKit pad mapping, per-key peak picking with per-pad
  non-maximum suppression, and hit-based tempo estimation.
- **Full-song transcription.** The worker transcribes 24 s kept windows with 2 s context on both
  sides, reports per-window progress, and reuses one worker between runs so the model stays warm.
- **`src/__tests__/drumModel.test.ts`** (9 tests) covering GM mapping, resampling, anti-aliasing,
  peak picking / NMS and tempo estimation.

### Changed

- Auto-chart output now includes **open hi-hat, crash left / right and ride** in addition to kick,
  snare, closed hi-hat and three toms. Velocity comes from the model's `kit_vel` head.
- **Grid snap is off by default** (`No snapping (raw onsets)`); when enabled, snapping is applied
  once with phase alignment from the estimated or entered tempo.
- Studio no longer caps analysis at the first 180 seconds. The decoded mono buffer is copied before
  being transferred to the worker so playback audio stays intact.
- Studio copy, README, architecture notes and troubleshooting describe the model path and the
  fallback detectors.

### Fixed

- **Pad accuracy** on synthetic mixes jumps from 0–1% to ~90% (Dettato) on the ground-truth
  benchmark, with recall around 90–95% for kick, snare and hi-hat and 2–6 ms mean timing error on
  the 50 fps grid.
- **Double quantization** removed: the worker no longer re-quantizes hits that the Rust WASM
  detector already snapped.
- **Mid-song drift and missed bars** no longer get forced onto a fixed 16th grid by default.

## [1.5.0] - 2026-12-29

A clarity pass that makes VeloKit read like a guided instrument instead of a studio console:
one Coach bar says what to press, one key starts and strums, and advanced controls stay folded
until asked for.

### Coach bar: one plain instruction at a time

- New `lib/coach.ts` + `components/CoachBar.tsx`. The Coach sits above the Play lane and tells a
  beginner exactly what to do next:
  - **Stopped:** "Press Space or Enter to start" with the first block named.
  - **Count-in:** "Count-in · N of 4" with a big beat number.
  - **Waiting:** "Next: Kick + Closed Hi-Hat" with a live countdown (`in 1.2s` or `at 0:12`).
  - **Strum window (±120 ms):** flashes "STRUM NOW — press Space or tap the lane" with a `NOW` badge.
  - **Paused / finished / empty:** clear resume or restart instructions.
- The Coach also shows the current part chip (`Part 1 · Bars 1–4 · Opening groove`) and updates
  through refs on its own animation frame, so it never re-renders the Play page.

### One key to start and strum

- In Strum view, **Space** (and clicking/tapping the lane) now starts playback when stopped or
  paused, waits through the count-in, then strums the nearest block during play. Presses between
  blocks are still ignored; individual pad keys keep working.
- The canvas empty-state prompt and Strum view legend now name Space directly.

### Cleaner Play screen

- **More controls** folds the secondary transport groups (A-B loop, chart offset, sound toggles,
  load audio, import MIDI, calibration, MIDI Learn, telemetry, export) behind one toggle. The
  default row is just Play, Stop, time, speed, and More controls, plus a one-line hint explaining
  where the rest lives.
- The HUD shows three cells (Combo, Accuracy, Score); timing bias moves into a **More stats**
  foldout with the Perfect/Great/Good timing windows.
- **Pad focus** moves into a **More song options** foldout in the toolbar.
- The Play how-to bar and page intro are shorter; the Song map still lists every part with
  timestamps and per-drum grids.

### Strum view density

- Dense passages (16th-note hats, tom fills, fast runs) now collapse into slim colour-coded bars
  with one dot per drum in the chord instead of stacking full blocks on top of each other, so the
  lane stays readable on phones and in the Linear Fill Study.

### Start page: pick a groove

- New **Pick a groove** section with four cards — one per starter groove — showing level
  (`Start here`, `Next step`, `Stretch`), BPM, Easy-mode duration and blurb, with **Play easy**
  (opens `/play?easy=1&groove=…`) and **Normal speed** links. Pocket Backbeat is highlighted as
  the first groove.
- The three steps now lead with Space and the Coach bar, and explain Easy mode in plain words.

### Tests and versions

- Web unit tests grew from 55 to 62 with `src/__tests__/coach.test.ts` (7 tests: block naming,
  active-block lookup, part chips, ready/count-in/waiting/now/paused/done/empty Coach states).
- Playwright grew from 18 to 20 with `e2e/coach.spec.ts` (Coach states, Space starts/resumes,
  More controls folding, start-page groove card into Easy mode); existing specs updated to open
  More controls where they exercise secondary transport controls.
- Version 1.5.0 across root, web and desktop packages.

## [1.4.0] - 2026-12-28

A real recorded drum kit, a single-lane Strum view designed to be far easier to play, and a
timestamped Song map that breaks every song down part by part and drum by drum.

### Recorded acoustic drum kit

- Replaced the synthesized hit path with a bundled recorded kit: 21 stereo hits (16-bit 48 kHz
  sources converted to 192 kbps MP3, 624 KB total) under `apps/web/public/drums/acoustic/`.
  Covers kick, snare, closed/open hi-hat, high/mid/floor toms, two crashes and ride with soft and
  hard velocity layers and round-robin alternates where the kit provides them.
- New `audio/DrumKitSamples.ts` defines the manifest, fetches and decodes the kit once per
  `AudioContext`, and measures each sample's peak so playback normalises every hit to a consistent
  target before velocity gain is applied.
- `DrumSynth` now takes a decoded sample bank (`setSampleBank`): soft layers answer below 0.48
  normalized velocity and hard layers above it, round robin advances per pad, tiny per-hit detune
  keeps repeats from sounding stamped, stereo samples are panned from the drummer's seat, and the
  recorded open hi-hat gets the same 22 ms choke when a closed hat or pedal hit lands. The
  procedural acoustic model stays as the automatic fallback while the kit loads or if decoding
  fails.
- `AudioEngine` warms the kit as soon as the graph exists (`warmKit()`, safe while the context is
  still suspended), awaits `whenKitReady()` before the first count-in is scheduled, and exposes
  `isKitReady()`. The Play page shows the kit state and the CC BY 4.0 credit for the Re: TUNES
  acoustic kit (edited from DRSKit by DrumGizmo & Jes Eiler, Virtuosity Drums and VCSL).

### Strum view and timestamps

- Strum view is now the default Play highway (`components/StrumCanvas.tsx`): one wide lane where
  simultaneous notes merge into a single chord block, each block names the drums inside it
  (`KICK + CLOSED HI-HAT`) and shows its key hint, and the left ruler labels every beat with
  `m:ss` plus bar numbers.
- Press **Space** or tap/click the lane to strum the nearest chord block within ±120 ms: every drum
  in the block fires through the normal pad path, so the recorded kit sounds and the detector
  scores each note. Individual pad keys still work one by one, and the old ten-lane highway is one
  click away under **Highway view**.
- Both canvases show `m:ss` timestamps on bar lines, and the transport/Share link keeps the
  selected view (`view=highway`) alongside groove, speed, loop and pad focus.

### Song map: each part with detailed drums

- New `lib/songParts.ts` splits any chart into bar-aligned, timestamped parts (four bars for
  short grooves, up to about twelve parts for long songs) and generates per-drum rows with hit
  counts and a step grid per bar (`x` hit, `X` accent, `.` rest) plus roles such as Opening
  groove, Main groove, Variation, Tom fill and Ending.
- New `components/SongPartsPanel.tsx` renders the Song map under the kit: every part card shows
  its start/end timestamp, bar range, role, total hits, a colour-coded row per drum and a
  **Loop this part** button that sets the A-B loop to the part, seeks to its timestamp and starts
  playback. The active part highlights as the song plays.
- `/start` and the landing page explain Strum view, the recorded kit and the Song map; the
  glossary's Kit sounds entry now carries the kit credit.

### Tests and versions

- Web unit tests grew from 44 to 55: `DrumSynth.test.ts` adds sample-bank tests (velocity layers,
  round robin, gain scaling, fallback for pads without samples, recorded open-hat choke) and
  `songParts.test.ts` covers timestamp formatting, strum grouping/snap finding, part splitting,
  per-drum grids, boundary notes and tom-fill roles.
- Playwright grew from 16 to 18 with `e2e/strum.spec.ts`: recorded kit status + credit, Song map
  timestamps and grids, Space strumming that scores hits, part looping, and Highway view URL
  state.
- Version 1.4.0 across root, web and desktop packages.

## [1.3.0] — 2026-12-28

An acoustic-modelled drum engine so every pad sounds like a real kit instead of a basic synth tone,
plus two playback fixes found while testing the kit.

### Acoustic-modelled drum kit

- Rewrote `DrumSynth` around layered physical models instead of one oscillator/noise recipe per pad.
  Every voice now combines a tuned membrane with soft saturation, a velocity-aware stick or beater
  transient, and an instrument-specific noise or metallic body, then feeds stereo placement and one
  shared synthesised room impulse per destination.
- **Kick:** 152 → 52 Hz head sweep, second-mode punch, felt beater click and shell knock for small
  speakers. **Snare:** tuned head and shell modes plus wire sizzle, lower buzz and stick crack.
  **Toms:** realistic small pitch bend instead of an 80% sweep, four inharmonic head modes, longer
  natural decays and stick attack that scales with velocity.
- **Cymbals:** hats use a denser, lower-cutoff metal cluster with a stick "chick"; open hats sustain
  longer and still choke on the next closed hat. Crash and ride carry inharmonic low/mid body
  partials, brighter shimmer partials, a gong bloom and slower tails (crash about 2.2 s to −40 dB,
  ride about 1.8 s) with a ride ping and bell.
- Per-hit pitch and noise-offset humanisation keeps repeated strokes from sounding stepped, while
  guide hits and metronome clicks keep their existing API and timing.
- Added a master-bus `DynamicsCompressor` limiter (threshold −8 dB, knee 4, ratio 12, 1 ms attack)
  after a 0.8 master gain, wired ahead of the clock worklet with the same fallback routing when the
  worklet is unavailable. Stacked kit hits stay under full scale and individual kick/snare/tom/crash
  levels stay balanced.
- New `apps/web/src/__tests__/DrumSynth.test.ts` (9 tests) locks layered voices, distinct pad
  voicings, saturation and stereo placement, tail lengths, open-hat choke and replacement, shared
  per-context buffers/room, invalid-trigger handling and metronome click pitch.

### Fixes

- Changing practice speed or toggling Easy mode during the count-in now restarts the count-in at the
  new tempo instead of cancelling it and jumping into the song.
- Loading a local audio file onto a starter synth groove switches that chart to recorded mode, so
  built-in guide hits default off instead of layering over the recording.
- Landing, Start here and Play copy now describe the acoustic-modelled kit and built-in guide hits.

### Verification

- 44 web unit tests (9 new), 21 chart-schema tests, 7 desktop tests, 20 Rust tests and 16 Playwright
  checks (1 new: speed change during count-in); typecheck, clippy and production builds pass.

## [1.2.0] — 2026-12-27

A beginner-first path through the app, a count-in before playback, and a cleaner auto-chart
detector that does not invent drum hits in songs without drums.

### Start here and Easy mode

- New `/start` page ("Play drums in three easy steps") opened by default in the desktop app: three
  plain-language steps, a one-click **Start easy — Pocket Backbeat** button, a ten-pad keyboard map,
  a desktop-versus-browser YouTube import card, a glossary of every label on screen and an FAQ-style
  explanation of count-in, guide hits and auto-chart.
- **Easy mode** on Play: 0.65× speed with the metronome on, plus guide hits for the built-in starter
  grooves. The `?easy=1` URL preset is self-contained and the Play toolbar shows a three-step
  beginner strip with an Easy mode toggle. Play HUD cells and Sound controls gained plain-language
  tooltips.
- New `/start` link in the top navigation; landing page copy and download steps rewritten for
  beginners, including the default `/start` launch behavior and the Paste & chart flow in Studio.
- Studio: **Paste & chart** button reads the clipboard, checks that the text looks like a YouTube
  link and sends it to the desktop import bridge. A quick-start strip explains the three-step
  import path.

### Count-in lead-in

- Fresh playback from the top now starts with four metronome clicks (one accented) before the first
  chart note and audio sample, so learners hear the tempo first. The clicks follow the practice
  speed, a large countdown overlays the highway, and judging waits until the chart clock starts.
- New **Count-in** chip under Sound toggles the lead-in (saved in local storage). Resuming from a
  pause mid-song skips it; pausing during the count-in resets it for the next Play. Stop and the end
  of a song re-arm the count-in.

### Auto-chart and guide hits without phantom drums

- The Rust and TypeScript onset detectors now include a **percussion gate**: a hit must be a
  broadband, noise-like attack, stay noise-like 50 ms later, and keep more high-band than mid-band
  energy 40 ms after the attack (a separate low-band fast-decay branch accepts isolated click-less
  kicks). Pads are chosen from band flux normalized by each band's 90th percentile, so snare no
  longer wins almost every hit. On test tracks, tonal-only audio (piano, vocal/guitar-led tracks)
  drops from hundreds of false hits to a handful or zero, while full-band drum tracks keep their
  hits with a more balanced kick/snare/hi-hat mix.
- **Guide hits now start off for recorded audio** (local files and YouTube imports), even when the
  stored setting is on, so VeloKit never layers synthetic drums on a song that has none. Starter
  grooves keep the stored setting. Easy mode on recorded audio only slows down and enables the
  metronome; guide hits remain one click away under Sound for a synth demo.

### Desktop

- The Electron window disables `backgroundThrottling`, so the playback scheduler and the highway
  animation stay at full speed when another window covers VeloKit; the count-in and song clock no
  longer fall behind when the window is occluded. The desktop app opens on `/start` and allows the
  clipboard-read permission for **Paste & chart**.

### Verification

- 20 Rust tests (new tonal-notes test), 35 web unit tests, 7 desktop tests and 15 Playwright checks
  (new: count-in, count-in off, recorded audio guide defaults, start page, Easy mode, clipboard
  Paste & chart) pass. Typecheck, clippy and production builds are clean.

## [1.1.1] — 2026-12-27

Cache-first YouTube import and a clearer runtime check.

### Import reuse

- **Import & chart is now cache-first.** Pasting a link for a video that already has a saved
  `yt-<videoId>` chart reopens that chart with its cached audio straight from local storage and
  makes no network request. If audio is cached but the chart was not saved, the cached blob is
  decoded and re-analysed without calling yt-dlp. Only an uncached video runs the download helper.
- Automatic auto-chart on the import path now saves the resulting chart to the browser right away,
  so importing the same link again reopens the chart and audio instantly. The success message says
  it was saved; a storage-quota failure still falls back to "Press Save to browser".
- Client helper `extractYouTubeVideoId` (watch, youtu.be, shorts, live, embed; 11-char id check)
  drives the cache lookup. The Electron main process still validates every URL before downloading.

### Desktop hardening

- `main.cjs` checks for `runtime/vendor/next` before spawning the local server and shows a clear
  reinstall/rebuild message when the runtime is incomplete. This replaces the raw
  `Cannot find module 'next'` stack that appeared in interim local builds created before the
  `node_modules` to `vendor` staging fix. Published 1.1.0+ packages already stage `vendor`; 1.1.1
  reports the problem readably if a custom build is missing it.
- `VELOKIT_USER_DATA` environment variable lets tests and side-by-side runs use a separate profile
  so they never collide with an installed VeloKit window through the single-instance lock.

## [1.1.0] — 2026-12-27

Windows desktop release: VeloKit now ships as an installer and a portable exe, with YouTube link
import and a local audio cache shared by Studio and Play.

### Windows desktop app (`apps/desktop`)

- Electron 45 shell that boots the traced Next.js standalone server on a free `127.0.0.1` port with
  `VELOKIT_ENABLE_SAB=1`, so the worklet telemetry and WASM detector run without browser flags.
- `contextBridge` API exposing only `isDesktop`, versions and `importYouTube(url)`; navigation away
  from the local origin opens in the system browser, and only MIDI permissions are granted to the
  local origin.
- `importYouTube` validates the link (youtube.com, m.youtube.com, music.youtube.com, youtu.be;
  watch, shorts, live and embed forms), runs the bundled `yt-dlp.exe` in a temp folder with
  `--no-config --no-playlist --max-filesize 120M --match-filter "duration <= 900"`, checks the
  result and returns an ArrayBuffer with title, artist, duration, MIME type and extension.
  yt-dlp stderr is mapped to plain messages for private, unavailable, age-gated, oversized and
  bot-check cases.
- NSIS installer (`VeloKit-Setup.exe`, per-user, folder picker, Start Menu and desktop shortcuts)
  and portable exe (`VeloKit-Portable.exe`) built with electron-builder 26.18.0. New flat icon set
  in `apps/desktop/assets/icon.ico`.
- `scripts/fetch-ytdlp.mjs` downloads the latest official yt-dlp release; `scripts/prepare-runtime.mjs`
  stages `.next/standalone`, static assets, public worklets and WASM into `apps/desktop/runtime` and
  renames the traced `node_modules` to `vendor` (electron-builder's extraResources copy skips
  `node_modules` folders); `main.cjs` passes `NODE_PATH` to the server child so imports resolve.
- `scripts/build-web.mjs` rebuilds the web client with `VELOKIT_ENABLE_SAB=1` before packaging, so the
  desktop origin is cross-origin isolated and the SharedArrayBuffer telemetry path is active. The
  packaged app was verified with `crossOriginIsolated === true`.
- Workspace switched to `nodeLinker: hoisted` so the traced standalone server contains real files
  and can be copied into the installer.
- 7 desktop unit tests for link normalisation, yt-dlp arguments, output discovery, MIME mapping,
  metadata clamping and failure messages.

### YouTube import and audio cache (web)

- Studio gains an **Import from YouTube link** panel. In the desktop app, pressing **Import & chart**
  fetches the audio, decodes it locally, retitles the chart from the video metadata, caches the
  audio in IndexedDB under `yt-<videoId>` and automatically runs the auto-chart worker, placing the
  detected hits on the timeline for review. In a browser tab the panel explains that the importer is
  desktop-only and links to the release.
- New `engine/audioLibrary.ts`: IndexedDB cache (`velokit-audio` / `chart-audio`, 160 MB per entry)
  with save, load and delete helpers that fail soft when storage is unavailable. Studio caches
  every uploaded or imported file; reopening a saved chart restores its audio.
- Play preloads cached local audio for any chart with `audio.mode = "local"` (including custom
  YouTube charts) and caches manual **Load audio** uploads for that chart, so no second file picker
  step is needed after saving.
- Auto-chart post-processing moved to `engine/autoChartPost.ts`: weighted circular-mean grid phase
  estimation and phase-aligned snapping for both the Rust WASM and TypeScript detectors (hits land
  on the groove's real grid instead of a grid fixed at t = 0), strongest-hit deduplication per slot,
  and a shared `mergeOnsetsIntoChart` helper for replace/append with same-pad gap filtering.
- 11 new web unit tests for grid phase estimation, phase snapping, dedupe, clamping and merge.

### Landing page and docs

- Landing page adds a flat **Windows desktop app** section with `VeloKit-Setup.exe` and
  `VeloKit-Portable.exe` download buttons, installer facts (unsigned SmartScreen hint, network use)
  and a five-step install guide, plus updated architecture, repository, build-command and footer
  copy. No gradients or shadows were added.
- README gains an **Install VeloKit for Windows** guide (installer, portable exe, build from
  source), updated route/capability notes and a `apps/desktop` layout entry.

### Verification

- 56 TypeScript unit tests (21 chart schema + 35 web), 7 desktop tests, 19 Rust tests and 9
  Playwright checks pass; typecheck, production build and clippy are clean.

## [1.0.0] — 2026-12-27

First public release: a complete browser drum-learning rhythm game and practice studio, built as
a pnpm + Turborepo monorepo with a Next.js client, a shared Zod chart contract and a Rust DSP crate.

### Practice studio

- Falling-note highway on Canvas with its own `requestAnimationFrame` loop; song time is read
  through a ref and React never re-renders per frame.
- Playable ten-piece SVG drum kit (kick, snare, closed/open hi-hat, high/mid/floor tom, left/right
  crash, ride) that recoils through the Web Animations API. Every pad is keyboard-focusable.
- Default keyboard map for all ten pads plus Web MIDI input with one-click Learn per pad, live
  message monitor, velocity scaling and jitter readout.
- Four bundled CC0 starter grooves synthesized in real time: Pocket Backbeat, Ghost-Note Funk,
  Linear Fill Study and Half-Time Shuffle.
- Transport with play/pause, stop, speed control from 0.50× to 1.25×, chart offset, metronome,
  hit guide and an A-B loop that re-arms every note inside the range and fades audio edges so
  wraps never click.
- Shareable URL state for groove, speed, loop points and focused pad.

### Timing, judging and calibration

- Dedicated AudioWorklet clock that renders every quantum with an allocation-free `process()`.
- Judging on the AudioContext timeline: `effectivePressSec = pressCtxTime − (inputOffsetMs +
  audioOffsetMs) / 1000`, graded at ±35 ms Perfect, ±75 ms Great, ±120 ms Good, beyond Miss.
- Telemetry drawer with score, combo, judgment breakdown, timing bias (rushing / on time /
  dragging), per-pad hit stats and session history.
- Guided calibration wizard that measures real output lag and tap latency against scheduled
  clicks, with saved samples and offsets that feed judging immediately.
- Optional cross-origin isolation (`VELOKIT_ENABLE_SAB=1`) that publishes peak, RMS and frame
  counters through a seqlock `SharedArrayBuffer`, with automatic `MessagePort` fallback when the
  page is not isolated.

### Chart studio and chart format

- Versioned `.velokit.json` chart format (schema v1) with a Zod contract, validation and
  normalization in `@velokit/chart-schema`.
- Chart studio: local audio decode for WAV, MP3, FLAC and OGG; waveform peaks; zoomable timeline
  editor with snap divisions; note placement, drag, delete and per-note inspector.
- Standard MIDI File import (Format 0/1, channel 10 percussion) through the General MIDI drum map.
- Experimental local auto-chart: Hann-windowed STFT, log-magnitude spectral flux across five bands,
  adaptive peak picking, pad heuristics and optional beat-grid quantization. Runs in a worker with
  the Rust WASM module when present and a pure-TypeScript FFT fallback otherwise. Clearly labelled
  as approximate, with a review step before practice.
- Saved chart library and export in local storage. Nothing leaves the browser; no accounts, no
  uploads, no remote scraping.

### Rust DSP crate

- `crates/velokit-dsp`: serde mirror of the chart schema, structural and timing validation,
  Standard MIDI File parser, experimental onset detector and `wasm-bindgen` exports that always
  return JSON envelopes (`{ ok, data }` or `{ ok: false, error }`).
- Native tests plus `wasm32-unknown-unknown` build in CI; `cargo clippy --workspace --all-targets
  -- -D warnings` and `cargo fmt --check` are clean.

### Landing page and docs

- New landing page at `/`: flat print-sheet design in solid cream, ink and amber with no gradient
  styling. Covers the workflow, starter grooves, architecture highlights and a repository sheet
  with monorepo layout, build commands, verified check counts and links to source, releases and
  docs.
- Documentation in `docs/`: architecture and timing model, chart format v1 and troubleshooting.

### Tooling and verification

- pnpm workspaces + Turborepo; strict TypeScript (`strict`, `noUncheckedIndexedAccess`,
  `noImplicitOverride`, `noFallthroughCasesInSwitch`).
- GitHub Actions CI with three jobs: Web (typecheck, Vitest, production build, Playwright),
  Rust (fmt, clippy, tests) and WASM (wasm-pack build + copy).
- Verified at release: 45 TypeScript unit tests (21 chart schema + 24 web), 19 Rust tests and
  9 Playwright checks in Chromium, all passing.
- No placeholder code, stubs or sample assets anywhere in the repository.

[1.1.1]: https://github.com/Parrot-tries/velokit/releases/tag/v1.1.1
[1.1.0]: https://github.com/Parrot-tries/velokit/releases/tag/v1.1.0
[1.0.0]: https://github.com/Parrot-tries/velokit/releases/tag/v1.0.0
