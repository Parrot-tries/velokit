# Troubleshooting

Most VeloKit problems come from browser audio policies, missing browser features or local files that
are no longer around. Work through the matching section below.

## Nothing plays when I press Play

- **Audio needs a user gesture.** Browsers create or resume an `AudioContext` only after a click or
  keypress. Press **Play** (or `Enter`) directly; if the notice says audio could not start, check the
  tab's site sound permission and try again. Tapping a kit pad also unlocks output.
- **The AudioContext is suspended after returning to the tab.** Click Play again or tap a pad.
- **Check the Telemetry drawer.** Open "Telemetry" in the transport. "Context state" should read
  `running`; "Clock source" should read `MessagePort telemetry fallback` or
  `SharedArrayBuffer ring telemetry` and the status pill `worklet online`.
- **Muted tab or system output.** VeloKit does not control OS output routing.

## Playback starts with four clicks

That is the count-in: four metronome beats at the chart tempo (scaled by practice speed) before the
first block and audio sample. The highway shows a Count-in overlay with the beats remaining. Changing
the practice speed (or toggling Easy mode) during those clicks restarts the count-in at the new
tempo. To skip it, turn off the **Count-in** chip under Sound; the choice is remembered. Resuming
after a pause mid-song never replays the count-in.

## Extra drums on a song with no drums

- **Guide hits** are built-in drum sounds that play the chart notes. They start **off** for recorded
  audio (local files and YouTube imports) so VeloKit does not add drums to a drumless track; check
  the **Guide hits** button under Sound is off. Starter grooves keep their own setting.
- If the song truly has no drums and auto-chart still placed a few hits, the detector's percussion
  gate kept a few sharp transients (clicks, plucks, consonants). Delete them on the Studio timeline,
  or raise **Minimum gap** / lower **Sensitivity** and run auto-chart again. A handful of stray hits
  in a drumless recording is expected from an approximate detector.

## Drum pad sounds feel quiet or thin on laptop speakers

VeloKit plays a recorded acoustic kit (Re: TUNES, CC BY 4.0) bundled under
`/drums/acoustic/` (21 stereo MP3s, 624 KB). The kit normalises each hit's peak at decode time, so
pads should sit at a similar level out of the box. Kick, tom and floor-tom energy still sits mostly
below 250 Hz, so tiny laptop speakers cannot reproduce the body; use headphones or speakers with a
woofer.

- Under the kit, `.kit-status` should read **Recorded acoustic drum kit loaded**. If it reads
  **Built-in synth kit active (recorded kit unavailable)**, the MP3s could not be fetched or decoded
  (blocked `/drums/` path, offline dev server without `public/`, or unsupported decode); reload once,
  and check that `public/drums/acoustic/` is served. The synth fallback keeps every pad playable.
- Guide hits use the same recorded kit. For recorded songs they start off; turn **Guide hits** on
  under Sound to hear the chart's drums (and confirm the kit is loading).
- The master bus keeps a limiter, so stacked hits do not clip. If you loaded an external song with
  very loud drums, lower your system volume rather than relying on the chart offset.

## Strum view: no sound when pressing Space, or presses do not score

The Coach bar above the lane always shows the current step ("Press Space or Enter to start",
"Next: …", "STRUM NOW"). When stopped or paused, Space starts or resumes playback; during the
count-in, Space does nothing so you do not fire hits early. Once the song is playing, Strum view
snaps a Space press or lane tap to the nearest chord block within ±120 ms. If the next block is
further away than that, the press is ignored, so a slow double-tap between blocks makes no sound and
no stray count. Wait until the block touches the amber strum line. Each block names its drums; with
**Pad focus** set to one pad (under **More song options**), blocks that do not contain that pad are
dimmed and do not score. Use **Highway view** in the view switch (top right of the how-to bar) if
you prefer the ten-lane keys.

## Where did Loop, Metronome, Calibration and the rest go?

