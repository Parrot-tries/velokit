# VeloKit Architecture

This document describes how VeloKit is put together: the monorepo boundaries, the audio and timing
model, rendering strategy, persistence, MIDI, the auto-chart pipeline and the build chain.

## 1. Monorepo at a glance

```
packages/chart-schema   Pure TypeScript contract: types, Zod schema, validators, timing math,
                        starter grooves, schema tests. Consumed as source via transpilePackages.
crates/velokit-core     Rust domain core and single source of truth: schema, JS numeric
                        compatibility, timing, judging, song parts, coach, starter grooves,
                        storage, Standard MIDI File import, count-in, MIDI bridge, auto-chart
                        post-processing and the Dettato model glue.
crates/velokit-dsp      Thin native/WASM boundary: re-exports velokit-core, adds JSON-envelope
                        wasm-bindgen exports and the browser storage adapter.
tools/parity            esbuild harness that bundles live TypeScript modules and writes oracle
                        fixtures consumed by the Rust parity tests and WASM tests.
apps/web                Next.js 16 App Router client. All audio, rendering, storage, modals,
                        editor, worker and routes live here.
```

Tooling: pnpm workspaces + Turborepo (`build`, `typecheck`, `test`, `dev` tasks), strict TypeScript
(`strict`, `noUncheckedIndexedAccess`, `noImplicitOverride`, `noFallthroughCasesInSwitch`), Vitest for
unit tests, Playwright (Chromium) for end-to-end tests, Cargo workspace for Rust.

The web app renders five static routes: `/`, `/start`, `/play`, `/studio`, `/calibrate`. The desktop
shell opens `/start` by default (`VELOKIT_START_URL` overrides it). There are no API routes and no
server-side data. `next.config.ts` sets `transpilePackages: ["@velokit/chart-schema"]` and applies
security headers (plus optional COOP/COEP when `VELOKIT_ENABLE_SAB=1`).

## 2. Chart contract (`packages/chart-schema`)

`types.ts` defines the canonical pad ids (`kick`, `snare`, `hihat_closed`, `hihat_open`, `tom_high`,
`tom_mid`, `tom_floor`, `crash_left`, `crash_right`, `ride`), the pad registry (label, short label,
GM note, colour, glow, lane index), defaults for kit/MIDI/key bindings, and the `VeloKitChart` type.

`schema.ts` is the Zod boundary: `.strict()` objects everywhere, finite-number bounds, normalized id
pattern `^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$`, note times within `[0, audio.durationSec]`, tempo
changes sorted and within duration, per-pad minimum gap `MIN_SAME_PAD_GAP_SEC = 0.012` s, unique note
ids, `audio.url` required when `audio.mode === "url"`. Limits: BPM `20..400`, duration `0.5..3600` s,
up to `50_000` notes, `4096` tempo changes.

`validators.ts` provides:

- `normalizeChart` / `validateChart` / `chartToJson` — validation, canonical sorting of notes
  (time, then lane, then id), tempo-map cleanup, canonical export.
- Beat/time conversions across tempo changes: `secondsToBeat`, `beatToSeconds`, `getBpmAtTime`,
  `buildBeatGrid`, `buildTimelineGrid`, `getBarIndexAtTime`, `getBarBounds`, `countBars`.
- Editing helpers: `snapTimeToGrid`, `stepTimeByGrid`, `createNoteId`, `filterChartByPad`,
  `estimateChartDuration`, `findOverlaps`, `findDuplicateNoteIds`.

`fixtures/starter-grooves.ts` builds four CC0 grooves programmatically (`pocket-backbeat` 92 BPM,
`ghost-note-funk` 104 BPM, `linear-fill-study` 116 BPM, `half-time-shuffle` 84 BPM) with synth audio
mode, so they need no audio files.

## 3. Audio engine (`apps/web/src/audio`)

### 3.1 Topology

```
DrumSynth (livePad bus) ──► liveBus ─┐
scheduleBus (clicks + guide hits) ───┼─► masterGain (0.8) ─► limiter ─► ClockEngineProcessor ─► destination
AudioBufferSourceNode chunks ────────┘   (threshold −8 dB, knee 4,    ├─ SAB telemetry (isolated)
                                          ratio 12, 1 ms attack)      └─ MessagePort telemetry (fallback)
```

`ensureAudioReady()` lazily creates the `AudioContext` (`latencyHint: "interactive"`), `masterGain`,
the master limiter, `liveBus`, `scheduleBus` and `DrumSynth`, then loads
`/worklets/clock-engine.worklet.js` through `audioWorklet.addModule` and routes the limiter output
into the clock node. If AudioWorklet is unavailable or fails, or the processor errors later,
`routeMasterOutput` connects the limiter directly to `destination` and the app keeps working without
worklet telemetry.

`DrumSynth` plays a **recorded acoustic drum kit** whenever a decoded sample bank is installed, and
falls back to its procedural acoustic model otherwise. Recorded hits live in
`apps/web/public/drums/acoustic/` (21 stereo MP3s, 192 kbps, 48 kHz, 624 KB total; see `CREDITS.txt`
there for the Re: TUNES CC BY 4.0 attribution). `audio/DrumKitSamples.ts` holds
`ACOUSTIC_KIT_MANIFEST`: per pad, soft and hard velocity layers plus round-robin alternates
(`kick`, `snare`, `hihat_closed`, `hihat_open`, `tom_high/mid/floor`, `crash_left/right`, `ride`).
`loadDrumSampleBank(ctx)` fetches and decodes every file once per `AudioContext` (promise cached in a
`WeakMap`), measures each buffer's peak across channels and stores `scale = peakTarget / peak`.

`AudioEngine.createGraph()` builds the context, master limiter and `DrumSynth` synchronously;
`ensureAudioReady()` then starts `startKitLoad()` without blocking, installs the bank with
`synth.setSampleBank(bank)` and sets `kitReady`. `warmKit()` may be called before any user gesture
(it never calls `resume()`; `decodeAudioData` works on a suspended context) and shares the same
in-flight promise. `play()` awaits `whenKitReady()` after `ensureAudioReady()`, so the first count-in
and guide hit already use recorded samples; if decoding fails the synth fallback plays and
`isKitReady()` stays false. The Play page reports this as recorded / synth fallback in `.kit-status`.

