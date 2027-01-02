// Generates Chart v1 parity fixtures straight from the live TypeScript implementation.
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  ChartSchema,
  DEFAULT_KIT_MAPPING,
  DEFAULT_MIDI_MAPPING,
  STARTER_GROOVES,
  STARTER_GROOVE_BLURBS,
  beatToSeconds,
  buildBeatGrid,
  buildTimelineGrid,
  chartToJson,
  createNoteId,
  estimateChartDuration,
  findOverlaps,
  getBarBounds,
  getBarIndexAtTime,
  getBpmAtTime,
  getStarterGroove,
  normalizeBeatMap,
  normalizeChart,
  secondsToBeat,
  snapBeatToGrid,
  snapTimeToGrid,
  stepTimeByGrid,
  validateChart,
} from "@velokit/chart-schema";

const here = path.dirname(fileURLToPath(import.meta.url));
const outDir = path.resolve(here, "..", "fixtures");
mkdirSync(outDir, { recursive: true });

const tiny = () => ({
  schemaVersion: 1,
  id: "tiny-chart",
  title: "Tiny",
  artist: "Artist",
  license: "CC0-1.0",
  difficulty: "beginner",
  audio: { mode: "synth", durationSec: 10, offsetMs: 0 },
  tempo: { bpm: 120, timeSignature: [4, 4], beats: [] },
  kitMapping: { ...DEFAULT_KIT_MAPPING },
  midiMapping: { ...DEFAULT_MIDI_MAPPING },
  notes: [
    { id: "n1", timeSec: 0, pad: "kick", hand: "ANY", velocity: 0.5 },
    { id: "n2", timeSec: 1, pad: "snare", hand: "L", velocity: 0.8, accent: true },
  ],
});

const validationCases: Array<{ name: string; input: unknown }> = [];
const addCase = (name: string, mutate: (c: any) => unknown) => {
  const c = tiny();
  const input = mutate(c);
  validationCases.push({ name, input });
};

