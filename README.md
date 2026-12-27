# VeloKit

An open-source drum-learning rhythm game and practice studio that runs entirely in the browser.

VeloKit pairs a falling-note canvas highway with a playable ten-piece SVG drum kit, a sample-accurate
AudioWorklet clock, Web MIDI Learn, a guided latency calibration wizard and a waveform chart editor.
No accounts, no uploads, no remote scraping: bring your own local audio files, Standard MIDI files or
`.velokit.json` charts, or start immediately with four bundled CC0 grooves synthesized in real time.

- **Releases:** <https://github.com/Parrot-tries/velokit/releases> (latest: v1.0.0)
- **Changelog:** [CHANGELOG.md](CHANGELOG.md)

## Why VeloKit

- **One room for play and study.** The falling-note highway, spatial drum kit, A-B loop, speed control
  (`0.50×`–`1.25×`), chart offset, metronome and hit guide are all on one screen.
- **Honest timing.** Judging runs on the AudioContext timeline through a dedicated clock worklet.
  Offsets are explicit and measured, never faked: `effectivePressSec = pressCtxTime − (inputOffsetMs + audioOffsetMs) / 1000`, graded at ±35 ms Perfect, ±75 ms Great, ±120 ms Good, beyond that Miss.
- **Silky UI under load.** The canvas highway paints in its own `requestAnimationFrame` loop and reads
  song time through a ref; the SVG kit animates through the Web Animations API. React only re-renders on
  discrete events (a judged hit, a transport change, a settings change).
- **Local-first.** Settings, calibrations, custom charts and practice history persist in versioned
  `localStorage` validated by Zod. Nothing leaves your machine.
- **A real Rust crate.** `crates/velokit-dsp` validates charts, parses Standard MIDI files and runs an
  experimental spectral-flux onset detector, compiled natively for tests and to WebAssembly for the
  browser via `serde`, `serde_json` and `wasm-bindgen`.
- **Legal boundaries by construction.** No scrapers, no stream rippers, no DRM bypass. Audio comes from
  the built-in synth, files you choose from disk, or an explicit chart `audio.url` you supply. The
  auto-chart worker is clearly labeled as experimental approximate transcription and works only on audio
  decoded locally in your browser.

## Quick start

Requirements: Node.js ≥ 22, pnpm ≥ 10 (the repo pins `pnpm@12.30.1`), and optionally Rust ≥ 1.75 with
`wasm-pack` if you want the WASM DSP path.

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
pnpm -r test                        # Vitest: chart schema + hit detector + storage
cargo test --workspace              # Rust DSP tests
cargo clippy --workspace --all-targets -- -D warnings
cargo fmt --all -- --check
pnpm --filter web exec playwright install chromium   # once, for e2e
pnpm build && pnpm --filter web exec playwright test # Playwright smoke, playback, studio worker
```

Optional WASM build (used by the auto-chart worker; otherwise a pure-TypeScript mirror runs):

```bash
pnpm wasm:build                     # wasm-pack build + copy into apps/web/public/wasm
```

Without `wasm-pack`, the same `pkg/` output can be produced with `cargo` + `wasm-bindgen-cli` (see
[Troubleshooting](docs/troubleshooting.md#auto-chart-says-it-is-using-the-typescript-fallback)).
The Playwright studio spec accepts either `Engine Rust WASM` or `Engine TS fallback`, so the e2e
suite passes whether or not the package has been built.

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
| `/` | Landing page: flat print-sheet hero and highway figure, quick start, CC0 grooves, architecture highlights, repository sheet with layout, commands and links |
| `/play` | Practice studio: highway, SVG kit, transport, A-B loop, speed, offsets, telemetry, modals, shareable URL state |
| `/studio` | Chart studio: local audio decode + waveform peaks, timeline editor, details form, experimental auto-chart worker, saved chart library |
| `/calibrate` | Standalone calibration wizard page (same component as the in-play modal) |

Shareable practice state lives in the URL:

```
/play?groove=ghost-note-funk&speed=0.75&loop=1&a=1.50&b=4.00&pad=snare
/play?custom=custom-mh3k2a1x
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
│   ├── src/app/                 Landing, /play, /studio, /calibrate, global CSS
│   ├── src/audio/               AudioEngine, DrumSynth, worklet protocol + clock worklet
│   ├── src/engine/              HitDetector, Storage, MidiBridge, TS MIDI parser
│   ├── src/components/          HighwayCanvas, DrumKitSvg, TransportBar, TelemetryPanel,
│   │                            CalibrationModal, MidiLearnModal, ChartTimelineEditor, ErrorBoundary
│   ├── src/workers/             autoChart.worker.ts (WASM first, pure-TS FFT fallback)
│   ├── src/__tests__/           HitDetector + Storage tests
│   ├── e2e/                     Playwright smoke, playback + A-B loop, studio audio/worker specs
│   └── scripts/build-worklets.mjs   esbuild bundle -> public/worklets/clock-engine.worklet.js
├── packages/chart-schema/       @velokit/chart-schema: types, Zod schema, validators, timing helpers, 4 starter grooves
├── crates/velokit-dsp/          Rust DSP crate: schema, validate, midi, onset, wasm boundary
├── docs/                        architecture.md, chart-format-v1.md, troubleshooting.md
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

## License and content boundaries

- Code: MIT (see [LICENSE](LICENSE)).
- Starter grooves (`pocket-backbeat`, `ghost-note-funk`, `linear-fill-study`, `half-time-shuffle`):
  CC0-1.0, authored for VeloKit and synthesized at runtime.
- VeloKit does not download, scrape, rip or decrypt third-party audio. Local audio you load stays in
  your browser's memory; remote `audio.url` values are fetched only when a chart you opened explicitly
  declares one with CORS enabled. The experimental auto-chart feature is an approximate
  transcription aid, not a source separator — always review and edit hits before practice.