They are folded behind **More controls** in the transport panel so the default screen stays simple.
Press **More controls** to reveal A-B loop, chart offset, Sound (metronome, guide hits, count-in,
load audio, import MIDI) and Tools (calibrate, MIDI Learn, telemetry, export). The button changes to
**Hide more controls** and the state is not persisted, so a fresh visit opens clean. Timing bias and
the judgement windows are under **More stats** on the left of the Play screen; Pad focus is under
**More song options** above the stage.

## The clock worklet is offline ("worklet idle")

The engine always inserts a clock/telemetry worklet at `/worklets/clock-engine.worklet.js`. If the file
is missing or fails to load, audio still routes directly to the destination, but telemetry shows
`worklet idle` / `Not initialized`.

- Run `pnpm build` (or `pnpm dev`, which runs `predev`) so `apps/web/scripts/build-worklets.mjs`
  generates `apps/web/public/worklets/clock-engine.worklet.js`.
- Make sure your static host serves `/worklets/*` from `apps/web/public/worklets` and does not block
  it with a Content-Security-Policy that lacks `worker-src 'self'` or `script-src 'self'` (AudioWorklet
  modules load under `script-src`/`worker-src` depending on browser).
- Reverse proxies must not rewrite or gzip-corrupt `.js` files under `/worklets/`.

## SharedArrayBuffer telemetry is not used

`SharedArrayBuffer` exists only in cross-origin isolated documents. VeloKit enables isolation only
when you opt in:

```bash
VELOKIT_ENABLE_SAB=1 pnpm build
VELOKIT_ENABLE_SAB=1 pnpm start
```

Both build and start must have the variable set because headers are generated from the runtime
environment. Verify the response headers include:

```
Cross-Origin-Opener-Policy: same-origin
Cross-Origin-Embedder-Policy: require-corp
```

and in DevTools `crossOriginIsolated === true`. Without isolation the engine intentionally uses the
`MessagePort` fallback, which is reported as `MessagePort telemetry fallback` and is expected, not a
bug.

Note: COEP `require-corp` blocks cross-origin resources that do not send CORP/CORS headers, so only
enable this flag when everything your deployment embeds supports it (and when a chart's `audio.url`
points to a CORS-enabled origin).

## Auto-chart says it is using the TypeScript or Rust fallback

The primary engine is the Dettato drum model (`Engine: Dettato drum model`), which needs
`/models/dettato-drums.onnx` and the ONNX Runtime Web files in `/ort/`. Check that both exist in
`apps/web/public/` (the build step runs `apps/web/scripts/copy-ort.mjs` to stage `/ort/` from
`node_modules/onnxruntime-web`). If the model or ORT cannot load, the worker reports
`Rust WASM detector` (when `/wasm/velokit_dsp.js` is built) or `pure-TypeScript fallback detector`.
The same WASM package also supplies the Rust chart validator/MIDI import (preferred by `/play`) and
the drum-model hit picking/finalization used by the worker when present.

To rebuild the optional Rust WASM package:

```bash
rustup target add wasm32-unknown-unknown
cargo install wasm-pack            # or download a wasm-pack binary
pnpm wasm:build                    # builds crates/velokit-dsp and copies into apps/web/public/wasm
pnpm build
```

`pnpm wasm:build` runs `scripts/build-wasm.mjs`, which uses `wasm-pack` when it is on PATH. If
`wasm-pack` is not available it falls back to the plain Cargo toolchain and `wasm-bindgen-cli`
(install it at the version matching `wasm-bindgen` in `Cargo.lock`; currently 0.2.132). To run that
manual path yourself:

```bash
cargo install wasm-bindgen-cli --version 0.2.132 --locked
cargo build -p velokit-dsp --target wasm32-unknown-unknown --release
wasm-bindgen --target web --out-dir crates/velokit-dsp/pkg \
  target/wasm32-unknown-unknown/release/velokit_dsp.wasm
node scripts/copy-wasm.mjs
```