addCase("base", (c) => c);
addCase("titleSpaces", (c) => {
  c.title = "   ";
  return c;
});
addCase("titleEmpty", (c) => {
  c.title = "";
  return c;
});
addCase("titleTrimLength", (c) => {
  c.title = "  " + "x".repeat(160) + "  ";
  return c;
});
addCase("titleUnknownBoth", (c) => {
  c.zz = 1;
  c.aa = 2;
  c.artist = 5;
  return c;
});
addCase("rootArray", () => []);
addCase("rootNull", () => null);
addCase("rootString", () => "x");
addCase("audioNull", (c) => {
  c.audio = null;
  return c;
});
addCase("audioMissing", (c) => {
  delete c.audio;
  return c;
});
addCase("audioUnknown", (c) => {
  c.audio.zzz = 1;
  return c;
});
addCase("audioUrlInvalid", (c) => {
  c.audio.mode = "url";
  c.audio.url = "not a url";
  return c;
});
addCase("audioUrlEmpty", (c) => {
  c.audio.mode = "url";
  c.audio.url = "";
  return c;
});
addCase("audioUrlRelative", (c) => {
  c.audio.mode = "local";
  c.audio.url = "/foo.ogg";
  return c;
});
addCase("audioUrlNull", (c) => {
  c.audio.url = null;
  return c;
});
addCase("audioUrlLongInvalid", (c) => {
  c.audio.url = "x".repeat(3000);
  return c;
});
addCase("audioUrlTooLongValid", (c) => {
  c.audio.url = "https://e.com/" + "a".repeat(2040);
  return c;
});
addCase("audioDurationSmall", (c) => {
  c.audio.durationSec = 0.1;
  return c;
});
addCase("audioOffset", (c) => {
  c.audio.offsetMs = -5001;
  return c;
});
addCase("audioOffsetStr", (c) => {
  c.audio.offsetMs = "0";
  return c;
});
addCase("tempoNull", (c) => {
  c.tempo = null;
  return c;
});
addCase("tempoBpmStr", (c) => {
  c.tempo.bpm = "120";
  return c;
});
addCase("tempoBpmSmall", (c) => {
  c.tempo.bpm = 10;
  return c;
});
addCase("tempoBpmBig", (c) => {
  c.tempo.bpm = 500;
  return c;
});
addCase("tempoTsShort", (c) => {
  c.tempo.timeSignature = [4];
  return c;
});
addCase("tempoTsLong", (c) => {
  c.tempo.timeSignature = [4, 4, 4];
  return c;
});
addCase("tempoTsBadFirst", (c) => {
  c.tempo.timeSignature = [0, 4];
  return c;
});
addCase("tempoTsFloatFirst", (c) => {
  c.tempo.timeSignature = [4.5, 4];
  return c;
});
addCase("tempoTsFloatSmall", (c) => {
  c.tempo.timeSignature = [0.5, 4];
  return c;
});
addCase("tempoTsStrFirst", (c) => {
  c.tempo.timeSignature = ["4", 4];
  return c;
});
addCase("tempoTsBadSecond", (c) => {
  c.tempo.timeSignature = [4, 3];
  return c;
});
addCase("tempoTsStrSecond", (c) => {
  c.tempo.timeSignature = [4, "4"];
  return c;
});
addCase("tempoTsAllBad", (c) => {
  c.tempo.timeSignature = [0, 3];
  return c;
});
addCase("tempoTsNotArr", (c) => {
  c.tempo.timeSignature = "4/4";
  return c;
});
addCase("tempoOriginNeg", (c) => {
  c.tempo.originSec = -0.1;
  return c;
});
addCase("tempoOriginNull", (c) => {
  c.tempo.originSec = null;
  return c;
});
addCase("tempoOriginStr", (c) => {
  c.tempo.originSec = "1";
  return c;
});
addCase("tempoOriginValid", (c) => {
  c.tempo.originSec = 1.25;
  return c;
});
addCase("tempoUnknown", (c) => {
  c.tempo.foo = 1;
  return c;
});
addCase("beatUnknown", (c) => {
  c.tempo.beats = [{ timeSec: 0, bpm: 120, x: 1 }];
  return c;
});
addCase("beatMissingBpm", (c) => {
  c.tempo.beats = [{ timeSec: 0 }];
  return c;
});
addCase("beatNull", (c) => {
  c.tempo.beats = [null];
  return c;
});
addCase("beatsTooMany", (c) => {
  c.tempo.beats = Array.from({ length: 4097 }, () => ({ timeSec: 0, bpm: 120 }));
  return c;
});
addCase("beatsTooManyBad", (c) => {
  c.tempo.beats = Array.from({ length: 4097 }, (_, i) =>
    i === 0 ? "x" : { timeSec: 0, bpm: 120 },
  );
  return c;
});
addCase("beatsType", (c) => {
  c.tempo.beats = "x";
  return c;
});
addCase("beatsNull", (c) => {
  c.tempo.beats = null;
  return c;
});
addCase("kitUnknown", (c) => {
  c.kitMapping.foo = "x";
  return c;
});
addCase("kitMissing", (c) => {
  delete c.kitMapping.kick;
  return c;
});
addCase("kitEmptyValue", (c) => {
  c.kitMapping.kick = "";
  return c;
});
addCase("kitTooLong", (c) => {
  c.kitMapping.kick = "x".repeat(65);
  return c;
});
addCase("midiBadKeyAlpha", (c) => {
  c.midiMapping = { abc: "kick" };
  return c;
});
addCase("midiBadKeyRange", (c) => {
  c.midiMapping = { "200": "kick" };
  return c;
});
addCase("midiBadKeyLeading", (c) => {
  c.midiMapping = { "007": "kick" };
  return c;
});
addCase("midiBadKey4digit", (c) => {
  c.midiMapping = { "0036": "kick" };
  return c;
});
addCase("midiBadKeyNeg", (c) => {
  c.midiMapping = { "-1": "kick" };
  return c;
});
addCase("midiBadKeyEmpty", (c) => {
  c.midiMapping = { "": "kick" };
  return c;
});
addCase("midiBadKeyFloat", (c) => {
  c.midiMapping = { "1.5": "kick" };
  return c;
});
addCase("midiBadKeyAlphaAndBadVal", (c) => {
  c.midiMapping = { abc: "KICK", "36": "KICK" };
  return c;
});
addCase("midiBadKeysMultiple", (c) => {
  c.midiMapping = { abc: "kick", "200": "kick", def: "kick" };
  return c;
});
addCase("midiNotObj", (c) => {
  c.midiMapping = [];
  return c;
});
addCase("midiNull", (c) => {
  c.midiMapping = null;
  return c;
});
addCase("midiNumericOrder", (c) => {
  c.midiMapping = { "36": "KICK", "05": "KICK", "100": "KICK" };
  return c;
});
addCase("midiNullVal", (c) => {
  c.midiMapping["36"] = null;
  return c;
});
addCase("noteIdEmpty", (c) => {
  c.notes[0].id = "";
  return c;
});
addCase("noteIdBad", (c) => {
  c.notes[0].id = "-abc";
  return c;
});
addCase("noteIdTooLong", (c) => {
  c.notes[0].id = "a".repeat(129);
  return c;
});
addCase("noteIdUnicode", (c) => {
  c.notes[0].id = "é";
  return c;
});
addCase("noteIdBadAndTimeBad", (c) => {
  c.notes[0].id = "!";
  c.notes[0].timeSec = -1;
  return c;
});
addCase("noteVelNeg", (c) => {
  c.notes[0].velocity = -0.5;
  return c;
});
addCase("noteVelBig", (c) => {
  c.notes[0].velocity = 9;
  return c;
});
addCase("noteTimeNeg", (c) => {
  c.notes[0].timeSec = -1;
  return c;
});
addCase("noteTimeTooBig", (c) => {
  c.notes[0].timeSec = 5000;
  return c;
});
addCase("noteHandBad", (c) => {
  c.notes[0].hand = "l";
  return c;
});
addCase("noteHandNull", (c) => {
  c.notes[0].hand = null;
  return c;
});
addCase("notePadNull", (c) => {
  c.notes[0].pad = null;
  return c;
});
addCase("notePadNum", (c) => {
  c.notes[0].pad = 5;
  return c;
});
addCase("notePadBad", (c) => {
  c.notes[0].pad = "Kick";
  return c;
});
addCase("missingVelocity", (c) => {
  delete c.notes[0].velocity;
  return c;
});
addCase("noteAccentBad", (c) => {
  c.notes[0].accent = "yes";
  return c;
});
addCase("noteAccentFalse", (c) => {
  c.notes[0].accent = false;
  return c;
});
addCase("noteExtra", (c) => {
  c.notes[0].zz = 1;
  return c;
});
addCase("noteExtraMany", (c) => {
  c.notes[0].zz = 1;
  c.notes[0].aa = 2;
  return c;
});
addCase("noteNotObj", (c) => {
  c.notes[0] = "x";
  return c;
});
addCase("noteNull", (c) => {
  c.notes[0] = null;
  return c;
});
addCase("notesNotArr", (c) => {
  c.notes = {};
  return c;
});
addCase("difficultyBad", (c) => {
  c.difficulty = "expert";
  return c;
});
addCase("difficultyNull", (c) => {
  c.difficulty = null;
  return c;
});
addCase("schemaVersion2", (c) => {
  c.schemaVersion = 2;
  return c;
});
addCase("schemaVersionStr", (c) => {
  c.schemaVersion = "1";
  return c;
});
addCase("schemaVersionNull", (c) => {
  c.schemaVersion = null;
  return c;
});
addCase("idEmpty", (c) => {
  c.id = "";
  return c;
});
addCase("idBad", (c) => {
  c.id = "bad id";
  return c;
});
addCase("idTooLong", (c) => {
  c.id = "a".repeat(129);
  return c;
});
addCase("idTrim", (c) => {
  c.id = " abc ";
  return c;
});
addCase("audioModeFail", (c) => {
  c.audio.mode = "wav";
  return c;
});
addCase("refineUrlMissing", (c) => {
  c.audio.mode = "url";
  return c;
});
addCase("refineUrlMissingWithTypeBad", (c) => {
  c.audio.mode = "url";
  c.audio.url = 5;
  return c;
});
addCase("refineNoteTimeBoundary", (c) => {
  c.notes[0].timeSec = c.audio.durationSec + 0.000001;
  return c;
});
addCase("refineNoteTimeBoundary2", (c) => {
  c.notes[0].timeSec = c.audio.durationSec + 0.000002;
  return c;
});
addCase("refineBeatsUnsorted", (c) => {
  c.tempo.beats = [
    { timeSec: 2, bpm: 100 },
    { timeSec: 1, bpm: 110 },
  ];
  return c;
});
addCase("refineBeatsAfterDuration", (c) => {
  c.tempo.beats = [{ timeSec: 9999, bpm: 100 }];
  return c;
});
addCase("refineBeatsDuplicateTimes", (c) => {
  c.tempo.beats = [
    { timeSec: 1, bpm: 100 },
    { timeSec: 1, bpm: 110 },
  ];
  return c;
});
addCase("refineBeatsRoundSort", (c) => {
  c.tempo.beats = [
    { timeSec: 1.0000004, bpm: 100 },
    { timeSec: 1.0, bpm: 110 },
  ];
  return c;
});
addCase("refineDuplicateThree", (c) => {
  c.notes = [
    { id: "x", timeSec: 0, pad: "kick", hand: "ANY", velocity: 0.5 },
    { id: "x", timeSec: 1, pad: "kick", hand: "ANY", velocity: 0.5 },
    { id: "x", timeSec: 2, pad: "kick", hand: "ANY", velocity: 0.5 },
  ];
  return c;
});
addCase("refineOverlapTiesSort", (c) => {
  c.notes = [
    { id: "b", timeSec: 0.01, pad: "snare", hand: "ANY", velocity: 0.5 },
    { id: "a", timeSec: 0.005, pad: "snare", hand: "ANY", velocity: 0.5 },
    { id: "c", timeSec: 0.0, pad: "snare", hand: "ANY", velocity: 0.5 },
  ];
  return c;
});
addCase("refineOverlapLaneSort", (c) => {
  c.notes = [
    { id: "b", timeSec: 0.0, pad: "snare", hand: "ANY", velocity: 0.5 },
    { id: "a", timeSec: 0.0, pad: "kick", hand: "ANY", velocity: 0.5 },
    { id: "c", timeSec: 0.005, pad: "snare", hand: "ANY", velocity: 0.5 },
  ];
  return c;
});
addCase("refineOverlapGapFormat", (c) => {
  c.notes = [
    { id: "a", timeSec: 0.0, pad: "snare", hand: "ANY", velocity: 0.5 },
    { id: "b", timeSec: 0.0121, pad: "snare", hand: "ANY", velocity: 0.5 },
  ];
  return c;
});
addCase("refineOverlapGapExactly", (c) => {
  c.notes = [
    { id: "a", timeSec: 0.0, pad: "snare", hand: "ANY", velocity: 0.5 },
    { id: "b", timeSec: 0.012, pad: "snare", hand: "ANY", velocity: 0.5 },
  ];
  return c;
});
addCase("refineOverlapNearly", (c) => {
  c.notes = [
    { id: "a", timeSec: 0.0, pad: "snare", hand: "ANY", velocity: 0.5 },
    { id: "b", timeSec: 0.011999, pad: "snare", hand: "ANY", velocity: 0.5 },
  ];
  return c;
});
addCase("refineOverlapAndTypes", (c) => {
  c.notes = [
    { id: "s1", timeSec: 1.0, pad: "snare", hand: "ANY", velocity: 0.5 },
    { id: "s2", timeSec: 1.01, pad: "snare", hand: "ANY", velocity: 0.5 },
    { id: "s3", timeSec: 1.02, pad: "snare", hand: "ANY", velocity: 9 },
  ];
  return c;
});
addCase("refineOverlapDifferentPads", (c) => {
  c.notes = [
    { id: "a", timeSec: 0.0, pad: "kick", hand: "ANY", velocity: 0.5 },
    { id: "b", timeSec: 0.001, pad: "snare", hand: "ANY", velocity: 0.5 },
  ];
  return c;
});
addCase("trimAndDefaults", (c) => {
  c.title = "  Hi  ";
  c.artist = " A ";
  c.license = " L ";
  return c;
});
addCase("u2028Title", (c) => {
  c.title = "A\u2028B";
  return c;
});
addCase("controlChars", (c) => {
  c.title = "A\u0001B";
  return c;
});
addCase("unicodeTitle", (c) => {
  c.title = "Crème 🥁 日本語";
  return c;
});
addCase("midiLeading", (c) => {
  c.midiMapping = { "007": "kick", "36": "snare" };
  return c;
});
addCase("midiOrderOverwrite", (c) => {
  c.midiMapping = { "07": "kick", "7": "snare" };
  return c;
});
addCase("refineDuplicateAndAbort", (c) => {
  c.notes = [
    { id: "x", timeSec: 0, pad: "kick", hand: "ANY", velocity: 0.5 },
    { id: "x", timeSec: 1, pad: "kick", hand: "ANY", velocity: 0.5 },
  ];
  c.title = "";
  return c;
});
addCase("abortEnumSkipsRefine", (c) => {
  c.notes = [
    { id: "x", timeSec: 0, pad: "kick", hand: "ANY", velocity: 0.5 },
    { id: "x", timeSec: 1, pad: "kick", hand: "ANY", velocity: 0.5 },
  ];
  c.notes[0].hand = "X";
  return c;
});
addCase("dirtyMidiStillRefines", (c) => {
  c.notes = [
    { id: "x", timeSec: 0, pad: "kick", hand: "ANY", velocity: 0.5 },
    { id: "x", timeSec: 1, pad: "kick", hand: "ANY", velocity: 0.5 },
  ];
  c.midiMapping = { "200": "kick" };
  return c;
});

