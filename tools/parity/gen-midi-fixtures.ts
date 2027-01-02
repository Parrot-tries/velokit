// Generates MIDI import parity fixtures from the live TypeScript implementation.
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseMidiFile } from "@/engine/midiFile";

const here = path.dirname(fileURLToPath(import.meta.url));
const outDir = path.resolve(here, "..", "fixtures");
mkdirSync(outDir, { recursive: true });

class Writer {
  bytes: number[] = [];
  u8(...values: number[]) {
    for (const value of values) this.bytes.push(value & 0xff);
    return this;
  }
  u16(value: number) {
    return this.u8((value >> 8) & 0xff, value & 0xff);
  }
  u32(value: number) {
    return this.u8(
      (value >>> 24) & 0xff,
      (value >>> 16) & 0xff,
      (value >>> 8) & 0xff,
      value & 0xff,
    );
  }
  ascii(text: string) {
    for (let i = 0; i < text.length; i += 1) this.bytes.push(text.charCodeAt(i));
    return this;
  }
}

function vlq(value: number): number[] {
  const out = [value & 0x7f];
  let rest = Math.floor(value / 128);
  while (rest > 0) {
    out.unshift((rest & 0x7f) | 0x80);
    rest = Math.floor(rest / 128);
  }
  return out;
}

type Ev = { delta?: number; raw: number[] };

const ev = (delta: number, ...raw: number[]): Ev => ({ delta, raw });
const meta = (type: number, payload: number[]): number[] => [
  0xff,
  type,
  ...vlq(payload.length),
  ...payload,
];
const tempoEv = (us: number): number[] => [
  0xff,
  0x51,
  0x03,
  (us >> 16) & 0xff,
  (us >> 8) & 0xff,
  us & 0xff,
];
const timeSigEv = (num: number, den: number, extra: number[] = [24, 8]): number[] => [
  0xff,
  0x58,
  ...vlq(2 + extra.length),
  num,
  den,
  ...extra,
];
const eot = (): number[] => [0xff, 0x2f, 0x00];

function track(events: Ev[]): number[] {
  const w = new Writer();
  for (const event of events) {
    w.u8(...vlq(event.delta ?? 0), ...event.raw);
  }
  return w.bytes;
}

function chunk(id: string, data: number[]): number[] {
  const w = new Writer();
  w.ascii(id).u32(data.length);
  for (const byte of data) w.bytes.push(byte & 0xff);
  return w.bytes;
}

function file(
  format: number,
  division: number,
  tracks: number[][],
  trackCount = tracks.length,
): number[] {
  const w = new Writer();
  w.ascii("MThd").u32(6).u16(format).u16(trackCount).u16(division);
  for (const t of tracks) for (const byte of chunk("MTrk", t)) w.bytes.push(byte);
  return w.bytes;
}

const noteOn = (ch: number, note: number, vel: number) => [0x90 | ch, note, vel];
const noteOff = (ch: number, note: number, vel = 0) => [0x80 | ch, note, vel];

function hex(bytes: number[]): string {
  return bytes.map((b) => b.toString(16).padStart(2, "0")).join("");
}

const cases: Array<{ name: string; title: string; bytes: number[] }> = [];
const add = (name: string, bytes: number[], title = "Test Song") =>
  cases.push({ name, title, bytes });

// 1. Basic format-0 groove with running status, velocities and accents.
{
  const t = track([
    ev(0, ...tempoEv(500000)),
    ev(0, ...timeSigEv(4, 2, [24, 8, 0, 0])),
    ev(0, ...noteOn(9, 36, 127)),
    ev(120, ...noteOff(9, 36)),
    ev(0, 38, 111), // running status would collide with note-off; skip
  ]);
  // Rebuild explicitly without accidental running status for the first pass.
  const t1 = track([
    ev(0, ...tempoEv(500000)),
    ev(0, ...timeSigEv(4, 2)),
    ev(0, ...noteOn(9, 36, 127)),
    ev(120, ...noteOff(9, 36)),
    ev(0, ...noteOn(9, 38, 111)),
    ev(120, ...noteOff(9, 38)),
    ev(0, ...noteOn(9, 42, 64)),
    ev(120, ...noteOff(9, 42)),
    ev(0, ...noteOn(9, 46, 112)),
    ev(120, ...noteOff(9, 46)),
    ev(0, ...noteOn(9, 36, 0)), // velocity zero == note-off, no active note
    ev(0, ...eot()),
  ]);
  add("basic-format0", file(0, 480, [t1]));
  void t;
}