Without the WASM package the TypeScript mirrors keep every feature working, including `/play` MIDI
import, and the Vitest WASM suites (`wasmCore.test.ts`, `wasmStorage.test.ts`) skip themselves. The
fallback detectors are fully functional without the model — they just miss more hits and mislabel
more pads.

## Auto-chart finds too few or too many hits

With the Dettato model, hits come from per-key peak picking on 50 fps activations, mapped onto ten
VeloKit pads. Songs with dense cymbal wash, double-kick or quiet ghost notes can still produce extra
or missing hits. Adjust the controls and rerun:

- **Too few hits:** raise Sensitivity above 1.00× (the activation threshold becomes `0.5 /
  sensitivity`), lower the Minimum gap to 40 ms, or make sure Grid snap is "No snapping (raw onsets)".
  Very compressed or quiet mixes may need a louder source.
- **Too many hits (noise / cymbal wash):** lower Sensitivity below 1.00× or raise Minimum gap to
  90–120 ms. Turning on a known Tempo with Grid snap collapses duplicates inside a grid slot.
- **Wrong pads:** the model folds 61 GM drum keys into VeloKit pads. Snare 37–40 all land on snare,
  crash-left and crash-right share one cymbal class, and tom keys are grouped by register, so
  left/right and tom splits are the usual corrections to make in the timeline inspector.
  Kick/snare swaps are rare but possible on heavily processed or lo-fi recordings.
- **Tempo estimate looks wrong:** tempo is estimated from the detected hits (68–186 BPM harmonic
  autocorrelation) only when Tempo is `0`. Enter the tempo manually for half/double-time confusion.
  Applying hits with **Replace notes with hits** (or the automatic YouTube import) writes the
  estimate into the chart's tempo, so Play's beat grid, count-in clicks and metronome run at the
  song's tempo; the chart's notes never move. The "Use … BPM" button re-applies the estimate for
  charts that already exist. Tempo never moves note timestamps, and Grid snap is what quantizes
  them.
- **Long recordings:** the whole song is transcribed in 24 s kept windows with 2 s context, up to the
  10-minute Studio limit. Each window is resampled on demand, so a 4–5 minute song stays under about
  1 GB and finishes in roughly 3–4 minutes on a typical desktop CPU (shorter tracks scale down). If
  the window closes mid-analysis, update to v1.6.2 or later, where the full-song resampling buffers
  that caused it were removed. The auto-chart progress bar names the current window.
- **A saved link still shows the old chart:** charts saved by builds up to v1.6.0 came from the
  spectral-flux detector and have no model marker. Importing or pasting that link again in v1.6.1+
  rebuilds the chart from cached audio with the drum model automatically. If you edited the old
  chart by hand, export it first or press **Run auto-chart** and **Replace notes with hits** after
  loading the audio.
- **Analysis fails instantly:** make sure local audio is loaded (Run auto-chart stays disabled until a
  file is decoded). If a Content-Security-Policy blocks `worker-src`, the worker cannot start and an
  inline error appears instead.

The detector runs on a mono mixdown (average of the first two channels) at the decoded buffer's sample
rate (48 kHz for Studio decodes) and resamples internally to 44.1 kHz and 16 kHz. Stereo-only percussion
or phase-cancelled mono content can vanish.

## Local audio or waveform peaks are missing after reload

Browsers do not persist decoded audio and VeloKit does not store audio bytes in `localStorage`. A
saved `local` chart stores its notes, duration and offset only, and the Play page shows an info notice.
Load the same audio file again with **Load audio** in Play (or **Choose audio file** in Studio) and the
chart lines up as before. Keep the audio file next to the `.velokit.json` export if you share charts.

## "Could not decode …" when loading audio

- Supported inputs depend on the browser's decoder; WAV, MP3, FLAC and OGG are accepted by the file
  pickers, and some browsers also decode M4A/AAC. Try a WAV/MP3 transcode if a format is rejected.