const validation = validationCases.map(({ name, input }) => {
  const result = validateChart(input);
  return { name, input, expected: result };
});
writeFileSync(path.join(outDir, "validation.json"), JSON.stringify({ cases: validation }));

// Starter grooves and canonical JSON output.
const starter = {
  grooves: STARTER_GROOVES,
  blurbs: STARTER_GROOVE_BLURBS,
  json: Object.fromEntries(STARTER_GROOVES.map((g) => [g.id, chartToJson(g)])),
};
writeFileSync(path.join(outDir, "starter.json"), JSON.stringify(starter));

// Normalization/export fixtures.
const normalizationInputs: Array<{ name: string; input: unknown }> = [];
{
  const c: any = tiny();
  c.notes = [...c.notes].reverse();
  normalizationInputs.push({ name: "reverseNotes", input: c });
}
{
  const c: any = tiny();
  c.notes = [
    { id: "z", timeSec: 1, pad: "kick", hand: "ANY", velocity: 0.5 },
    { id: "B", timeSec: 1, pad: "kick", hand: "ANY", velocity: 0.5 },
    { id: "a", timeSec: 1, pad: "kick", hand: "ANY", velocity: 0.5 },
    { id: "A", timeSec: 1, pad: "snare", hand: "ANY", velocity: 0.5 },
    { id: "a-1", timeSec: 1, pad: "snare", hand: "ANY", velocity: 0.5 },
    { id: "a_1", timeSec: 1, pad: "snare", hand: "ANY", velocity: 0.5 },
    { id: "a.1", timeSec: 1, pad: "snare", hand: "ANY", velocity: 0.5 },
    { id: "a:1", timeSec: 1, pad: "snare", hand: "ANY", velocity: 0.5 },
    { id: "a01", timeSec: 1, pad: "snare", hand: "ANY", velocity: 0.5 },
    { id: "a1", timeSec: 1, pad: "snare", hand: "ANY", velocity: 0.5 },
    { id: "a10", timeSec: 1, pad: "snare", hand: "ANY", velocity: 0.5 },
    { id: "a2", timeSec: 1, pad: "snare", hand: "ANY", velocity: 0.5 },
    { id: "aa", timeSec: 1, pad: "snare", hand: "ANY", velocity: 0.5 },
    { id: "aA", timeSec: 1, pad: "snare", hand: "ANY", velocity: 0.5 },
    { id: "Aa", timeSec: 1, pad: "snare", hand: "ANY", velocity: 0.5 },
  ];
  normalizationInputs.push({ name: "tieBreakIds", input: c });
}
{
  const c: any = tiny();
  c.tempo.beats = [
    { timeSec: 4, bpm: 120 },
    { timeSec: 0, bpm: 100 },
    { timeSec: 8, bpm: 120 },
    { timeSec: 8, bpm: 130 },
  ];
  c.tempo.bpm = 100;
  normalizationInputs.push({ name: "normalizeBeats", input: c });
}
{
  const c: any = tiny();
  c.tempo.originSec = 0.75;
  c.tempo.beats = [
    { timeSec: 5.0000004, bpm: 90 },
    { timeSec: 5.0, bpm: 110 },
  ];
  normalizationInputs.push({ name: "roundBeats", input: c });
}
{
  const c: any = tiny();
  c.notes = [
    { id: "x", timeSec: 0, pad: "kick", hand: "ANY", velocity: 0.5 },
    { id: "x", timeSec: 3, pad: "kick", hand: "ANY", velocity: 0.5 },
    { id: "y", timeSec: 2, pad: "kick", hand: "ANY", velocity: 0.5 },
    { id: "y", timeSec: 2.005, pad: "kick", hand: "ANY", velocity: 0.5 },
  ];
  normalizationInputs.push({ name: "dupesAndOverlaps", input: c });
}
const normalization = normalizationInputs.map(({ name, input }) => {
  const validation = validateChart(input);
  let normalized: unknown = null;
  let json: string | null = null;
  let normalizedFlag = false;
  try {
    normalized = normalizeChart(input);
    json = chartToJson(input);
    normalizedFlag = validation.valid;
  } catch {
    normalized = null;
  }
  return { name, input, expected: { validation, normalized, json, normalizedFlag } };
});
writeFileSync(path.join(outDir, "normalization.json"), JSON.stringify({ cases: normalization }));