// 2. Format 1: tempo/time-signature track plus two percussion tracks, running status,
// FIFO note queues, unmatched note-off, leftover active notes.
{
  const conductor = track([
    ev(0, ...tempoEv(500000)),
    ev(0, ...timeSigEv(3, 3)),
    ev(480, ...tempoEv(400000)),
    ev(480, ...tempoEv(400000)), // same BPM diff us? 400000 -> 150 bpm
    ev(0, ...eot()),
  ]);
  const drumsA = track([
    ev(0, ...noteOn(9, 36, 100)),
    ev(0, ...noteOn(9, 36, 80)), // two note-ons same note
    ev(10, ...noteOff(9, 36)), // closes first
    ev(0, ...noteOff(9, 99)), // unmatched off
    ev(110, ...noteOff(9, 36)), // closes second
    ev(0, ...noteOn(9, 38, 120)),
    ev(0, 0x99, 38, 90), // running-status style on same tick, still active? different note
    ev(0, ...noteOff(9, 38)),
    ev(0, ...eot()),
  ]);
  const drumsB = track([
    ev(0, ...tempoEv(600000)), // later track wins at tick 0
    ev(0, ...noteOn(9, 51, 70)),
    ev(480, ...noteOff(9, 51)),
    ev(0, ...noteOn(9, 42, 90)),
    ev(0, ...eot()), // leftover active hi-hat flushed
  ]);
  add("format1-multitrack", file(1, 480, [conductor, drumsA, drumsB]));
}

// 3. Running status and channel-1 filtering.
{
  const t = track([
    ev(0, 0x99, 36, 100), // note-on ch10 kick
    ev(120, 36, 0), // running status note-on vel 0 -> off kick
    ev(0, 0x99, 38, 90), // snare on
    ev(120, 38, 0), // snare off
    ev(0, 0x90, 36, 100), // channel 1 kick ignored
    ev(120, 36, 0),
    ev(0, 0x99, 42, 60),
    ev(120, 0x89, 42, 0), // explicit note-off
    ev(0, ...eot()),
  ]);
  add("running-status", file(0, 480, [t]));
}

// 4. Same-pad gap filtering and unmapped notes.
{
  const events: Ev[] = [ev(0, ...tempoEv(500000))];
  // 480 ticks per quarter, 120bpm => 1 tick = 1.041666.. ms. 11 ticks = 11.458ms (<12), 12 ticks=12.5ms.
  events.push(ev(0, ...noteOn(9, 36, 100)), ev(0, ...noteOff(9, 36)));
  events.push(ev(11, ...noteOn(9, 36, 110)), ev(0, ...noteOff(9, 36))); // dropped
  events.push(ev(1, ...noteOn(9, 36, 120)), ev(0, ...noteOff(9, 36))); // 12 ticks after first accepted
  events.push(ev(12, ...noteOn(9, 36, 80)), ev(0, ...noteOff(9, 36))); // exactly 12.5ms accepted
  events.push(ev(0, ...noteOn(9, 37, 100)), ev(0, ...noteOff(9, 37))); // side stick unmapped
  events.push(ev(0, ...noteOn(1, 36, 100)), ev(0, ...noteOff(1, 36))); // channel 1
  events.push(ev(0, ...noteOn(9, 48, 70)), ev(0, ...noteOff(9, 48)));
  events.push(ev(0, ...noteOn(9, 57, 120)), ev(0, ...noteOff(9, 57)));
  events.push(ev(0, ...noteOn(9, 41, 50)), ev(0, ...noteOff(9, 41)));
  events.push(ev(0, ...noteOn(9, 43, 55)), ev(0, ...noteOff(9, 43)));
  events.push(ev(0, ...noteOn(9, 45, 65)), ev(0, ...noteOff(9, 45)));
  events.push(ev(0, ...noteOn(9, 47, 75)), ev(0, ...noteOff(9, 47)));
  events.push(ev(0, ...noteOn(9, 50, 85)), ev(0, ...noteOff(9, 50)));
  events.push(ev(0, ...noteOn(9, 46, 95)), ev(0, ...noteOff(9, 46)));
  events.push(ev(0, ...noteOn(9, 49, 105)), ev(0, ...noteOff(9, 49)));
  events.push(ev(0, ...eot()));
  add("gap-filter-and-mapping", file(0, 480, [track(events)]));
}

