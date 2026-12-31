import { z } from "zod";
import {
  AUDIO_MODES,
  DIFFICULTIES,
  DRUM_PAD_IDS,
  HAND_VALUES,
  MAX_BPM,
  MAX_CHART_DURATION_SEC,
  MAX_NOTES_PER_CHART,
  MIN_BPM,
  MIN_SAME_PAD_GAP_SEC,
  SCHEMA_VERSION,
  type DrumPadId,
  type MidiMapping,
  type VeloKitChart,
} from "./types";

const NORMALIZED_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

export const DrumPadSchema = z.enum(DRUM_PAD_IDS);
export const HandSchema = z.enum(HAND_VALUES);
export const DifficultySchema = z.enum(DIFFICULTIES);
export const AudioModeSchema = z.enum(AUDIO_MODES);

const finiteNumber = z.number().finite();

export const ChartNoteSchema = z
  .object({
    id: z.string().min(1).max(128).regex(NORMALIZED_ID_PATTERN, "Invalid note id"),
    timeSec: finiteNumber.min(0).max(MAX_CHART_DURATION_SEC),
    pad: DrumPadSchema,
    hand: HandSchema,
    velocity: finiteNumber.min(0).max(1),
    accent: z.boolean().optional(),
  })
  .strict();

export const TempoChangeSchema = z
  .object({
    timeSec: finiteNumber.min(0).max(MAX_CHART_DURATION_SEC),
    bpm: finiteNumber.min(MIN_BPM).max(MAX_BPM),
  })
  .strict();

export const ChartTempoSchema = z
  .object({
    bpm: finiteNumber.min(MIN_BPM).max(MAX_BPM),
    timeSignature: z.tuple([
      z.number().int().min(1).max(16),
      z.union([
        z.literal(1),
        z.literal(2),
        z.literal(4),
        z.literal(8),
        z.literal(16),
        z.literal(32),
      ]),
    ]),
    beats: z.array(TempoChangeSchema).max(4096),
    originSec: finiteNumber.min(0).max(MAX_CHART_DURATION_SEC).optional(),
  })
  .strict();

export const ChartAudioSchema = z
  .object({
    mode: AudioModeSchema,
    url: z.string().url().max(2048).optional(),
    durationSec: finiteNumber.min(0.5).max(MAX_CHART_DURATION_SEC),
    offsetMs: finiteNumber.min(-5000).max(5000),
  })
  .strict();

export const KitMappingSchema = z
  .object({
    kick: z.string().min(1).max(64),
    snare: z.string().min(1).max(64),
    hihat_closed: z.string().min(1).max(64),
    hihat_open: z.string().min(1).max(64),
    tom_high: z.string().min(1).max(64),
    tom_mid: z.string().min(1).max(64),
    tom_floor: z.string().min(1).max(64),
    crash_left: z.string().min(1).max(64),
    crash_right: z.string().min(1).max(64),
    ride: z.string().min(1).max(64),
  })
  .strict();

const midiKeySchema = z
  .string()
  .regex(/^\d{1,3}$/, "MIDI note key must be an integer string")
  .refine((key) => {
    const numeric = Number(key);
    return Number.isInteger(numeric) && numeric >= 0 && numeric <= 127;
  }, "MIDI note must be between 0 and 127");

export const MidiMappingSchema = z.record(midiKeySchema, DrumPadSchema).transform((raw) => {
  const mapping: MidiMapping = {};
  for (const [key, pad] of Object.entries(raw)) {
    mapping[Number(key)] = pad;
  }
  return mapping;
});

export const ChartSchema = z
  .object({
    schemaVersion: z.literal(SCHEMA_VERSION),
    id: z.string().min(1).max(128).regex(NORMALIZED_ID_PATTERN, "Invalid chart id"),
    title: z.string().trim().min(1).max(160),
    artist: z.string().trim().min(1).max(160),
    license: z.string().trim().min(1).max(120),
    difficulty: DifficultySchema,
    audio: ChartAudioSchema,
    tempo: ChartTempoSchema,
    kitMapping: KitMappingSchema,
    midiMapping: MidiMappingSchema,
    notes: z.array(ChartNoteSchema).max(MAX_NOTES_PER_CHART),
  })
  .strict()
  .superRefine((chart, ctx) => {
    if (chart.audio.mode === "url" && !chart.audio.url) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["audio", "url"],
        message: "audio.url is required when audio.mode is 'url'",
      });
    }

    const seenIds = new Set<string>();
    for (let index = 0; index < chart.notes.length; index += 1) {
      const note = chart.notes[index];
      if (!note) continue;
      if (seenIds.has(note.id)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["notes", index, "id"],
          message: `Duplicate note id '${note.id}'`,
        });
      }
      seenIds.add(note.id);

      if (note.timeSec > chart.audio.durationSec + 0.000_001) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["notes", index, "timeSec"],
          message: `Note '${note.id}' starts after the chart duration`,
        });
      }
    }

    let previousBeatMs = -1;
    for (let index = 0; index < chart.tempo.beats.length; index += 1) {
      const beat = chart.tempo.beats[index];
      if (!beat) continue;
      const beatMs = Math.round(beat.timeSec * 1_000_000);
      if (beatMs < previousBeatMs) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["tempo", "beats", index, "timeSec"],
          message: "Tempo changes must be sorted by timeSec",
        });
      }
      previousBeatMs = beatMs;
      if (beat.timeSec > chart.audio.durationSec + 0.000_001) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["tempo", "beats", index, "timeSec"],
          message: "Tempo change occurs after the chart duration",
        });
      }
    }

    // Overlaps are checked on a time-sorted view so unsorted input still reports cleanly.
    const indexed = chart.notes
      .map((note, index) => ({ note, index }))
      .sort((a, b) => a.note.timeSec - b.note.timeSec);
    const lastByPad = new Map<DrumPadId, { timeSec: number; id: string }>();
    for (const { note, index } of indexed) {
      const previous = lastByPad.get(note.pad);
      if (previous && note.timeSec - previous.timeSec < MIN_SAME_PAD_GAP_SEC - 1e-9) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["notes", index, "timeSec"],
          message:
            `Pad '${note.pad}' notes '${note.id}' and '${previous.id}' overlap ` +
            `(${((note.timeSec - previous.timeSec) * 1000).toFixed(1)} ms apart; minimum is ` +
            `${(MIN_SAME_PAD_GAP_SEC * 1000).toFixed(0)} ms)`,
        });
      }
      lastByPad.set(note.pad, { timeSec: note.timeSec, id: note.id });
    }
  });

export type ChartInput = z.input<typeof ChartSchema>;
export type ChartOutput = z.output<typeof ChartSchema>;

export function parseChart(input: unknown): VeloKitChart {
  return ChartSchema.parse(input);
}

export function safeParseChart(input: unknown) {
  return ChartSchema.safeParse(input);
}

export interface ChartIssue {
  path: string;
  message: string;
  code: string;
}

export function formatChartIssues(error: z.ZodError): ChartIssue[] {
  return error.issues.map((issue) => ({
    path: issue.path.length > 0 ? issue.path.join(".") : "(root)",
    message: issue.message,
    code: issue.code,
  }));
}