// Tempo/grid math fixtures.
const tempos = {
  constant: { bpm: 120, timeSignature: [4, 4], beats: [] },
  constant5: { bpm: 100, timeSignature: [5, 4], beats: [] },
  changing: { bpm: 120, timeSignature: [4, 4], beats: [{ timeSec: 4, bpm: 60 }] },
  multi: {
    bpm: 100,
    timeSignature: [3, 4],
    beats: [
      { timeSec: 2, bpm: 140 },
      { timeSec: 5.5, bpm: 80 },
      { timeSec: 9, bpm: 180 },
    ],
  },
  shifted: { bpm: 120, timeSignature: [4, 4], beats: [], originSec: 1.25 },
  shiftedChange: {
    bpm: 120,
    timeSignature: [4, 4],
    beats: [{ timeSec: 5, bpm: 60 }],
    originSec: 1,
  },
  shiftMulti: {
    bpm: 110,
    timeSignature: [6, 8],
    beats: [
      { timeSec: 0.5, bpm: 140 },
      { timeSec: 2, bpm: 90 },
      { timeSec: 6.25, bpm: 150 },
    ],
    originSec: 0.75,
  },
};
const timing: any = { tempos, conversions: [], grids: [], timeline: [], bars: [], snaps: [] };
const probes = [-1, -0.5, 0, 0.3, 1.25, 2, 3.999, 4, 5.25, 7, 9.5, 12];
for (const [name, tempo] of Object.entries(tempos)) {
  for (const t of probes) {
    timing.conversions.push({
      tempo: name,
      t,
      bpm: getBpmAtTime(tempo, t),
      secondsToBeat: secondsToBeat(tempo, t),
      beatToSeconds: beatToSeconds(tempo, t),
    });
  }
  for (const beat of [-2, 0, 0.5, 3, 4, 8, 12, 20.25]) {
    timing.conversions.push({
      tempo: name,
      beat,
      beatToSeconds: beatToSeconds(tempo, beat as number),
    });
  }
  for (const end of [-1, 0, 0.1, 1, 4.1, 8, 13.37]) {
    timing.grids.push({ tempo: name, end, grid: buildBeatGrid(tempo, end) });
    timing.bars.push({
      tempo: name,
      end,
      count: Math.max(
        1,
        Math.ceil(
          secondsToBeat(tempo, Math.max(0, end)) / Math.max(1, Math.floor(tempo.timeSignature[0])),
        ),
      ),
      indexAt: [0, 0.5, 1.25, 3, 4.5, 8.75].map((t) => ({ t, index: getBarIndexAtTime(tempo, t) })),
      bounds: [0, 1, 3].map((b) => ({ b, bounds: getBarBounds(tempo, b) })),
    });
  }
  for (const division of ["1/4", "1/8", "1/16", "1/32", "1/8T", "1/16T"] as const) {
    for (const t of [0, 0.2, 0.5, 0.74, 1.01, 2.37]) {
      timing.snaps.push({
        tempo: name,
        division,
        t,
        snapTime: snapTimeToGrid(tempo, t, division),
        snapBeat: snapBeatToGrid(t / 2 + 0.1, division),
        stepFwd: stepTimeByGrid(tempo, t, division, 1, 1),
        stepBack: stepTimeByGrid(tempo, t, division, -1, 1),
        stepDouble: stepTimeByGrid(tempo, t, division, 1, 2),
      });
    }
  }
}
timing.timelineInputs = [
  { tempo: "constant", start: 0, end: 4, division: "1/8", max: 20000 },
  { tempo: "constant5", start: 0, end: 7.4, division: "1/16", max: 20000 },
  { tempo: "changing", start: 0, end: 8, division: "1/8", max: 20000 },
  { tempo: "shifted", start: 0, end: 5, division: "1/4", max: 20000 },
  { tempo: "multi", start: 1, end: 10.2, division: "1/8T", max: 17 },
  { tempo: "shiftMulti", start: -1, end: 12, division: "1/16T", max: 500 },
  { tempo: "constant", start: 0.5, end: 4, division: "1/4", max: 0 },
  { tempo: "constant", start: 4, end: 4, division: "1/8", max: 100 },
  { tempo: "constant", start: 5, end: 4, division: "1/8", max: 100 },
];
timing.timeline = timing.timelineInputs.map((entry: any) => ({
  ...entry,
  lines: buildTimelineGrid(
    (tempos as any)[entry.tempo],
    entry.start,
    entry.end,
    entry.division,
    entry.max,
  ),
}));