Sample selection in `DrumSynth.trigger`: velocity below `SAMPLE_LAYER_SPLIT = 0.48` uses the soft
layer when present, otherwise the hard layer. Each pad keeps a round-robin cursor; a small
`playbackRate` detune (±0.4% soft, ±0.7% hard) keeps repeats from sounding stamped. Gain is
`sample.scale × layerGain(velocity)` (soft: `velocity / 0.48`; hard:
`0.55 + (velocity − 0.48) / 0.52 × 0.5`), with a 1.5 ms fade-in and a 12 ms fade-out at the sample
tail. Recorded stereo hits keep their kit image through the same `PAD_PLACEMENT` stereo panner and
a light 0.05 room send. `chokeOpenHat` fades both a synth open-hat voice and a recorded
`hihat_open` voice to silence over 22 ms and stops the source 30 ms later; closed/open hat hits call
it first.

The fallback path is the acoustic-model synthesis kit: each of the ten pads layers a tuned membrane
(pitch-dropping sine/triangle modes with soft saturation), a stick or beater transient, and an
instrument-specific noise or metallic body, then pans the voice like a drummer's seat and sends it to
one shared synthesised room impulse per destination. The synth generates three shared buffers per
`AudioContext` (white noise, inharmonic metal cluster, room impulse) and reuses them.
`triggerClick` schedules woodblock-style metronome accents from the procedural path in both modes.

### 3.2 Transport timing model

Let `anchorCtxTime` be the AudioContext time at which chart time equals `anchorSongTime` (and raw
song time equals `anchorRawSong`), and `rate` the playback rate:

```
raw(t)  = anchorSongTime + max(0, t − anchorCtxTime) × rate
song(t) = loop ? loop.startSec + mod(raw(t) − loop.startSec, loopLen) : raw(t)
audioPos(t) = song(t) − chartOffsetSec
```

With no loop and an anchor at zero this is the specified form
`songTime = (currentTime − anchorCtxTime) × playbackRate + chartOffsetSec` where `chartOffsetSec`
is carried by the anchor song position. `setChartOffsetSec` shifts chart time while preserving live
audio position; `setPlaybackRate` re-anchors at the current position (clamped `0.25..2.0`; the UI
offers `0.5..1.25`).

`play()` waits for `ensureAudioReady()` and `whenKitReady()`, picks a start position (loop-normalized
or zero), starts with `START_LEAD_SEC = 0.06` lead, swaps in a fresh schedule bus, schedules the
initial audio chunk and starts a 25 ms scheduler interval. `pause()` cancels transport audio and
stores the position; `stop()` rewinds to zero; `seek()` re-anchors or moves the paused anchor.
Re-anchors use `REANCHOR_LEAD_SEC = 0.035`.

### 3.3 Lookahead scheduling and event synthesis

The scheduler runs inside `AudioEngine`, not inside the worklet: every 25 ms (`tick`) it advances
the event horizon by `EVENT_LOOKAHEAD_SEC = 0.15` s and spawns metronome clicks and guide hits on the
current schedule bus using `ctxTimeForRaw(eventTime)`. In loop mode events inside `[A, B)` are
scheduled for every loop pass. Adding/removing metronome or guide hits affects future events because
`eventEnabled` is checked at spawn time. `Guide hits` plays the chart's pad pattern at reduced gain
(`GUIDE_GAIN = 0.32`), useful for learning a groove. Play keeps guide hits off by default for recorded
audio (`audio.mode !== "synth"`) so synthetic hits are never layered on a song; starter grooves follow
the stored setting.

### 3.4 Count-in

`AudioEngine.setCountInBeats` stores the pre-roll length (default 4, `0` disables). On a fresh
`play()` from the top with a pending count-in, the engine schedules `countInBeats` accented/plain
`triggerClick` events on the schedule bus at `60 / bpm / playbackRate` spacing, sets
`anchorCtxTime = now + START_LEAD_SEC + countInBeats * beatSec`, and emits a `countin` event with the
beats remaining. Because the chart/audio anchors sit after the pre-roll, the first audio chunk and
chart note land exactly when the count-in ends, and the highway clock stays at zero. `isCountingIn()`
makes Play skip hit judging and miss sweeps during the pre-roll. Pausing during the count-in re-arms
it for the next Play; resuming from a pause mid-song or seeking skips it. A re-anchor back to the top
while the count-in is active (for example a speed change or Easy toggle) re-arms the count-in at the
new tempo instead of dropping into the song. The `Count-in` chip under Sound persists the choice in
`localStorage` (`velokit.count-in.v1`).

Buffer audio uses direct `AudioBufferSourceNode` scheduling, not worklet DSP:

- Non-loop: one chunk covers `[anchorSongTime, songDuration)` at the current rate with 3.5 ms linear
  fade-in/out.
- Loop: the initial partial pass covers `[position, B)`; `scheduleLoopAudioPasses` queues full
  `[A, B)` passes up to `AUDIO_LOOKAHEAD_SEC = 0.8` s ahead. Every chunk gets short edge fades so
  starting, wrapping, re-anchoring and stopping never click.
- Mapping from song time to buffer offset subtracts `chartOffsetSec`; late starts are trimmed forward
  rather than played behind time.

Loop wraps are detected in `tick` by comparing the mapped song time to the previous tick; when
`mappedNow` jumps back by more than half the loop length, `{ type: "loop", timeSec, loop }` is emitted.
Playback end in non-loop mode emits `state: paused` then `ended`.

`performanceTimeToContextTime(perfMs)` converts a DOMHighResTimeStamp into AudioContext time;
`performanceTimeToSongTime(perfMs)` maps it through the anchor, rate and loop wrap into chart time.
The play page feeds that value to `HitDetector.press` so the judging formula applies on the chart
timeline regardless of seeks, rate changes or wraps.

