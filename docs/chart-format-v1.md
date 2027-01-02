# VeloKit Chart Format v1 (`.velokit.json`)

A VeloKit chart is a single JSON document that fully describes one playable piece: metadata, audio
reference, tempo map, kit and MIDI mappings, and a time-ordered list of drum hits. The same contract is
enforced in three places:

- `packages/chart-schema` (TypeScript + Zod) — used by the editor, Play page and storage fallback.
- `crates/velokit-core` (Rust + serde) — the behavioral mirror used natively and through the
  `crates/velokit-dsp` WASM exports (`validate_chart_json`, `parse_chart_json`, `midi_to_chart_json`).
- `Storage.ts` — every persisted custom chart is validated through the Zod schema before saving;
  `WasmVeloKitStorage` runs the identical validation in Rust when the WASM package is present.

File extension: `.velokit.json`. Encoding: UTF-8 JSON. Export is canonical: keys in schema order, notes
sorted, two-space indentation, trailing newline (`chartToJson`).

## 1. Top-level object

All objects are **strict**: unknown keys are rejected. All numbers must be finite (no `NaN`/`Infinity`).

| Field | Type | Constraints |
| --- | --- | --- |
| `schemaVersion` | integer | Must be `1` |
| `id` | string | 1–128 chars, pattern `^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$` |
| `title` | string | Trimmed, 1–160 chars |
| `artist` | string | Trimmed, 1–160 chars |
| `license` | string | Trimmed, 1–120 chars (free text, e.g. `CC0-1.0`) |
| `difficulty` | string | `beginner` \| `intermediate` \| `advanced` |
| `audio` | object | See below |
| `tempo` | object | See below |
| `kitMapping` | object | Exactly the ten pad ids, each mapped to a 1–64 char string |
| `midiMapping` | object | Keys are integer strings `"0"`–`"127"`, values are pad ids |
| `notes` | array | 0–50,000 notes, sorted canonically on export |

## 2. Pad ids (canonical)

| Pad id | Label | Short | Group | GM note (default map) |
| --- | --- | --- | --- | --- |
| `kick` | Kick | KICK | low | 36 |
| `snare` | Snare | SNARE | backbeat | 38 |
| `hihat_closed` | Closed Hi-Hat | CH | hihat | 42 |
| `hihat_open` | Open Hi-Hat | OH | hihat | 46 |
| `tom_high` | High Tom | T1 | tom | 48, 50 |
| `tom_mid` | Mid Tom | T2 | tom | 45, 47 |
| `tom_floor` | Floor Tom | FT | tom | 41, 43 |
| `crash_left` | Left Crash | CR-L | cymbal | 49 |
| `crash_right` | Right Crash | CR-R | cymbal | 57 |
| `ride` | Ride | RIDE | cymbal | 51 |

These ids are stable and appear in URL parameters, storage, WASM and MIDI mappings. Renaming or adding
a pad requires a new `schemaVersion`.

## 3. `audio`

| Field | Type | Constraints |
| --- | --- | --- |
| `mode` | string | `synth` \| `local` \| `url` |
| `url` | string (optional) | Valid URL, ≤ 2048 chars. **Required** when `mode` is `url`; ignored/omitted otherwise |
| `durationSec` | number | `0.5`–`3600` seconds |
| `offsetMs` | number | `-5000`–`5000` ms |

- `synth` — no audio file; the built-in `DrumSynth` voices play guide hits and the metronome clicks
  provide the pulse. Starter grooves use this mode.
- `local` — refers to an audio file the user loaded from disk in this browser. The file bytes are never
  stored in the chart or in `localStorage`; when the chart is reopened the user is asked to supply the
  same file again.
- `url` — an explicit remote or same-origin audio URL supplied by the chart author. The Play page
  fetches it with CORS and decodes it locally. VeloKit never discovers or scrapes URLs.

`offsetMs` is the chart offset: chart time `t` maps to audio position `t − offsetMs / 1000` seconds. Use
it for lead-in silence or to line up a recording whose first downbeat is not at its start. The Play
page's "Chart offset" control edits this value at runtime (sending the change to
`AudioEngine.setChartOffsetSec`); use "Apply details" in Studio to change the stored chart value.

## 4. `tempo`

