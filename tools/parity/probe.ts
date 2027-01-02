import { validateChart, getStarterGroove, ChartSchema } from "@velokit/chart-schema";

const base = structuredClone(getStarterGroove("pocket-backbeat")) as any;
const clone = () => structuredClone(base);
const show = (name: string, c: unknown) => {
  const r = validateChart(c);
  console.log("##", name, JSON.stringify(r.errors));
};
const mutate = (name: string, fn: (c: any) => void) => {
  const c = clone();
  fn(c);
  show(name, c);
};

show(
  "titleSpaces",
  (() => {
    const c = clone();
    c.title = "   ";
    return c;
  })(),
);
show(
  "titleEmpty",
  (() => {
    const c = clone();
    c.title = "";
    return c;
  })(),
);
show(
  "titleTrimLength",
  (() => {
    const c = clone();
    c.title = "  " + "x".repeat(160) + "  ";
    return c;
  })(),
);
show(
  "titleUnknownBoth",
  (() => {
    const c = clone();
    c.zz = 1;
    c.aa = 2;
    c.artist = 5;
    return c;
  })(),
);
show("rootArray", []);
show("rootNull", null);
show("rootString", "x");
mutate("audioNull", (c) => (c.audio = null));
mutate("audioMissing", (c) => delete c.audio);
mutate("audioUnknown", (c) => (c.audio.zzz = 1));
mutate("audioUrlInvalid", (c) => {
  c.audio.mode = "url";
  c.audio.url = "not a url";
});
mutate("audioUrlEmpty", (c) => {
  c.audio.mode = "url";
  c.audio.url = "";
});
mutate("audioUrlRelative", (c) => {
  c.audio.mode = "local";
  c.audio.url = "/foo.ogg";
});
mutate("audioUrlNull", (c) => {
  c.audio.url = null;
});
mutate("audioUrlLongInvalid", (c) => {
  c.audio.url = "x".repeat(3000);
});
mutate("audioUrlTooLongValid", (c) => {
  c.audio.url = "https://e.com/" + "a".repeat(2040);
});
mutate("audioDurationSmall", (c) => {
  c.audio.durationSec = 0.1;
});
mutate("audioOffset", (c) => {
  c.audio.offsetMs = -5001;
});
mutate("audioOffsetStr", (c) => {
  c.audio.offsetMs = "0";
});
mutate("tempoNull", (c) => (c.tempo = null));
mutate("tempoBpmStr", (c) => {
  c.tempo.bpm = "120";
});
mutate("tempoBpmSmallBig", (c) => {
  c.tempo.bpm = 10;
});
mutate("tempoTsShort", (c) => {
  c.tempo.timeSignature = [4];
});
mutate("tempoTsLong", (c) => {
  c.tempo.timeSignature = [4, 4, 4];
});
mutate("tempoTsBadFirst", (c) => {
  c.tempo.timeSignature = [0, 4];
});
mutate("tempoTsFloatFirst", (c) => {
  c.tempo.timeSignature = [4.5, 4];
});
mutate("tempoTsStrFirst", (c) => {
  c.tempo.timeSignature = ["4", 4];
});
mutate("tempoTsBadSecond", (c) => {
  c.tempo.timeSignature = [4, 3];
});
mutate("tempoTsStrSecond", (c) => {
  c.tempo.timeSignature = [4, "4"];
});
mutate("tempoTsAllBad", (c) => {
  c.tempo.timeSignature = [0, 3];
});
mutate("tempoTsNotArr", (c) => {
  c.tempo.timeSignature = "4/4";
});
mutate("tempoOriginNeg", (c) => {
  c.tempo.originSec = -0.1;
});
mutate("tempoOriginNull", (c) => {
  c.tempo.originSec = null;
});
mutate("tempoOriginStr", (c) => {
  c.tempo.originSec = "1";
});
mutate("tempoUnknown", (c) => {
  c.tempo.foo = 1;
});
mutate("beatUnknown", (c) => {
  c.tempo.beats = [{ timeSec: 0, bpm: 120, x: 1 }];
});
mutate("beatMissingBpm", (c) => {
  c.tempo.beats = [{ timeSec: 0 }];
});
mutate("beatNull", (c) => {
  c.tempo.beats = [null];
});
mutate("beatsArrayTooManyBad", (c) => {
  c.tempo.beats = Array.from({ length: 4097 }, (_, i) =>
    i === 0 ? "x" : { timeSec: 0, bpm: 120 },
  );
});
mutate("kitUnknown", (c) => {
  c.kitMapping.foo = "x";
});
mutate("kitMissing", (c) => {
  delete c.kitMapping.kick;
});
mutate("kitEmptyValue", (c) => {
  c.kitMapping.kick = "";
});
mutate("kitTooLong", (c) => {
  c.kitMapping.kick = "x".repeat(65);
});
mutate("midiBadKeyAlpha", (c) => {
  c.midiMapping = { abc: "kick" };
});
mutate("midiBadKeyRange", (c) => {
  c.midiMapping = { "200": "kick" };
});
mutate("midiBadKeyLeading", (c) => {
  c.midiMapping = { "007": "kick" };
});
mutate("midiBadKey4digit", (c) => {
  c.midiMapping = { "0036": "kick" };
});
mutate("midiBadKeyNeg", (c) => {
  c.midiMapping = { "-1": "kick" };
});
mutate("midiBadKeyEmpty", (c) => {
  c.midiMapping = { "": "kick" };
});
mutate("midiBadKeyFloat", (c) => {
  c.midiMapping = { "1.5": "kick" };
});
mutate("midiBadKeyAlphaAndBadVal", (c) => {
  c.midiMapping = { abc: "KICK", "36": "KICK" };
});
mutate("midiBadKeysMultiple", (c) => {
  c.midiMapping = { abc: "kick", "200": "kick", def: "kick" };
});
mutate("midiNotObj", (c) => {
  c.midiMapping = [];
});
mutate("midiNull", (c) => {
  c.midiMapping = null;
});
mutate("midiNumericOrder", (c) => {
  c.midiMapping = { "36": "KICK", "05": "KICK", "100": "KICK" };
});
mutate("noteIdEmpty", (c) => {
  c.notes[0].id = "";
});
mutate("noteIdBad", (c) => {
  c.notes[0].id = "-abc";
});
mutate("noteIdTooLong", (c) => {
  c.notes[0].id = "a".repeat(129);
});
mutate("noteIdUnicode", (c) => {
  c.notes[0].id = "é";
});
mutate("noteIdBadAndTimeBad", (c) => {
  c.notes[0].id = "!";
  c.notes[0].timeSec = -1;
});
mutate("noteVelNegBig", (c) => {
  c.notes[0].velocity = -0.5;
});
mutate("noteTimeNegBig", (c) => {
  c.notes[0].timeSec = -1;
});
mutate("noteTimeTooBig", (c) => {
  c.notes[0].timeSec = 5000;
});
mutate("noteHandBad", (c) => {
  c.notes[0].hand = "l";
});
mutate("noteHandNull", (c) => {
  c.notes[0].hand = null;
});
mutate("notePadNull", (c) => {
  c.notes[0].pad = null;
});
mutate("notePadNum", (c) => {
  c.notes[0].pad = 5;
});
mutate("noteExtraMany", (c) => {
  c.notes[0].zz = 1;
  c.notes[0].aa = 2;
});
mutate("noteNull", (c) => {
  c.notes[0] = null;
});
mutate("notesNotArr", (c) => {
  c.notes = {};
});
mutate("difficultyBad", (c) => {
  c.difficulty = "expert";
});
mutate("difficultyNull", (c) => {
  c.difficulty = null;
});
mutate("schemaVersion2", (c) => {
  c.schemaVersion = 2;
});
mutate("schemaVersionNull", (c) => {
  c.schemaVersion = null;
});
mutate("idEmpty", (c) => {
  c.id = "";
});
mutate("idBad", (c) => {
  c.id = "bad id";
});
mutate("idTooLong", (c) => {
  c.id = "a".repeat(129);
});
mutate("idTrim", (c) => {
  c.id = " abc ";
});
mutate("refineUrlMissingWithTypeBad", (c) => {
  c.audio.mode = "url";
  c.audio.url = 5;
});
mutate("refineUrlMissingEmpty", (c) => {
  c.audio.mode = "url";
  c.audio.url = "   ";
});
mutate("refineUrlLocalEmpty", (c) => {
  c.audio.mode = "local";
  c.audio.url = "";
});
mutate("refineNoteTimeBoundary", (c) => {
  c.notes[0].timeSec = c.audio.durationSec + 0.000001;
});
mutate("refineNoteTimeBoundary2", (c) => {
  c.notes[0].timeSec = c.audio.durationSec + 0.000002;
});
mutate("refineBeatsUnsorted", (c) => {
  c.tempo.beats = [
    { timeSec: 2, bpm: 100 },
    { timeSec: 1, bpm: 110 },
  ];
});
mutate("refineBeatsAfterDuration", (c) => {
  c.tempo.beats = [{ timeSec: 9999, bpm: 100 }];
});
mutate("refineBeatsDuplicateTimes", (c) => {
  c.tempo.beats = [
    { timeSec: 1, bpm: 100 },
    { timeSec: 1, bpm: 110 },
  ];
});
mutate("refineBeatsRoundSort", (c) => {
  c.tempo.beats = [
    { timeSec: 1.0000004, bpm: 100 },
    { timeSec: 1.0, bpm: 110 },
  ];
});
mutate("refineDuplicateThree", (c) => {
  c.notes = [
    { id: "x", timeSec: 0, pad: "kick", hand: "ANY", velocity: 0.5 },
    { id: "x", timeSec: 1, pad: "kick", hand: "ANY", velocity: 0.5 },
    { id: "x", timeSec: 2, pad: "kick", hand: "ANY", velocity: 0.5 },
  ];
});
mutate("refineOverlapTiesSort", (c) => {
  c.notes = [
    { id: "b", timeSec: 0.01, pad: "snare", hand: "ANY", velocity: 0.5 },
    { id: "a", timeSec: 0.005, pad: "snare", hand: "ANY", velocity: 0.5 },
    { id: "c", timeSec: 0.0, pad: "snare", hand: "ANY", velocity: 0.5 },
  ];
});
mutate("refineOverlapLaneSort", (c) => {
  c.notes = [
    { id: "b", timeSec: 0.0, pad: "snare", hand: "ANY", velocity: 0.5 },
    { id: "a", timeSec: 0.0, pad: "kick", hand: "ANY", velocity: 0.5 },
    { id: "c", timeSec: 0.005, pad: "snare", hand: "ANY", velocity: 0.5 },
  ];
});
mutate("refineOverlapGapFormat", (c) => {
  c.notes = [
    { id: "a", timeSec: 0.0, pad: "snare", hand: "ANY", velocity: 0.5 },
    { id: "b", timeSec: 0.0121, pad: "snare", hand: "ANY", velocity: 0.5 },
  ];
});
mutate("refineOverlapGapExactly", (c) => {
  c.notes = [
    { id: "a", timeSec: 0.0, pad: "snare", hand: "ANY", velocity: 0.5 },
    { id: "b", timeSec: 0.012, pad: "snare", hand: "ANY", velocity: 0.5 },
  ];
});
mutate("refineOverlapBefore", (c) => {
  c.notes = [
    { id: "neg", timeSec: -1, pad: "kick", hand: "ANY", velocity: 0.5 },
    { id: "late", timeSec: 0.005, pad: "kick", hand: "ANY", velocity: 0.5 },
  ];
});
mutate("refineOverlapDifferentPads", (c) => {
  c.notes = [
    { id: "a", timeSec: 0.0, pad: "kick", hand: "ANY", velocity: 0.5 },
    { id: "b", timeSec: 0.001, pad: "snare", hand: "ANY", velocity: 0.5 },
  ];
});
const t = clone();
t.title = "  Hi  ";
t.artist = " A ";
t.license = " L ";
t.tempo.originSec = 1.25;
console.log(
  "TRIM",
  JSON.stringify(ChartSchema.parse(t).title),
  JSON.stringify(ChartSchema.parse(t).artist),
);
const m = clone();
m.midiMapping = { "007": "kick", "36": "snare" };
console.log("MIDI", JSON.stringify(ChartSchema.parse(m).midiMapping));
