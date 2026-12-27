# Changelog

All notable changes to VeloKit are recorded here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses
[Semantic Versioning](https://semver.org/).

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

[1.0.0]: https://github.com/Parrot-tries/velokit/releases/tag/v1.0.0