// 5. Tempo ramps and time signatures, notes after tempo changes.
{
  const t = track([
    ev(0, ...timeSigEv(6, 3)),
    ev(0, ...timeSigEv(5, 2)), // second at same tick ignored after stable sort
    ev(0, ...tempoEv(600000)), // 100 bpm
    ev(0, ...noteOn(9, 36, 100)),
    ev(240, ...noteOff(9, 36)), // at 100 bpm: 0.5 beat * 0.6 = 0.3s
    ev(0, ...tempoEv(300000)), // 200 bpm at tick 240
    ev(240, ...noteOn(9, 38, 100)),
    ev(240, ...noteOff(9, 38)),
    ev(0, ...tempoEv(600000)), // 100 bpm at tick 720
    ev(240, ...noteOn(9, 42, 100)),
    ev(240, ...noteOff(9, 42)),
    ev(0, ...tempoEv(600000)), // duplicate BPM no-op beat
    ev(480, ...noteOn(9, 46, 100)),
    ev(480, ...noteOff(9, 46)),
    ev(0, ...eot()),
  ]);
  add("tempo-ramp", file(0, 480, [t]));
}

// 6. Tempo at tick 0 and multiple tempo values same tick across tracks.
{
  const a = track([ev(0, ...tempoEv(500000)), ev(480, ...tempoEv(250000)), ev(0, ...eot())]);
  const b = track([
    ev(0, ...tempoEv(750000)),
    ev(0, ...tempoEv(600000)), // later event in same track
    ev(0, ...noteOn(9, 36, 100)),
    ev(480, ...noteOff(9, 36)),
    ev(0, ...noteOn(9, 38, 100)),
    ev(480, ...noteOff(9, 38)),
    ev(0, ...eot()),
  ]);
  const c = track([ev(0, ...tempoEv(400000)), ev(0, ...eot())]); // last track wins at tick 0
  add("tempo-zero-tick", file(1, 480, [a, b, c]));
}

// 7. Title variants.
{
  const mk = () =>
    track([ev(0, ...noteOn(9, 36, 90)), ev(480, ...noteOff(9, 36)), ev(0, ...eot())]);
  add("title-spaces", file(0, 480, [mk()]), "   Smells Like Teen Spirit!   ");
  add("title-empty", file(0, 480, [mk()]), "     ");
  add("title-unicode", file(0, 480, [mk()]), "Café — 日本語 — Ünïcode Mixed 123");
  add(
    "title-long-slug",
    file(0, 480, [mk()]),
    "A".repeat(40) + "   " + "b".repeat(30) + "! " + "c".repeat(100) + "-tail",
  );
  add("title-punct", file(0, 480, [mk()]), "---!!!---");
}

// 8. Long-but-valid title truncation at 160 code units after trim.
add(
  "title-160",
  file(0, 480, [track([ev(0, ...noteOn(9, 36, 90)), ev(480, ...noteOff(9, 36)), ev(0, ...eot())])]),
  "  " + "Z".repeat(170) + "  ",
);

// 9. Short duration floor: last note near zero => 2s minimum.
add(
  "duration-floor",
  file(0, 480, [track([ev(0, ...noteOn(9, 36, 90)), ev(1, ...noteOff(9, 36)), ev(0, ...eot())])]),
);

// 10. Error cases.
add("too-short", [0x4d, 0x54, 0x68]);

{
  const bytes = file(0, 480, [
    track([ev(0, ...noteOn(9, 36, 90)), ev(480, ...noteOff(9, 36)), ev(0, ...eot())]),
  ]);
  const badMagic = [...bytes];
  badMagic[0] = 0x58;
  add("bad-magic", badMagic);

  const shortHeaderLen = [...bytes];
  shortHeaderLen[7] = 5;
  add("header-len-short", shortHeaderLen);

  const longHeader = [...bytes];
  longHeader[7] = 200;
  add("header-past-end", longHeader);
}

add("bad-format-2", file(2, 480, [track([ev(0, ...eot())])]));
add("division-zero", file(0, 0, [track([ev(0, ...eot())])]));
add("division-smpte", file(0, 0x8000 | 500, [track([ev(0, ...eot())])]));
add("zero-tracks", file(0, 480, [], 0));

{
  const bytes = file(0, 480, [track([ev(0, ...eot())])]);
  add("missing-mtrk", [...hdr(480, 1), 0x4a, 0x55, 0x4e, 0x4b, 0x00, 0x00, 0x00, 0x00]);
  // Corrupt track id
  const badId = [...bytes];
  badId[14] = 0x58;
  add("bad-track-id", badId);
  // Missing track length: truncate after id
  add("missing-track-len", bytes.slice(0, 18));
  // Track extends past file
  const hugeLen = [...bytes];
  hugeLen[18] = 0;
  hugeLen[19] = 0;
  hugeLen[20] = 0;
  hugeLen[21] = 100;
  add("track-past-file", hugeLen);
}