### 3.4 Clock worklet and telemetry

`clock-engine.worklet.ts` registers `velokit-clock-engine`. Its `process()` copies input to output
channel by channel while computing peak and RMS, increments `framesProcessed`, and publishes
telemetry. It performs no allocations in the render quantum: typed-array views, the fallback packet
object and counters are pre-created at construction; only primitive writes, `Atomics` and copying
happen per block.

SharedArrayBuffer layout (64 bytes, from `workletProtocol.ts`):

| Byte offset | Type | Meaning |
| --- | --- | --- |
| 0 | Int32 | Seqlock sequence (odd while writing) |
| 4 | Float32 | Output peak (linear) |
| 8 | Float32 | Output RMS (linear) |
| 12 | Int32 | Reserved |
| 16 | Int32 | Sample rate (written once by the main thread) |
| 20–31 | — | Padding |
| 32 | BigInt64 | Total frames processed (`Atomics.store` / `Atomics.load`) |

The worklet increments the sequence before and after writing peak/RMS/frames. The main thread reads
the sequence, copies values, re-reads the sequence and accepts the snapshot only when both reads are
even and equal (`getTelemetry`). This yields a lock-free consistent snapshot.

When the page is not cross-origin isolated, `SharedArrayBuffer` is unavailable or construction fails,
`init` carries `sab: null`; the worklet then posts a reused `{ type: "telemetry", frames, peak, rms,
sampleRate }` packet every `reportIntervalBlocks = 12` quanta (about 32 ms at 48 kHz / 128 frames)
through its MessagePort. `EngineTelemetry.clockSource` reports `"sab"`, `"message"` or `"none"` so the
telemetry drawer shows which path is live.

The engine estimates clock drift in `sampleClockDrift`: it keeps up to four seconds of `(performance.now(),
ctx.currentTime)` samples while playing and reports `(Δctx − Δwall) / Δwall` in ppm once 0.75 s of
history exists. `sampleQuantumUs = 1_000_000 / sampleRate`. `setMidiJitter` stores the MIDI bridge's
current delivery-lag standard deviation for display.

## 4. Judging (`apps/web/src/engine/HitDetector.ts`)

`HitDetector` is deterministic and clock-injected: it never reads `performance.now()` or the
AudioContext. Callers supply chart-timeline timestamps.

- **Effective press:** `effectivePressSec = pressCtxTimeSec − (inputOffsetMs + audioOffsetMs) / 1000`.
- **Delta:** `deltaMs = (effectivePressSec − note.timeSec) × 1000`.
- **Windows:** `|deltaMs| ≤ 35` Perfect, `≤ 75` Great, `≤ 120` Good, otherwise Miss. A press can only
  match a pending note on the same pad inside 120 ms; the nearest candidate wins, ties break toward the
  earlier note. Unmatched presses increment `strayPresses` and emit a stray event.