- Files must be **under 200 MB** and **under 10 minutes** in Studio; auto-chart analyzes the full
  decoded song. The Play page rejects files above 200 MB.
- Audio shorter than 0.5 seconds cannot form a Chart v1 duration and is rejected.
- In Play, decoding works even while the AudioContext is still suspended; output simply starts on the
  next Play/tap gesture.

## Saved charts disappeared

- Storage is per browser profile and per origin (`http://localhost:3000` vs `http://127.0.0.1:3000` vs
  your deployed host each have separate `localStorage`; ports count too). VeloKit desktop builds
  from v1.6.1 onward start the local server on a stable port range from `47321`, so saved charts and
  cached audio resolve after a restart. Builds up to v1.6.0 used a random port every launch, so data
  saved there was effectively per-session and is not migrated automatically.
- Private/incognito windows and browsers with strict site-data clearing can discard `localStorage`
  when the session ends.
- VeloKit caps custom charts at 100, history at 100 sessions and calibration samples at 100. Old history
  entries are dropped first; chart saves fail with a visible error when the quota or 100-chart cap is
  reached.
- Malformed or edited `velokit.state.v1` payloads fail Zod validation and fall back to defaults. If you
  need backups, the storage layer exposes `exportStateJson` / `importStateJson` (see
  `VeloKitStorage`), and charts can always be exported as `.velokit.json`.

Legacy v0 keys (`velokit:v0:state`, `velokit:v0:settings`, `velokit:v0:charts`) are migrated on first
load and removed afterwards.

## Web MIDI does not work

- **Firefox** does not expose `navigator.requestMIDIAccess` by default; `MidiBridgeState.permission`
  reports `unsupported` and the MIDI Learn modal explains it. Keyboard play and calibration taps still
  work.
- **Safari** supports Web MIDI in recent versions; check site settings for MIDI permission. If access
  was denied, re-allow it in the browser's site settings and press "Retry access".
- **Permission prompt never appears:** access must be requested from a click. Use "Enable MIDI" in the
  MIDI Learn modal or "Use MIDI pads" in the calibration wizard.
- **Device shows no inputs:** check the OS sees the controller, try a different USB port/cable, or
  select "All connected inputs". Hot-plug updates arrive through `MIDIAccess.onstatechange`.
- **Pads trigger the wrong sounds:** open MIDI Learn, click "Learn" on the row for the intended pad,
  hit the physical pad once, then close the modal. Mappings persist in settings.
- **Notes feel late or jittery:** the Telemetry drawer shows "MIDI delivery jitter" (standard deviation
  of the last 24 delivery lags). USB hubs and wireless adapters add latency; run the calibration wizard
  and use the MIDI pad itself as the tap source so the measured lag includes the controller.

## Calibration wizard problems

- **Clicks are audible but taps say "too far from a click":** tap in time with the clicks, not ahead.
  One tap per click; the first two clicks are warm-ups and ignored.
- **Tap button feels slow:** the button uses `pointerdown` timestamp (`event.timeStamp`) mapped to the
  AudioContext clock, not click completion. Avoid dragging off the button.
- **Spread (σ) above ~18 ms:** rerun the twelve-tap test; the wizard drops only the fastest and slowest
  taps, so a distracted take skews the mean.
- **Measured tap lag looks huge:** Bluetooth headphones can add 150–300 ms. That is real audio latency;
  values are clamped to ±500 ms after subtracting input offset.
- **Skipping the audio test:** audio offset stays unchanged; only your manually chosen input offset is
  saved.
- **MIDI pads used for taps:** enable MIDI in the wizard first; each mapped note-on acts as a tap and
  is timestamped from the MIDI event.

## Timing feels offset in Play

- Check the **Chart offset** field in the transport. It shifts the chart relative to the audio in
  ±5 ms steps (clamped ±500 ms at runtime, ±5000 ms in stored charts). Positive values delay the audio
  relative to the chart.