| Field | Type | Constraints |
| --- | --- | --- |
| `bpm` | number | `20`–`400` |
| `timeSignature` | tuple `[number, number]` | Beats per bar `1`–`16`; beat unit one of `1, 2, 4, 8, 16, 32` |
| `beats` | array | 0–4096 tempo changes `{ "timeSec", "bpm" }` |

Each tempo change has `timeSec` in `[0, 3600]` (and not beyond `audio.durationSec`) and `bpm` in
`[20, 400]`. Changes must be sorted by `timeSec`. Normalization deduplicates identical timestamps
(last wins) and removes no-op markers equal to the effective tempo. Tempo changes define the beat and
bar grid (`buildBeatGrid`, `getBarIndexAtTime`): beats are quarter-note beats counted from time 0 at
`tempo.bpm`, switching rate at each marker's `timeSec`.

## 5. `kitMapping` and `midiMapping`

`kitMapping` names the drum kit pieces used for each pad (for display and future sample packs):

```json
{
  "kick": "Kick 1",
  "snare": "Snare 1",
  "hihat_closed": "Closed Hi-Hat",
  "hihat_open": "Open Hi-Hat",
  "tom_high": "High Tom",
  "tom_mid": "Mid Tom",
  "tom_floor": "Floor Tom",
  "crash_left": "Crash Left",
  "crash_right": "Crash Right",
  "ride": "Ride 1"
}
```

`midiMapping` maps MIDI note numbers (serialized as decimal strings) to pads. The default General MIDI
percussion map is:

```json
{
  "36": "kick",
  "38": "snare",
  "42": "hihat_closed",
  "46": "hihat_open",
  "48": "tom_high",
  "50": "tom_high",
  "45": "tom_mid",
  "47": "tom_mid",
  "41": "tom_floor",
  "43": "tom_floor",
  "49": "crash_left",
  "57": "crash_right",
  "51": "ride"
}
```

At runtime the player's own mapping (from MIDI Learn, stored in settings) takes precedence over the
chart's `midiMapping`; the chart copy travels with the file so exported charts remain self-describing.

## 6. `notes`

Each note:

| Field | Type | Constraints |
| --- | --- | --- |
| `id` | string | 1–128 chars, same pattern as chart `id`, unique within the chart |
| `timeSec` | number | `0`–`3600`; must not exceed `audio.durationSec` (+1 µs tolerance) |
| `pad` | string | One of the ten pad ids |
| `hand` | string | `L` \| `R` \| `ANY` |
| `velocity` | number | `0`–`1` (normalized hit strength) |
| `accent` | boolean (optional) | Omit for false; rendered larger and brighter on the highway |

Additional semantic rules enforced by the schema:

- **Same-pad spacing:** two notes on the same pad must be at least `0.012` s (12 ms) apart. Stacked
  notes on *different* pads at the same time are allowed and expected (kick + hi-hat + crash).
- **Unique ids:** duplicates are rejected.
- **Canonical order:** notes are exported sorted by `timeSec`, then pad lane index, then `id`.

Note ids must match the normalized pattern; the editor's `createNoteId` produces ids like
`snare-1500` and suffixes duplicates (`snare-1500-1`).

## 7. Complete example

```json
{
  "schemaVersion": 1,
  "id": "example-two-bar-rock",
  "title": "Example Two-Bar Rock",
  "artist": "VeloKit Docs",
  "license": "CC0-1.0",
  "difficulty": "beginner",
  "audio": {
    "mode": "synth",
    "durationSec": 5.6,
    "offsetMs": 0
  },
  "tempo": {
    "bpm": 100,
    "timeSignature": [4, 4],
    "beats": []
  },
  "kitMapping": {
    "kick": "Kick 1",
    "snare": "Snare 1",
    "hihat_closed": "Closed Hi-Hat",
    "hihat_open": "Open Hi-Hat",
    "tom_high": "High Tom",
    "tom_mid": "Mid Tom",
    "tom_floor": "Floor Tom",
    "crash_left": "Crash Left",
    "crash_right": "Crash Right",
    "ride": "Ride 1"
  },
  "midiMapping": {
    "36": "kick",
    "38": "snare",
    "42": "hihat_closed",
    "46": "hihat_open",
    "48": "tom_high",
    "50": "tom_high",
    "45": "tom_mid",
    "47": "tom_mid",
    "41": "tom_floor",
    "43": "tom_floor",
    "49": "crash_left",
    "57": "crash_right",
    "51": "ride"
  },
  "notes": [
    {
      "id": "kick-0",
      "timeSec": 0,
      "pad": "kick",
      "hand": "ANY",
      "velocity": 0.9,
      "accent": true
    },
    {
      "id": "hihat-closed-0",
      "timeSec": 0,
      "pad": "hihat_closed",
      "hand": "R",
      "velocity": 0.7
    },
    {
      "id": "crash-left-0",
      "timeSec": 0,
      "pad": "crash_left",
      "hand": "ANY",
      "velocity": 0.85,
      "accent": true
    },
    {
      "id": "hihat-closed-300",
      "timeSec": 0.3,
      "pad": "hihat_closed",
      "hand": "R",
      "velocity": 0.45
    },
    {
      "id": "snare-600",
      "timeSec": 0.6,
      "pad": "snare",
      "hand": "L",
      "velocity": 0.92,
      "accent": true
    }
  ]
}
```