function hdr(division: number, count = 1): number[] {
  const w = new Writer();
  w.ascii("MThd").u32(6).u16(0).u16(count).u16(division);
  return w.bytes;
}
function rawTrack(data: number[]): number[] {
  return chunk("MTrk", data);
}
function withRawTrack(division: number, data: number[], count = 1): number[] {
  return [...hdr(division, count), ...rawTrack(data)];
}

add("truncated-inside-vlq", withRawTrack(480, [0x81]));
add("truncated-before-status", withRawTrack(480, [0x00]));
add("vlq-five-bytes", withRawTrack(480, [0x81, 0x80, 0x80, 0x80, 0x00, 0xff, 0x2f, 0x00]));
add("truncated-meta-type", withRawTrack(480, [0x00, 0xff]));
add("truncated-meta-length", withRawTrack(480, [0x00, 0xff, 0x51, 0x81]));
add("truncated-meta-payload", withRawTrack(480, [0x00, 0xff, 0x51, 0x03, 0x07, 0xa1]));
add(
  "tempo-len-invalid",
  withRawTrack(480, [0x00, 0xff, 0x51, 0x02, 0x07, 0xa1, 0x20, 0x00, 0xff, 0x2f, 0x00]),
);
add(
  "tempo-zero",
  withRawTrack(480, [0x00, 0xff, 0x51, 0x03, 0x00, 0x00, 0x00, 0x00, 0xff, 0x2f, 0x00]),
);
add("truncated-channel-data", withRawTrack(480, [0x00, 0x99, 0x24]));
add("invalid-data-byte", withRawTrack(480, [0x00, 0x99, 0x24, 0x90, 0x00, 0xff, 0x2f, 0x00]));
add("data-without-running-status", withRawTrack(480, [0x00, 0x24, 0x64, 0x00, 0xff, 0x2f, 0x00]));
add("unsupported-status", withRawTrack(480, [0x00, 0xf1, 0x00, 0xff, 0x2f, 0x00]));
add("sys-ex-truncated", withRawTrack(480, [0x00, 0xf0, 0x0a, 0x7e, 0x00, 0xff, 0x2f, 0x00]));
add(
  "sys-ex-complete",
  withRawTrack(
    480,
    [
      0x00, 0xf0, 0x03, 0x7e, 0x00, 0xf7, 0x00, 0x99, 0x24, 0x64, 0x83, 0x60, 0x89, 0x24, 0x00,
      0x00, 0xff, 0x2f, 0x00,
    ],
  ),
);
add(
  "tempo-initial-too-fast",
  withRawTrack(480, [
    0x00,
    ...tempoEv(100000),
    0x00,
    ...noteOn(9, 36, 90),
    0x83,
    0x60,
    ...noteOff(9, 36),
    0x00,
    ...eot(),
  ]),
);
add(
  "tempo-initial-too-slow",
  withRawTrack(480, [
    0x00,
    ...tempoEv(6_000_000),
    0x00,
    ...noteOn(9, 36, 90),
    0x83,
    0x60,
    ...noteOff(9, 36),
    0x00,
    ...eot(),
  ]),
);
add(
  "tempo-later-too-fast",
  withRawTrack(480, [
    0x00,
    ...tempoEv(500000),
    0x00,
    ...noteOn(9, 36, 90),
    0x83,
    0x60,
    ...noteOff(9, 36),
    0x00,
    ...tempoEv(100000),
    0x00,
    ...noteOn(9, 38, 90),
    0x83,
    0x60,
    ...noteOff(9, 38),
    0x00,
    ...eot(),
  ]),
);
add(
  "tempo-later-inside-duration",
  withRawTrack(480, [
    0x00,
    ...tempoEv(500000),
    0x00,
    ...noteOn(9, 36, 90),
    0x60,
    ...noteOff(9, 36),
    0x00,
    ...tempoEv(100000), // at tick 96=0.1s, inside 2s duration => error
    0x00,
    ...eot(),
  ]),
);
add(
  "tempo-later-beyond-duration-ignored",
  withRawTrack(480, [
    0x00,
    ...tempoEv(500000),
    0x00,
    ...noteOn(9, 36, 90),
    0x60,
    ...noteOff(9, 36),
    ...vlq(2600),
    ...tempoEv(100000), // 2.708s, past the 2.6s duration => ignored
    0x00,
    ...eot(),
  ]),
);
add(
  "no-percussion",
  withRawTrack(480, [
    0x00,
    ...noteOn(0, 36, 100),
    0x83,
    0x60,
    ...noteOff(0, 36),
    0x00,
    ...noteOn(9, 37, 100),
    0x00,
    ...noteOff(9, 37),
    0x00,
    ...eot(),
  ]),
);
add(
  "too-long",
  withRawTrack(1, [
    0x00,
    ...tempoEv(3_000_000), // 20 BPM = 3s per quarter, division 1
    0x00,
    ...noteOn(9, 36, 100),
    ...vlq(1200),
    ...noteOff(9, 36), // 1200 quarters * 3s = 3600s, plus 2.5 trailing
    0x00,
    ...eot(),
  ]),
);