- **Auto-miss:** `advance(songTimeSec)` marks pending notes missed once `songTime > note.timeSec + 0.12`
  (called from the page's animation-frame loop while playing).
- **Scoring:** points 1000 / 750 / 400 / 0; weighted accuracy uses 1.0 / 0.75 / 0.4 / 0 with weights
  divided by judged notes. Combo increments on hits, resets on misses.
- **Telemetry aggregates:** average delta (hits only), rushing average (`delta < 0`), dragging average
  (`delta > 0`), bias label thresholds at ±8 ms (`rushing` / `dragging` / `on-time` / `no-hits`),
  per-pad hit/miss/grade/average statistics and per-bar accuracy buckets using the chart tempo map.
- **Loop re-arm:** `resetRange(startSec, endSec)` re-arms every note inside the range, skips pending
  notes before it and resets the active combo while keeping cumulative counters. `resetAt(t)` resets
  everything and skips notes more than 120 ms before the start position. `loadChart` swaps charts.
- Events are emitted synchronously to subscribers with the fresh summary. `createEmptySummary` supports
  the idle UI state.

Helpers `gradeForDelta`, `effectivePressTime`, `timingDeltaMs`, `TIMING_WINDOWS` are exported and
covered by unit tests.

## 5. Rendering strategy

### 5.1 Canvas highway (`HighwayCanvas.tsx`)

A single `<canvas>` sized to its wrapper by `ResizeObserver` (DPR capped at 2). One
`requestAnimationFrame` loop clears, draws lane backgrounds, bar/beat gridlines, the visible note
window, hit line, receptors, transient hit/miss pulses and the lane legend. Props are mirrored into
refs; the render loop reads `getSongTime()` each frame, so re-rendering React never happens per frame.
Notes are sorted, so visible notes and gridlines are found by binary search. A 2.5 s base lookahead
scales with practice speed (clamped 1.25–3.2 s). Hit/miss effects are pushed imperatively via
`HighwayHandle.pulse(pad, grade, deltaMs)` and fade over 460 ms; pulses are bounded to 40. Reduced
motion shortens pulses to static flashes without expanding rings or floating labels. Downbeat labels
include a `m:ss` timestamp (`BAR 4 · 0:10 · 92 BPM`).

### 5.2 Strum view (`StrumCanvas.tsx`)

The default Play lane. `buildStrumGroups(notes)` in `lib/songParts.ts` merges notes within
`STRUM_MERGE_SEC = 0.048` s into one chord block and records its lead pad and accent. Blocks fall on a
single wide lane; each block lists its drums (`KICK + CLOSED HI-HAT`) and key hint, with a colour
strip per drum and a brighter glow on the next block. A left ruler labels every beat with `m:ss` and
every downbeat with `BAR n`; a `NEXT` chip counts down to the next block. `StrumCanvas` exposes the
same `HighwayHandle` (`pulse`, `clearPulses`) as `HighwayCanvas`.

Density: each block measures its pixel gap to the neighbouring blocks
(`deltaSec × hitLineY / lookaheadSec`). When the smaller gap is under 46 px (chords) or 38 px (single
hits), the block collapses into a slim rounded bar (height `clamp(gap × 0.52, 7, 24)`) with the lead
colour gradient and one coloured dot per drum instead of full text. This keeps 16th-note runs and tom
fills from stacking on small screens.

Input: in Strum view, Space (instead of the kick key) and pointer-down on the canvas are the one-key
control. When the engine is stopped or paused they call `togglePlay` (plain `togglePlayRef`, so
Space resumes too); during the count-in `handleStrum` returns early; while playing they call
`handleStrum`, which finds the nearest block within `STRUM_WINDOW_SEC = 0.12` s of the current song
time (`findStrumGroup`) and fires every note in it through `handlePadPress` (sound + detector
judging). Presses with no block in range are ignored rather than firing a stray drum. Individual pad
keys keep working, and `Highway view` restores the ten-lane canvas.

### 5.3 Coach bar (`lib/coach.ts`, `CoachBar.tsx`)

`buildCoachView(input)` is a pure function over the strum groups, song parts, song time, transport
state and count-in counters. It returns one `CoachView`:
`{ tone, headline, detail, deltaSec, groupIndex, partLabel }`.

- `empty` — chart has no notes.
- `ready` — stopped: "Press Space or Enter to start", first block named, count-in note.
- `countin` — playing during lead-in: "Count-in · N of 4" plus the first block.
- `paused` — "Paused" with the next block and timestamp.
- `waiting` — next block more than `STRUM_WINDOW_SEC` away: "Next: <drums>" and a live countdown.
- `now` — next block is within ±120 ms: "STRUM NOW — press Space or tap the lane".
- `done` — playing past the last block.

`CoachBar` mirrors its props into a ref, runs its own `requestAnimationFrame` loop, builds the view
and writes `textContent` / `data-tone` directly to DOM refs. It only touches the DOM when the
`tone|headline|detail|partLabel|groupIndex` key changes, and updates the countdown every frame. Only
the headline has `aria-live="polite"`; the countdown is `aria-hidden`. The part chip comes from
`findPartAt(parts, time)` (`Part 1 · Bars 1–4 · Opening groove`).

### 5.4 Song map (`lib/songParts.ts`, `SongPartsPanel.tsx`)

`buildSongParts(chart)` groups bars into parts (4 bars up to 16 total bars, 8 bars up to 48, then
about twelve parts for longer songs, capped at 64 bars per part). Notes within 1 µs of a bar boundary
belong to the part that starts on that bar. Each part carries `startSec`, `endSec`, `startBar`,
`endBar`, a role (`Opening groove`, `Main groove`, `Variation`, `Tom fill`, `Ending`) and one row per
drum: hit count plus one `stepsPerBar`-step string per bar (`x` hit, `X` accent, `.` rest) at
`stepsPerBar = timeSignature[0] × 4` (16th notes in 4/4). `SongPartsPanel` renders cards with
timestamps, roles, drum rows with coloured cells and a **Loop this part** button; `handlePlayPart`
sets the A-B loop to the part, seeks to its start and starts playback. The Play screen tracks the
active part from the transport clock and highlights it.

### 5.5 SVG kit (`DrumKitSvg.tsx`)

A hand-built 720×500 SVG kit with gradients, filters and ten hit zones (kick, snare, closed and open
hi-hat, three toms, two crashes, ride). Each pad is a focusable `role="button"` with pointer and
keyboard handlers. Recoil and glow run through the Web Animations API on the pad group and its glow
ellipse (`DrumKitHandle.pulse(pad, judgment, hand)`); the open hi-hat top cymbal translates 14 px when
opened. The sticking badge updates only when a hit occurs. Reduced motion skips animations while
still updating the badge and visuals.

### 5.6 Transport, HUD and telemetry

`TransportBar` is a controlled component with a local `showMore` flag. The always-visible row holds
play/pause (Enter), stop, the time readout, the speed select (labelled `× speed (Easy)` /
`× speed (Normal)` at the preset values) and a **More controls** button (`aria-expanded`,
`aria-controls="transport-more"`). The secondary groups — A-B loop, chart offset, Sound
(metronome/guide/count-in/load audio/import MIDI) and Tools (calibrate/MIDI Learn/telemetry/export)
— plus the loop hint and `.transport-grid` are only rendered while `showMore` is true. When folded,
a one-line `.transport-simple-hint` explains where they live. The time readout is a `<span>` whose
`textContent` is written directly from the animation-frame loop; React never re-renders for the
clock.

On the play page, React state changes only on discrete events: engine state/seek/loop/ended events,
detector judgments, settings edits, modal flags and file load results. The HUD shows three cells
(combo with max/stray, accuracy with judged count, score with P/G/OK/M counts) from
`DetectorSummary`; timing bias and the ±35/75/120 ms window note live in a **More stats** `<details>`
below the transport. `TelemetryPanel` polls `engine.getTelemetry()` at 4 Hz only while the drawer is
open.

## 6. Pages and shareable state

- `/play` resolves its chart from URL parameters (`groove` or `custom`), then storage's
  `activeChartId`, then the default starter groove. `speed`, `loop`, `a`, `b` and `pad` restore
  practice speed, A-B loop state and the active pad-focus filter. `view=highway` selects the ten-lane
  highway (default is strum; `view=strum` forces it). The chosen view persists in
  `localStorage["velokit.view-mode.v1"]`. Every change writes back through `history.replaceState`,
  and "Copy share link" copies the current URL. A pad-focus filter uses `filterChartByPad` to produce
  the practiced chart while keeping the full chart for export. Play also warms the recorded drum kit
  on mount, reports its state with the CC BY credit in `.kit-status`, and renders the Song map below
  the kit.
- `/start` leads with four **Pick a groove** cards generated from `STARTER_GROOVES` and
  `STARTER_GROOVE_BLURBS`: level (`Start here` / `Next step` / `Stretch`), BPM, Easy-mode duration
  (`audio.durationSec / 0.65`, rounded) and blurb, with `Play easy` (`/play?easy=1&groove=<id>`) and
  `Normal speed` links.
- `/studio` hosts local audio decoding, the timeline editor, the experimental auto-chart worker and
  the saved-chart library. Starting from a starter groove creates a remix copy with a fresh id so the
  CC0 original stays untouched.
- `/calibrate` mounts the same `CalibrationModal` (`variant="page"`) used as a modal in `/play`.
- `/` is a static server component presenting the starter grooves and tooling.

### 6.1 Calibration wizard

`CalibrationModal` schedules triangle clicks on its own `AudioContext`: two warm-up beats, twelve
target taps and six tail beats at 0.6 s spacing (100 BPM). Taps can come from Space, the Tap button,
or any Web MIDI pad while the MIDI bridge is enabled. Each tap's AudioContext timestamp is matched to
the nearest click within 250 ms; out-of-order or duplicate taps are ignored. The result is the trimmed
mean (dropping fastest and slowest taps) of the deltas. The wizard then lets the user set input offset
and recommends `audioOffsetMs = round(trimmedMean − inputOffsetMs)`, clamped to ±500 ms. Applying saves
offsets and samples through `VeloKitStorage.saveCalibration`; the play page feeds them into the engine
and detector immediately.

## 7. Persistence (`apps/web/src/engine/Storage.ts`)

`VeloKitStorage` wraps a `StorageLike` (defaults to `window.localStorage`, memory fallback in SSR or
sandboxed contexts) under `STORAGE_KEY = "velokit.state.v1"`.

Stored shape (`StorageStateV1`): `version: 1`, `settings` (audio/input offsets, keybinds, MIDI mapping,
MIDI velocity scale, metronome, guide), `calibration` (offsets, samples with ISO timestamps,
`updatedAt`), `customCharts` (max 100), `history` (max 100 practice sessions, newest first),
`activeChartId`. Every load passes through `StorageStateSchema` (`.strict()` Zod). Invalid or
unparseable payloads fall back to defaults rather than throwing.

Legacy migration: if v1 is absent and any of `velokit:v0:state`, `velokit:v0:settings` or
`velokit:v0:charts` exist, they are merged, migrated (`audioMs`/`inputMs`, `midiMap`, `velocity`,
charts, history), persisted as v1 and the legacy keys are removed. `migrateStoredState` and
`migrateV0State` are exported for tests. `exportStateJson` / `importStateJson` provide backup/restore.

Practice sessions are saved when playback stops or ends if at least one note was judged, recording
score, accuracy, counts, combo, bias averages, stray presses, speed and timestamps. Writes are
best-effort during practice so a full quota never interrupts playing.

The same state machine is implemented in `crates/velokit-core/src/storage.rs` and exposed to the
browser by `WasmVeloKitStorage` (`crates/velokit-dsp/src/wasm_storage.rs`) with `getItem`/`setItem`/
`removeItem` callbacks. `WasmStorageAdapter` (`apps/web/src/wasm/velokitCore.ts`) mirrors the
`VeloKitStorage` API, returning the same values and reconstructing errors with their original name,
message and Zod issues. `wasmStorage.test.ts` replays all generated storage scenarios through the
WASM adapter and checks the backing store byte for byte against the TypeScript class.

## 8. MIDI (`apps/web/src/engine/MidiBridge.ts`)

`MidiBridge` lazily requests `navigator.requestMIDIAccess({ sysex: false })` from a user gesture,
enumerates inputs, tracks hot-plug via `onstatechange`, and filters by selected device id. Incoming
note-on messages (velocity > 0, all channels) resolve to pads through the active mapping. Velocity is
`raw / 127 × velocityScale`, clamped to 1. Delivery lag is `performance.now() − event.timeStamp`
(sanitized to 0..250 ms) and the standard deviation of the last 24 lags is exposed as `jitterMs`.
Learning mode redirects the next note-on to an assignment callback instead of a pad event. A bounded
12-entry monitor records note-on, note-off and control-change messages.

The bridge resolves event timestamps to AudioContext time through a clock provider registered by the
play page (`ctx.currentTime + (perf − performance.now()) / 1000`). When no device or permission exists,
`MidiBridgeState` reports `unsupported`, `denied`, `idle` or `requesting` with a readable error; the
calibration wizard and MIDI Learn modal show these inline and keyboard control stays fully usable.

## 9. MIDI file import

Two independent parsers implement the same rules:

- `apps/web/src/engine/midiFile.ts` (pure TypeScript, offline fallback used by `/play`)
- `crates/velokit-core/src/midi_file.rs` (Rust, re-exported by `velokit-dsp`, exposed through
  `midi_to_chart_json`)

They parse Standard MIDI Files Format 0/1 (Format 2 rejected), PPQN timing (SMPTE rejected), running
status, VLQ deltas, tempo meta events (with accumulation across tempo changes), time signatures and
channel-10 note-ons; velocity-0 note-ons count as note-offs. Notes map to pads through the General
MIDI percussion map, same-tick collisions are resolved deterministically, duration is the last hit
plus a trailing tail, and the result is validated against the Chart v1 contract. Errors carry typed
codes (`MidiImportError`) such as `TRUNCATED`, `INVALID_VLQ`, `TEMPO_RANGE`, `NO_PERCUSSION`,
`TOO_MANY_NOTES`; the WASM envelope carries the same code and message, and
`importMidiWithWasm` rethrows a typed `MidiImportError`. `/play` calls `preloadVelokitCore()` and
prefers the Rust parser, falling back to the TypeScript parser only when the WASM package is absent.
Imported charts are saved to local storage as custom charts. The parity suite
(`crates/velokit-core/tests/midi_parity.rs`) and `wasmCore.test.ts` pin all generated cases across the
native and WASM boundaries.

## 10. Auto-chart pipeline

The worker (`apps/web/src/workers/autoChart.worker.ts`) accepts `{ type: "analyze", requestId,
samples, sampleRate, bpm, stepsPerBeat, sensitivity, minGapSec }`. The Studio reuses one worker
between runs so the model stays warm in memory.

### 10.1 Dettato drum model (primary)

1. The worker dynamically imports `/ort/ort.wasm.bundle.min.mjs` (ONNX Runtime Web 1.31.1), fetches
   `/models/dettato-drums.onnx` (47.6 MB, Apache-2.0) and creates one `InferenceSession`. It uses up
   to 4 WASM threads when the page is cross-origin isolated (the desktop shell sets COOP/COEP) and
   one thread otherwise.
2. `resampleAudio` (`apps/web/src/engine/drumModel.ts`) band-limits and resamples audio with a
   24-tap polyphase windowed-sinc filter (cutoff follows the lower Nyquist so 48→16 kHz does not
   alias the 7.8–20 kHz band the model reads). Resampling runs per window from the source samples,
   never on the whole song at once, so memory stays flat on 4–5 minute tracks.
3. The song is split into windows: up to 28 s long, kept region 24 s with 2 s context on each side,
   the final window slid back so the whole recording is covered. Each window is resampled to 44.1 kHz
   and 16 kHz and runs the model with `audio44`, `audio16` and
   `frames = min(len16 // 160, (len44 - 1) // 441 + 1)`; outputs are `router` plus `kit`/`kit_vel`
   and `drum`/`vel` at 50 fps over 61 GM keys (27..87). `router < 0.5` uses the drum-kit head;
   `router >= 0.5` uses the averaged orchestral `drum`/`vel` head instead of skipping the window.
4. `pickDrumModelHits` peak-picks each key (local maximum in ±3 frames, activation ≥
   `0.5 / sensitivity` clamped to 0.15–0.95), maps GM keys to VeloKit pads (`gmDrumToPad`: 35/36 kick;
   37–40 snare; 42/44 closed hat; 46 open hat; 41/43 floor tom; 45/47 mid tom; 48/50 high tom; 49/57
   crash left; 52/55 crash right; 51/53/59 ride; other GM keys ignored) and non-maximum-suppresses
   per pad so keys like 38 and 40 collapse into one hit. Velocity = `0.3 + 0.7 × kit_vel`.
   When the WASM package exposes `pick_drum_model_hits_json`, the worker routes this step through
   `velokit_core::drum_model::pick_drum_model_hits` and falls back to the TypeScript mirror otherwise.
5. Hits are clipped to each window's kept region, merged across seams with a per-pad strength NMS at
   `minGapSec`, and closed/open hi-hat hits within 35 ms collapse to the stronger one
   (`collapseHiHatConflicts`). Tempo is estimated from the hit pulse train (10 ms bins, harmonic
   autocorrelation 68–186 BPM, parabolic refinement) unless the user supplied BPM. Phase-aligned
   grid snapping runs only when `stepsPerBeat > 0`; it is off by default. When hits replace the chart
   and the Tempo field was left at `0` (estimate), Studio applies the reported `estimatedBpm` to
   `chart.tempo.bpm` through `withEstimatedTempo` before saving, so Play's beat grid, count-in and
   metronome follow the song instead of the blank template's 100 BPM. A BPM typed into Tempo is
   kept as entered.
6. Result: `engine: "model"`, `analyzedSec` = full song duration, `hopSize: 20` (ms). The worker
   reports progress per window. When `finalize_model_hits_json` is present, the cross-window
   suppression, hi-hat conflict collapse, tempo/downbeat estimation, phase quantization and result assembly run
   in `velokit_core::auto_chart::finalize_model_analysis` and the worker decodes the returned result
   envelope; the TypeScript path remains the offline mirror. If the ORT module, model fetch or
   session fails, the worker falls through to the WASM detector and then the TypeScript mirror below.
7. Saved-chart marker: when model hits are applied (`markModelAutoChart`), localStorage records
   `velokit:auto-chart-model:<chartId> = 1`. On a Studio link import, a saved chart with that
   marker reopens from cache as before; a saved chart without it (created by the old flux
   detector) is rebuilt from the cached audio with the model, keeping title/artist and chart id,
   then saved over the old entry. Manual edits stay because re-import preserves marked charts.
8. Desktop origin stability: `apps/desktop/main.cjs` probes a fixed range from port 47321 and
   uses the first free port, falling back to an ephemeral port only if the range is busy. This
   keeps localStorage and IndexedDB (which are keyed by origin, port included) readable on the
   next launch.

### 10.2 Fallback detectors

The worker tries `/wasm/velokit_dsp.js` and calls `detect_onsets_params_json` with the sanitized
`(sensitivity, minGapSec)` from the request, falling back to the four-argument `detect_onsets_json`
on older packages. If the WASM package is missing or returns an error envelope, it runs the
pure-TypeScript FFT mirror:

1. Frame size 1024 (2048 if sample rate ≥ 64 kHz), hop = frame/4, Hann window.
2. Radix-2 FFT per frame; magnitude spectrum.
3. Log-magnitude spectral flux (positive differences of `ln(1 + mag)`) summed globally and across five
   bands: 30–160 Hz, 160–400 Hz, 400–2500 Hz, 2500–6000 Hz, 6000–16000 Hz. Band flux is normalized by
   the number of bins in the band.
4. Peak picking: local maxima above a global noise floor (3.5% of peak flux divided by sensitivity),
   above `median × 1.75 / sensitivity + noiseFloor`, with a minimum spacing (`minGapSec`, default
   60 ms); within a gap the stronger peak wins.
5. Percussion gate (same constants in Rust and TypeScript): a peak is kept when its spectral flatness
   over 30–16000 Hz is at least `0.06 / sqrt(sensitivity)`, the maximum flatness 50–75 ms later is
   also at least that threshold, and the high-band (2.5–16 kHz) to mid-band (0.4–2.5 kHz) energy
   ratio 40 ms later is at least `0.12`. Tonal onsets from piano, plucked strings and voices fail
   these checks. A second branch accepts an isolated, click-less kick when low-band flux dominates
   by 0.8× and exceeds `0.15 / sensitivity`, the low-band level jumps 1.8× over the preceding 30 ms
   and falls to 45% or less 100 ms later.
6. Each band's flux is divided by its 90th percentile across the kept peaks before classification.
7. Velocity from peak strength relative to the 95th percentile; strength normalized to the global peak.
8. Pad guess from normalized band weights, choosing among kick, snare, closed hi-hat, tom_high,
   tom_mid, tom_floor (cymbals other than closed hi-hat are never guessed).
9. Optional tempo estimation (autocorrelation of the flux envelope, 60–180 BPM lags, Gaussian prior
   around 118 BPM) when `bpm = 0`.
10. Optional quantization to `stepsPerBeat` grid slots (`0` disables), keeping the strongest onset per
    `(slot, pad)`.

The Rust fallback applies its own phase quantization when `stepsPerBeat > 0`; the worker no longer
quantizes WASM output a second time. The Rust core also owns request sanitization, window planning,
cross-window suppression, model finalization and the worker pipeline's result decoding
(`crates/velokit-core/src/auto_chart.rs`), all pinned by `auto_chart_parity.rs` against fixtures from
the live worker. The worker posts bounded progress updates and finishes with
`{ type: "result", result }` where `result.experimental === true` and `result.warning` carries the
explicit approximate-transcription notice. `/studio` decodes files locally with `OfflineAudioContext`
(48 kHz working rate for analysis), sends the full decoded mono buffer (no 180 s cap), extracts up to
90 waveform peaks per second (capped at 4096 buckets) for the timeline strip, shows the warning
before and after running, and requires the user to apply hits explicitly. On apply, notes are clamped
to the chart duration, same-pad collisions within 12 ms are skipped, and the result goes through
`validateChart`. The Rust and TypeScript fallback detectors share frame/hop rules, bands and
classification weights, and the Rust tests pin synthetic-hit detection behaviour. `drumModel.test.ts`
pins resampling, GM mapping, NMS and tempo estimation.

## 11. Rendering the timeline (`ChartTimelineEditor.tsx`)

The editor renders a left column of ten pad labels (click a label to arm Add mode for that pad) and a
horizontally scrollable canvas area: a waveform strip on its own canvas, a bar-number ruler, and
absolutely positioned gridlines and note buttons. Zoom is 40–320 px/s; snap divisions are 1/4, 1/8,
1/16, 1/32, 1/8T and 1/16T; grid density is bounded at 6000 lines and thins automatically at low zoom.
Every mutation builds a candidate chart and runs `validateChart`; invalid edits surface an inline
error and leave state untouched. Selecting a note exposes pad, sticking, time (with grid nudge
buttons and ←/→ keys), velocity, accent and delete (Delete/Backspace).

## 12. Rust crates (`crates/velokit-core`, `crates/velokit-dsp`)

`velokit-core` owns the domain logic. Modules:

- `schema.rs` — serde mirror of the Chart v1 types, pad registry defaults, limits and default
  mappings.
- `jsnum.rs` — JavaScript-compatible `Math.round`, `toFixed` and JSON number formatting/parsing
  (`serde_json` runs with `preserve_order` and `float_roundtrip`).
- `validate.rs` / `validators.rs` — Zod-compatible parsing and ordered issue generation
  (structural, semantic, overlap and duplicate rules), normalization (`normalize_chart`, beat map),
  `validate_chart` returning the full `ValidationResult { valid, chart, errors, normalized }`,
  chart JSON serialization, beat/time conversion, snapping, beat grid and timeline grid.
- `starter.rs` — the four starter groove fixtures, cloning and blurb lookup.
- `hit_detector.rs` — judging windows, stray presses, auto-miss, loop re-arm, summaries and bias.
- `song_parts.rs` — strum grouping, bar-aligned parts, per-drum step grids.
- `coach.rs` — chord naming, active-block index, part chips, Coach states.
- `midi_file.rs` — SMF 0/1 parser and `import_midi` returning `Result<Chart, MidiImportError>` with
  typed codes and messages.
- `midi_bridge.rs` — MIDI note/velocity normalization, mapping resolution, lag/jitter statistics,
  learning mode and bounded monitor.
- `storage.rs` — `StorageStateV1`, defaults, v0 migration, `VeloKitStorage` over a `KeyValueStorage`
  trait with injectable clock, custom charts, history and export/import.
- `count_in.rs` — count-in scheduling and beat alignment helpers.
- `drum_model.rs` — GM-key-to-pad mapping, velocity mapping, per-key peak picking, per-pad NMS and
  hi-hat conflict collapse.
- `auto_chart_post.rs` — onset merge, phase quantization, beat grid / downbeat alignment, tempo
  application, model markers and tempo estimation helpers.
- `auto_chart.rs` — request sanitization, fallback spectral-flux detector (Hann STFT, band flux,
  adaptive peaks, flatness percussion gate, classification, tempo estimation, quantization), model
  window planning, cross-window suppression, model finalization, WASM result decoding and worker
  pipeline messages.

Each module has a generated TypeScript-oracle fixture suite under `crates/velokit-core/tests/`
(`parity.rs`, `domain_parity.rs`, `model_parity.rs`, `midi_parity.rs`, `count_in_midi_parity.rs`,
`storage_parity.rs`, `auto_chart_parity.rs`), produced by the harness in `tools/parity/`.

`velokit-dsp` re-exports `velokit_core` and is the boundary:

- `wasm.rs` — `#[wasm_bindgen]` exports returning JSON `{ok, data}` / `{ok:false, error}` envelopes:
  `validate_chart_json` (full `ValidationResult`), `parse_chart_json` (Zod-ordered parse issues),
  `midi_to_chart_json` (typed error code and message), `detect_onsets_json`,
  `detect_onsets_params_json`, `pick_drum_model_hits_json`, `finalize_model_hits_json`. Invalid
  arguments produce structured errors (`INVALID_SAMPLE_RATE`, `EMPTY_AUDIO`, `INVALID_BPM`, …)
  rather than panics.
- `wasm_storage.rs` (wasm32 only) — `WasmVeloKitStorage`, a `#[wasm_bindgen]` stateful wrapper around
  `VeloKitStorage` using JS storage callbacks and a clock callback.
- `apps/web/src/wasm/velokitCore.ts` — typed loader (`loadVelokitCore` / `preloadVelokitCore`),
  envelope unwrapping, `WasmStorageAdapter`, `validateChartWithWasm`, `parseChartWithWasm` and
  `importMidiWithWasm` (rethrows `MidiImportError`).

The crates forbid `unwrap()` on parsing paths, compile clean under
`cargo clippy --workspace --all-targets -- -D warnings`, and are formatted with `cargo fmt`.

## 13. Build and asset pipeline

- `apps/web/scripts/build-worklets.mjs` bundles the worklet with esbuild (IIFE, ES2022, browser
  platform) into `public/worklets/clock-engine.worklet.js`; it runs on `predev` and `prebuild`.
- `packages/chart-schema` builds declaration-only output into `dist/` with `tsc -p tsconfig.build.json`.
- `pnpm wasm:build` runs `scripts/build-wasm.mjs`: it uses `wasm-pack build crates/velokit-dsp
  --target web --out-dir pkg --release` when `wasm-pack` is on PATH, otherwise
  `cargo build -p velokit-dsp --target wasm32-unknown-unknown --release` plus
  `wasm-bindgen --target web --out-dir crates/velokit-dsp/pkg`; it then runs
  `scripts/copy-wasm.mjs`, which copies `pkg/` into `apps/web/public/wasm/`. Both output
  directories are git-ignored.
- `next.config.ts` adds COOP/COEP/CORP only when `VELOKIT_ENABLE_SAB=1`; always sends `nosniff`,
  referrer policy, `X-Frame-Options: SAMEORIGIN` and a permissions policy that allows MIDI for self
  and disables microphone, camera and geolocation. Worklet files are revalidated; WASM files are
  cached immutably.
- Turborepo orders builds (`^build`) and caches outputs (`.next/**`, `dist/**`).

## 14. Testing map

| Layer | Location | Covers |
| --- | --- | --- |
| Schema/timing | `packages/chart-schema/src/__tests__/schema.test.ts` | Zod validation, normalization, overlaps, beat/time conversions, grid snapping, starter grooves, serialization, filtering, note ids |
| Judging | `apps/web/src/__tests__/HitDetector.test.ts` | Formula, window boundaries, stray presses, auto-miss, loop re-arm, summaries, bias |
| Drum kit | `apps/web/src/__tests__/DrumSynth.test.ts` | Recorded sample bank: velocity layers, round robin, gain scaling, fallback for pads without samples, recorded open-hat choke; procedural fallback: layered pad voices, distinct voicings, saturation and panning, tail lengths, shared buffers, silent/invalid triggers, metronome click |
| Song parts | `apps/web/src/__tests__/songParts.test.ts` | `m:ss` formatting, strum grouping and snap lookup, bar-aligned part split, timestamped boundaries, per-drum step grids, note coverage across all starter grooves, tom-fill roles |
| Coach | `apps/web/src/__tests__/coach.test.ts` | Chord naming, active-block index, part chips, ready/count-in/waiting/now/paused/done/empty Coach states |
| Storage | `apps/web/src/__tests__/Storage.test.ts` | Defaults, validation, v0 migration, calibration, settings, charts, history limits, backup round-trip |
| WASM clients | `apps/web/src/__tests__/wasmCore.test.ts`, `wasmStorage.test.ts` | Full validation/MIDI fixture parity through the WASM boundary, typed MIDI errors, storage scenario replay with byte-identical backing store and reconstructed errors |
| Rust core parity | `crates/velokit-core/tests/*.rs` | Generated TypeScript-oracle fixtures for schema/validation, JS numerics, timing, judging, song parts, coach, starter grooves, MIDI import, MIDI bridge, storage migrations/scenarios, count-in, drum model, auto-chart post and auto-chart worker pipeline |
| Rust DSP | `crates/velokit-dsp/tests/dsp_tests.rs` | Schema serde round-trips, shared-core validation and MIDI behavior, onset detection on synthetic audio, quantization, WASM JSON envelopes |
| Parity harness | `tools/parity/` | esbuild bundles of live TS modules used to generate and re-check fixtures for the Rust suites and WASM adapters |
| Browser | `apps/web/e2e/*.spec.ts` | Landing, play URL state, keyboard trigger, telemetry drawer, studio timeline + save, calibration wizard save, live playback + worklet telemetry + A-B loop wrap, local WAV decode + worker fallback + apply hits, strum view + recorded kit status/credit, Song map parts/grids, Space strum scoring, part looping + `view=highway` state |

## 15. Known limits and residual risks

- Audio requires a user gesture to unlock; browsers differ in how strictly they enforce this after a
  fresh AudioContext. `warmKit()` deliberately creates the context and decodes samples without
  calling `resume()`; the first Play resumes it.
- The recorded kit is 21 MP3s fetched at start-up (about 624 KB from the local server). Hits played
  before decoding finishes use the procedural fallback; the Play screen switches to recorded samples
  as soon as `setSampleBank` runs. A decode failure leaves the fallback active and labels it in
  `.kit-status`.
- The kit ships no dynamic-microphone multi-mic channels; each MP3 is the kit's stereo mix. Velocity
  response uses two layers and round robin rather than continuous sampling.
- Web MIDI is not exposed by Firefox and depends on version/permission in Safari.
- `SharedArrayBuffer` telemetry requires COOP/COEP (`VELOKIT_ENABLE_SAB=1`); the default deployment
  runs on the MessagePort fallback.
- Auto-chart accuracy depends on a mono mixdown: stereo-only percussion and phase-cancelled mono
  content can vanish. The Dettato model folds GM keys into 10 VeloKit pads (crash left/right share
  one cymbal class) and can miss ghost notes, double-trigger dense hi-hats or split drum hits. The
  spectral-flux fallbacks are much rougher and are only used when the model files cannot load.
- Local audio buffers are not persisted; saved charts that reference local files ask for the file
  again on reload.
- Clock drift is estimated from `performance.now()` vs. `currentTime` over a four-second window and is
  informational, not used to correct scheduling.
