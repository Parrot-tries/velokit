# Contributing to VeloKit

Thanks for helping make a better drum practice room. VeloKit is a pnpm + Turborepo TypeScript
monorepo with one Rust crate. This guide covers everything you need to open a pull request that
passes the same checks CI runs.

## Development setup

1. Install Node.js ≥ 22 and pnpm ≥ 10 (the repo pins `pnpm@12.30.1` through `packageManager`).
2. Install Rust (stable) if you will touch `crates/velokit-dsp`.
3. From the repository root:

   ```bash
   pnpm install
   pnpm dev
   ```

On Windows PowerShell, use `pnpm.cmd` if script execution policy blocks `pnpm.ps1`.

`pnpm dev` bundles the clock worklet with esbuild into `apps/web/public/worklets/` before starting
Next.js. The worklet file is generated and git-ignored; never edit it by hand.

Optional WASM toolchain:

```bash
cargo install wasm-pack
rustup target add wasm32-unknown-unknown
pnpm wasm:build
```

## Repository map

| Path | What lives here |
| --- | --- |
| `packages/chart-schema` | Canonical Chart v1 types, Zod schema, validators, timing helpers, starter grooves, schema tests |
| `apps/web/src/audio` | `AudioEngine`, `DrumSynth`, worklet protocol and `clock-engine.worklet.ts` |
| `apps/web/src/engine` | `HitDetector`, `Storage`, `MidiBridge`, pure-TS MIDI parser |
| `apps/web/src/components` | Highway canvas, SVG kit, transport bar, telemetry, modals, timeline editor, error boundary |
| `apps/web/src/workers` | Experimental auto-chart Web Worker (WASM first, TS fallback) |
| `apps/web/src/app` | Next.js App Router routes and global CSS |
| `apps/web/e2e` | Playwright specs (smoke, playback + loop wrap, studio decode + worker) |
| `crates/velokit-dsp` | Rust chart validation, MIDI import, onset detection, wasm-bindgen exports |
| `docs` | Architecture, chart format, troubleshooting |

## Ground rules

- **No placeholders.** `TODO`, `FIXME`, `TBD`, stubbed functions and unwired buttons do not merge.
  If a feature is not ready, leave it out of the UI and open an issue instead.
- **Stay inside the legal boundaries.** No scrapers, stream rippers, DRM bypasses or bundled
  copyrighted audio. Starter content must be original CC0; user audio arrives from a local file
  picker or an explicit `audio.url` in a chart. Auto-chart features must keep the explicit
  approximate-transcription warning visible.
- **One concern per file.** Keep helpers pure at the edges. Errors are values; avoid throwing across
  module boundaries except in documented parser APIs (for example `parseMidiFile`, `normalizeChart`).
- **No new runtime dependencies without discussion.** Prefer platform APIs and the existing stack
  (Next.js, React, Zod, esbuild, wasm-bindgen).
- **Leave the surrounding portfolio alone.** `velokit/` is self-contained.

## TypeScript standards

- `strict` and `noUncheckedIndexedAccess` are on; index access yields `T | undefined`. Narrow with
  guards or `??` defaults instead of non-null assertions.
- Model states with discriminated unions (`TransportState`, `EngineEvent`, `DetectorEvent`,
  `AutoChartWorkerResponse`, `Notice`). Avoid boolean soup.
- Validate every external boundary with Zod or the shared validators: `localStorage` payloads,
  imported `.velokit.json`, MIDI bytes, Worker messages and chart edits. Internal calls can trust
  typed inputs.
- Client modules must be safe to import during SSR: gate `window`, `navigator`, `AudioContext` and
  `localStorage` behind `typeof window !== "undefined"` checks or lazy initialization inside effects.
- Keep comments to *why* (timing invariants, browser quirks, safety bounds), not *what*.

### Performance standards

- **AudioWorklet `process()` must stay allocation-free.** No object literals, array methods that
  allocate, closures, template strings or exceptions in the render quantum. Telemetry goes into the
  pre-allocated `SharedArrayBuffer` or a reused fallback packet.
- **No per-frame React state.** The highway renders inside its own `requestAnimationFrame` loop and
  reads time via a ref. The transport time readout and automatic miss sweep update DOM text and the
  detector imperatively. The SVG kit animates through the Web Animations API. React state updates
  only on discrete events (judgment, transport change, seek, loop wrap, settings change).