// 11. TOO_MANY_NOTES: 50001 accepted kick hits above the same-pad gap.
{
  const events: Ev[] = [];
  for (let i = 0; i < 50_001; i += 1) {
    events.push(ev(i === 0 ? 0 : 20, ...noteOn(9, 36, 100)), ev(0, ...noteOff(9, 36)));
  }
  events.push(ev(0, ...eot()));
  add("too-many-notes", file(0, 480, [track(events)]));
}

// 12. Exactly 50000 notes succeeds (boundary).
{
  const events: Ev[] = [ev(0, ...tempoEv(500000))];
  for (let i = 0; i < 50_000; i += 1) {
    events.push(ev(i === 0 ? 0 : 20, ...noteOn(9, 36, 100)), ev(0, ...noteOff(9, 36)));
  }
  events.push(ev(0, ...eot()));
  add("fifty-thousand-notes", file(0, 480, [track(events)]));
}

// 13. Unclosed track with leftover active note and note ordering at equal tick.
{
  const a = track([
    ev(0, ...noteOn(9, 36, 90)),
    ev(0, ...noteOn(9, 38, 92)),
    ev(480, ...noteOn(9, 42, 94)),
    ev(480, ...noteOn(9, 36, 96)),
    ev(0, ...eot()),
  ]);
  const b = track([ev(0, ...noteOn(9, 51, 100)), ev(0, ...noteOff(9, 51)), ev(0, ...eot())]);
  add("leftover-and-order", file(1, 480, [a, b]));
}

// 14. Time signature quirks: invalid ones ignored, short payload, unknown meta and sysex.
{
  const t = track([
    ev(0, ...meta(0x01, [0x41, 0x42])),
    ev(0, ...meta(0x58, [0x04])), // short payload -> denominator 0 -> ignored
    ev(0, ...timeSigEv(17, 2)), // numerator out of range
    ev(0, ...timeSigEv(4, 6)), // power > 5 -> denominator 0
    ev(0, ...timeSigEv(7, 3)), // valid 7/8
    ev(0, ...meta(0x00, [0, 1])),
    ev(0, ...noteOn(9, 36, 100)),
    ev(480, ...noteOff(9, 36)),
    ev(0, ...eot()),
  ]);
  add("time-signature-quirks", file(0, 480, [t]));
}

// 15. All velocity rounding probes and accents.
{
  const events: Ev[] = [ev(0, ...tempoEv(500000))];
  for (let vel = 1; vel <= 127; vel += 1) {
    events.push(ev(vel === 1 ? 0 : 48, ...noteOn(9, 51, vel)), ev(0, ...noteOff(9, 51)));
  }
  events.push(ev(0, ...eot()));
  add("velocity-rounding", file(0, 480, [track(events)]));
}

const results = cases.map((testCase) => {
  const bytes = new Uint8Array(testCase.bytes);
  try {
    const chart = parseMidiFile(bytes, testCase.title);
    return {
      name: testCase.name,
      title: testCase.title,
      hex: hex(testCase.bytes),
      expected: { ok: true, chart },
    };
  } catch (error) {
    const err = error as { code?: string; message?: string; name?: string };
    return {
      name: testCase.name,
      title: testCase.title,
      hex: hex(testCase.bytes),
      expected: {
        ok: false,
        code: err.code ?? null,
        message: err.message ?? String(error),
        name: err.name ?? null,
      },
    };
  }
});

writeFileSync(path.join(outDir, "midi_import.json"), JSON.stringify({ cases: results }));
console.log(`Wrote ${results.length} MIDI cases`);