- Verify calibrated values in Telemetry → "Audio offset" and "Input offset". Judging subtracts
  `(inputOffset + audioOffset)` from the press time.
- Speed changes (`0.50×`–`1.25×`) keep the transport anchored at the current song position and re-anchor
  on rate changes; a brief fade avoids clicks. Very slow speeds still use the same ±35/75/120 ms windows
  in chart time (which are more forgiving in wall-clock time at slower speeds).
- Bluetooth audio output latency dominates perceived offset; calibrate with the same headphones/speakers
  you practice with.

## A-B loop behaves unexpectedly

- The loop needs a start (A) and end (B) at least 50 ms apart. "Set A" uses the current song position;
  "Set B" needs B after A. Setting B while the loop is off turns the loop on automatically. Setting a
  new A that lands at or past B clears B.
- Seeking or pressing Play while paused outside the loop range snaps playback to A. Setting a loop
  while playing outside the range re-anchors at A.
- On every wrap the hit detector re-arms notes inside `[A, B)`, resets the active combo (cumulative
  score and counts are kept) and the audio chunks crossfade over ~3.5 ms so there is no click.
- If "Loop is armed" appears, the loop toggle is on but A or B is missing; set both points.

## MIDI file import errors

Supported: Standard MIDI Files Format 0 and 1 with PPQN division and percussion on channel 10
(velocity-0 note-ons count as note-offs). Rejected with readable messages: files under 14 bytes or with
missing/malformed `MThd`/`MTrk` chunks, Format 2, SMPTE time division, invalid VLQ (> 4 bytes),
truncated events, tempo out of range, no mapped percussion notes, more than 50,000 hits, charts longer
than 3600 seconds, or files over 5 MB. Only General MIDI percussion notes map to pads; melodic tracks
are ignored.

## Studio editor quirks

- **Add mode places a note on the wrong pad:** Add mode places notes on whichever lane you click
  (snapped to the current division). Click a pad's name on the left to arm that pad and highlight its
  lane first.
- **Notes rejected on edit:** two notes on the same pad closer than 12 ms, out-of-range times, or
  invalid ids are refused with an inline error and the chart is left untouched.
- **Details form won't apply:** invalid BPM (20–400), beats per bar (1–16), offset (±5000 ms) or empty
  trimmed strings surface the schema message and keep the previous values.
- **Loading audio shortens the chart:** the chart duration follows the decoded audio; notes past the
  new end are removed and the notice reports how many. Export first if you want to keep them.

## Build, install and CI issues

- **`pnpm.ps1 cannot be loaded` on Windows:** PowerShell execution policy blocks the script shim. Use
  `pnpm.cmd` (`pnpm.cmd install`, `pnpm.cmd build`).
- **pnpm build-script approval warnings:** pnpm 10+/12 requires `allowBuilds` in
  `pnpm-workspace.yaml`. The repo already approves `@swc/core`, `esbuild`, `sharp` and
  `unrs-resolver`.
- **`next build` succeeds but Playwright fails to launch Chromium:** install the browser once with
  `pnpm --filter web exec playwright install chromium` (add `--with-deps` on Debian/Ubuntu).
- **Playwright web server port conflict:** Playwright starts `next start -p 3100` and reuses an
  existing server outside CI. Set `VELOKIT_E2E_PORT` to change the port, and run `pnpm build` before
  the e2e suite because it serves the production build.
- **Turbo reports missing outputs:** the schema package emits declaration files into `dist/` and the
  web app into `.next/`; clean `dist/` or `.next/` and rebuild if caching looks stale (`turbo run build
  --force`).

## Still stuck?

Open an issue with browser + version, operating system, steps to reproduce, whether the clock worklet
shows online in Telemetry, whether the page reports cross-origin isolation, and any console output.
Security problems go through [SECURITY.md](../SECURITY.md).