- **Bound everything.** Subdivision grids, peaks, message monitors, history records, custom charts
  and worker analysis windows all have explicit ceilings. Keep it that way.
- **Prefer O(n log n) or O(n)** on hot paths (lower-bound searches over sorted notes, linear scans
  over the visible window). No O(n²) scans of all notes per frame.

## Audio and timing invariants (do not break)

1. `effectivePressSec = pressCtxTime − (inputOffsetMs + audioOffsetMs) / 1000`
2. `deltaMs = (effectivePressSec − note.timeSec) × 1000`
3. Windows: `|deltaMs| ≤ 35` Perfect, `≤ 75` Great, `≤ 120` Good, `> 120` Miss. A press only matches
   a pending note on the same pad inside the 120 ms window; otherwise it is a stray press.
4. `HitDetector` never reads wall clocks. Callers inject timestamps. `AudioEngine.performanceTimeToSongTime`
   maps DOM event timestamps onto the chart timeline through the transport anchor, playback rate and
   loop wrap before passing them to `HitDetector.press`.
5. A-B loop wraps emit `{ type: "loop" }`; the page calls `detector.resetRange(startSec, endSec)` so
   notes inside the range re-arm while cumulative counters survive. Buffer audio wraps use
   pre-scheduled chunks with short edge fades and never click.
6. The canonical pad ids are fixed: `kick`, `snare`, `hihat_closed`, `hihat_open`, `tom_high`,
   `tom_mid`, `tom_floor`, `crash_left`, `crash_right`, `ride`. Adding or renaming a pad is a schema
   version change.

## Rust standards

- No `unwrap()` / `expect()` on parsing paths; return typed errors (`MidiError`, `ValidationReport`).
- Every wasm export returns a JSON envelope `{ "ok": true, "data": ... }` or
  `{ "ok": false, "error": { "code": "...", "message": "..." } }`.
- Keep the TypeScript mirror honest: changes to `crates/velokit-dsp/src/schema.rs`, `validate.rs`,
  `midi.rs` or `onset.rs` that affect JSON field names, limits or heuristics must be reflected in
  `packages/chart-schema`, `apps/web/src/engine/midiFile.ts` or `apps/web/src/workers/autoChart.worker.ts`.
- Required before PR: `cargo fmt --all -- --check`, `cargo clippy --workspace --all-targets -- -D warnings`,
  `cargo test --workspace`, and `wasm-pack build crates/velokit-dsp --target web --out-dir pkg --release`
  when you touch the wasm boundary.

## Testing expectations

Add or update tests for every behavioural change:

- **Schema/timing helpers** → `packages/chart-schema/src/__tests__/schema.test.ts`.
- **Judging, parsing, storage** → `apps/web/src/__tests__/*.test.ts` (Vitest, Node environment).
- **Rust parsing/validation/onset** → `crates/velokit-dsp/tests/dsp_tests.rs`.
- **End-to-end flows** → `apps/web/e2e/*.spec.ts`. Playwright boots `next start` from the production
  build, so run `pnpm build` first. The studio worker test generates a WAV at runtime, so no binary
  fixtures are checked in.

Local verification before pushing:

```bash
pnpm -r typecheck
pnpm -r test
cargo fmt --all -- --check
cargo clippy --workspace --all-targets -- -D warnings
cargo test --workspace
pnpm build
pnpm --filter web exec playwright test
```

## Pull requests

- Keep PRs focused: one feature, fix or refactor per PR. Include screenshots or a short recording
  for UI changes.
- Describe the user-visible change, the approach, and how you verified it (commands + results).
- Call out any change to the chart schema, storage shape (bump `STORAGE_VERSION` and add a migration
  in `Storage.ts` instead of breaking existing data) or timing invariants.
- Commit messages: imperative summary under 72 characters, optional body explaining why.
- By contributing you agree your code is licensed under MIT and any bundled content is CC0-1.0 (or
  clearly labeled with its own compatible license).

## Reporting bugs and requesting features

Open an issue with a minimal reproduction: browser and version, operating system, steps, expected
vs. actual behaviour, and any console output. For audio timing reports include whether the clock
worklet is online (open the Telemetry drawer) and whether the page is cross-origin isolated.
Security issues go through [SECURITY.md](SECURITY.md), not the public tracker.