(5 notes shown for brevity; a real two-bar chart continues to 4.8 s with a trailing 2.6 s of decay.)

## 8. Validation error codes

TypeScript (`validateChart` returns `{ valid, chart, errors, normalized }`, errors carry `code`,
`message`, `path`):

- Structural failures come from Zod (`code` = upper-cased Zod issue code) with the failing `path`.
- `DUPLICATE_NOTE_ID` — repeated `id` in `notes`.
- `NOTE_OVERLAP` — same-pad notes closer than 12 ms; message includes the gap in ms.

Rust (`velokit_core::validators::validate_chart` / WASM `validate_chart_json`) returns the same
`{ valid, chart, errors, normalized }` shape, the same issue ordering and the same messages. Zod
issue codes are upper-cased (`CUSTOM`, `INVALID_ENUM_VALUE`, `INVALID_LITERAL`, `INVALID_STRING`,
`INVALID_TYPE`, `INVALID_UNION`, `TOO_BIG`, `TOO_SMALL`, `UNRECOGNIZED_KEYS`), followed by
`DUPLICATE_NOTE_ID` and `NOTE_OVERLAP` when the schema pass succeeds. Both implementations accept
stacked notes on different pads and reject case-sensitive mismatches in pad ids and modes, and the
`MidiMappingSchema` transform aborts parent refinement when only dirty. Among the cross-field rules
are title/artist/license trimming and length, URL scheme and length ordering, tempo range and
signature checks, tempo-change ordering/bounds, note id uniqueness, note end bounds, per-note
velocity range and same-pad 12 ms overlap.

`parse_chart_json` returns the raw parser-level Zod-ordered issues (lowercase codes, dotted paths,
`(root)` for the root) as `{ ok: true, data: { valid: false, errors: [...] } }` on failure and the
parsed chart on success. Malformed JSON produces `{ "ok": false, "error": { "code":
"INVALID_JSON", ... } }`; invalid charts through `validate_chart_json` return `{ "ok": true,
"data": { "valid": false, "chart": null, "errors": [...], "normalized": false } }`.

## 9. Importing and exporting

- **Export:** every export goes through `normalizeChart` + `chartToJson`, so exported files are always
  canonical and validated. Available from the Play transport ("Export .velokit.json"), the Studio
  header and the timeline editor toolbar.
- **MIDI import:** `/play` → "Import MIDI" parses `.mid`/`.midi` (Format 0/1, PPQN, channel 10) into a
  Chart v1 with `audio.mode: "synth"`, General MIDI mapping, accumulated tempo changes, and the
  default 4/4 signature unless a time-signature meta event is present. The page prefers the Rust
  `midi_to_chart_json` WASM export and falls back to the TypeScript parser. The import is saved as a
  custom chart. Errors (truncated data, invalid VLQ, SMPTE timing, tempo out of range, no percussion
  notes, too many notes, > 1 hour) carry the same typed codes (`TOO_SHORT`, `INVALID_HEADER`, …) and
  messages from both parsers and are reported inline.
- **Storage:** custom charts are kept in `localStorage` under `velokit.state.v1` in a list capped at
  100 entries. Saving is an upsert by `id` and sets `activeChartId`.

## 10. Versioning rules

Adding required fields, changing pad ids, altering existing field semantics or loosening constraints
in an incompatible way requires `schemaVersion: 2` plus a migration. Additive optional fields with
ignored defaults are still discouraged because `.strict()` would reject them on older readers;
introduce them alongside a version bump and update the Rust mirror, Zod schema, MIDI importers and
fixtures together.