timing.ids = [
  { existing: [], timeSec: 1, pad: "kick", seed: 0, id: createNoteId([], 1, "kick") },
  {
    existing: [{ id: "kick-1000" }],
    timeSec: 1,
    pad: "kick",
    seed: 0,
    id: createNoteId([{ id: "kick-1000" }], 1, "kick"),
  },
  {
    existing: [{ id: "kick-1000" }],
    timeSec: 1,
    pad: "kick",
    seed: 2,
    id: createNoteId([{ id: "kick-1000" }], 1, "kick", 2),
  },
  {
    existing: [{ id: "hihat-closed-1500" }, { id: "hihat-closed-1500-1" }],
    timeSec: 1.5,
    pad: "hihat_closed",
    seed: 0,
    id: createNoteId(
      [{ id: "hihat-closed-1500" }, { id: "hihat-closed-1500-1" }],
      1.5,
      "hihat_closed",
    ),
  },
  {
    existing: [],
    timeSec: 1.23456,
    pad: "tom_floor",
    seed: 0,
    id: createNoteId([], 1.23456, "tom_floor"),
  },
  {
    existing: [],
    timeSec: 0.0005,
    pad: "crash_left",
    seed: 5,
    id: createNoteId([], 0.0005, "crash_left", 5),
  },
];
timing.estimates = [
  {
    notes: [0, 1.5, 3.2],
    bpm: 120,
    trailingBars: 2,
    value: estimateChartDuration([{ timeSec: 0 }, { timeSec: 1.5 }, { timeSec: 3.2 }], 120, 2),
  },
  { notes: [], bpm: 100, trailingBars: 0, value: estimateChartDuration([], 100, 0) },
  {
    notes: [0.5],
    bpm: 90,
    trailingBars: 3,
    value: estimateChartDuration([{ timeSec: 0.5 }], 90, 3),
  },
];
writeFileSync(path.join(outDir, "timing.json"), JSON.stringify(timing));

// normalizeBeatMap direct fixtures.
const beatMaps = normalizationInputs.slice(2).map(({ name, input }) => ({
  name,
  tempo: (input as any).tempo,
  expected: normalizeBeatMap((input as any).tempo),
}));
const overlaps = normalizationInputs.slice(4).map(({ name, input }) => ({
  name,
  overlaps: findOverlaps((input as any).notes),
}));
writeFileSync(path.join(outDir, "beatmaps.json"), JSON.stringify({ beatMaps, overlaps }));

console.log("Wrote fixtures to", outDir);
