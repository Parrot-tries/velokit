"use client";

import Link from "next/link";
import { useSearchParams } from "next/navigation";
import {
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type DragEvent,
} from "react";
import {
  DEFAULT_KIT_MAPPING,
  DEFAULT_MIDI_MAPPING,
  DIFFICULTIES,
  MAX_BPM,
  MIN_BPM,
  MIN_SAME_PAD_GAP_SEC,
  PAD_REGISTRY,
  SCHEMA_VERSION,
  STARTER_GROOVES,
  cloneStarterGroove,
  normalizeChart,
  validateChart,
  type Difficulty,
  type VeloKitChart,
} from "@velokit/chart-schema";
import {
  ChartTimelineEditor,
  downloadChartAsJson,
} from "@/components/ChartTimelineEditor";
import { ErrorBoundary } from "@/components/ErrorBoundary";
import { VeloKitStorage } from "@/engine/Storage";
import {
  hasModelAutoChart,
  markModelAutoChart,
  mergeOnsetsIntoChart,
  withEstimatedTempo,
} from "@/engine/autoChartPost";
import { loadChartAudio, saveChartAudio } from "@/engine/audioLibrary";
import type { VeloKitDesktopBridge } from "@/types/velokit-desktop";
import type {
  AutoChartOnset,
  AutoChartRequest,
  AutoChartResult,
  AutoChartWorkerResponse,
} from "@/workers/autoChart.worker";

type TimeSignatureDenominator = 1 | 2 | 4 | 8 | 16 | 32;
type MessageTone = "success" | "error" | "info";

interface StudioMessage {
  tone: MessageTone;
  text: string;
}

interface LoadedAudio {
  name: string;
  durationSec: number;
  sampleRate: number;
  channels: number;
  peaks: Float32Array;
}

interface DetailsDraft {
  title: string;
  artist: string;
  license: string;
  difficulty: Difficulty;
  bpm: string;
  timeSigNum: string;
  timeSigDen: TimeSignatureDenominator;
  offsetMs: string;
}

const MAX_AUDIO_BYTES = 200 * 1024 * 1024;
const MAX_AUDIO_SECONDS = 600;
const ANALYSIS_SAMPLE_RATE = 48_000;
const MAX_PEAKS = 4096;
const MIN_AUDIO_SECONDS = 0.5;
const TIME_SIG_NUMERATORS = [2, 3, 4, 5, 6, 7, 9, 12] as const;
const TIME_SIG_DENOMINATORS: readonly TimeSignatureDenominator[] = [1, 2, 4, 8, 16, 32];
const STEPS_PER_BEAT_OPTIONS: ReadonlyArray<{ value: number; label: string }> = [
  { value: 0, label: "No snapping (raw onsets)" },
  { value: 4, label: "1/16 notes (4 per beat)" },
  { value: 3, label: "1/8 triplets (3 per beat)" },
  { value: 2, label: "1/8 notes (2 per beat)" },
  { value: 6, label: "1/16 triplets (6 per beat)" },
  { value: 8, label: "1/32 notes (8 per beat)" },
];
const MIN_GAP_OPTIONS = [0.04, 0.06, 0.09, 0.12] as const;

const APPROXIMATE_TRANSCRIPTION_WARNING =
  "Dettato drum model (Apache-2.0, trained on real recordings): hit times come from 50 fps neural activations and pads are folded from 61 General MIDI drum keys. Expect occasional ghost notes, double-triggered hats or cymbal bleed; review and edit before saving.";
const FALLBACK_TRANSCRIPTION_WARNING =
  "Fallback approximate transcription: onsets come from a spectral-flux detector and pad guesses come from five coarse frequency bands. Expect missing ghost notes, mislabeled toms and cymbal bleed. Review and edit every hit on the timeline before you save or practice it.";

function engineLabel(engine: "model" | "wasm" | "fallback"): string {
  if (engine === "model") return "Dettato drum model";
  if (engine === "wasm") return "Rust WASM detector";
  return "pure-TypeScript fallback detector";
}

const DESKTOP_RELEASES_URL = "https://github.com/Parrot-tries/velokit/releases/latest";

const YOUTUBE_IMPORT_HINT =
  "Paste a public YouTube video link. The desktop app fetches its audio on this machine with yt-dlp, decodes it locally, caches it for Play and runs the drum model over the full song. Review the hits before saving.";

function sanitizeFileName(value: string, fallback: string): string {
  const cleaned = value
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 80);
  return cleaned || fallback;
}

const YOUTUBE_ID_PATTERN = /^[A-Za-z0-9_-]{11}$/;
const YOUTUBE_HOSTS = new Set([
  "youtube.com",
  "www.youtube.com",
  "m.youtube.com",
  "music.youtube.com",
  "youtu.be",
  "www.youtu.be",
]);

/**
 * Reads the 11-character video id from a pasted link so the studio can look up
 * an already cached audio file before asking the desktop shell to download again.
 * The main process re-validates every URL; this helper only drives cache lookup.
 */
function extractYouTubeVideoId(raw: string): string | null {
  try {
    const parsed = new URL(raw.trim());
    const host = parsed.hostname.toLowerCase();
    if (!YOUTUBE_HOSTS.has(host)) return null;
    let videoId: string | null = null;
    if (host === "youtu.be" || host === "www.youtu.be") {
      videoId = parsed.pathname.split("/").filter(Boolean)[0] ?? null;
    } else if (parsed.pathname === "/watch") {
      videoId = parsed.searchParams.get("v");
    } else {
      const parts = parsed.pathname.split("/").filter(Boolean);
      if ((parts[0] === "shorts" || parts[0] === "live" || parts[0] === "embed") && parts[1]) {
        videoId = parts[1];
      }
    }
    return videoId && YOUTUBE_ID_PATTERN.test(videoId) ? videoId : null;
  } catch {
    return null;
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : "Unexpected error";
}

function createBlankChart(): VeloKitChart {
  const candidate: VeloKitChart = {
    schemaVersion: SCHEMA_VERSION,
    id: `custom-${Date.now().toString(36)}`,
    title: "Untitled Groove",
    artist: "My Studio",
    license: "All rights reserved",
    difficulty: "beginner",
    audio: { mode: "synth", durationSec: 8, offsetMs: 0 },
    tempo: { bpm: 100, timeSignature: [4, 4], beats: [] },
    kitMapping: { ...DEFAULT_KIT_MAPPING },
    midiMapping: { ...DEFAULT_MIDI_MAPPING },
    notes: [],
  };
  const validated = validateChart(candidate);
  if (!validated.valid || !validated.chart) {
    throw new Error(validated.errors[0]?.message ?? "Blank chart template failed validation");
  }
  return validated.chart;
}

function starterCopy(id: string): VeloKitChart {
  const exists = STARTER_GROOVES.some((groove) => groove.id === id);
  const copy = cloneStarterGroove(exists ? id : undefined);
  const candidate: VeloKitChart = {
    ...copy,
    id: `${copy.id}-remix-${Date.now().toString(36)}`,
  };
  const validated = validateChart(candidate);
  return validated.valid && validated.chart ? validated.chart : copy;
}

function getOfflineContextConstructor(): typeof OfflineAudioContext | null {
  if (typeof window === "undefined") return null;
  const w = window as unknown as {
    OfflineAudioContext?: typeof OfflineAudioContext;
    webkitOfflineAudioContext?: typeof OfflineAudioContext;
  };
  return w.OfflineAudioContext ?? w.webkitOfflineAudioContext ?? null;
}

/** Decodes local audio and extracts a mono mixdown plus normalized display peaks. */
async function decodeLocalAudio(
  file: Blob,
  nameOverride?: string,
): Promise<{ audio: LoadedAudio; mono: Float32Array }> {
  const Ctor = getOfflineContextConstructor();
  if (!Ctor) {
    throw new Error("Web Audio decoding is unavailable in this browser.");
  }
  const data = await file.arrayBuffer();
  const offline = new Ctor(2, 1, ANALYSIS_SAMPLE_RATE);
  const buffer = await offline.decodeAudioData(data);
  if (!(buffer.duration >= MIN_AUDIO_SECONDS)) {
    throw new Error(`Audio is too short (${buffer.duration.toFixed(2)} s). Minimum is 0.5 s.`);
  }
  if (buffer.duration > MAX_AUDIO_SECONDS) {
    throw new Error(
      `Audio is ${buffer.duration.toFixed(0)} s long. Trim it below ${MAX_AUDIO_SECONDS / 60} minutes before importing.`,
    );
  }

  const length = buffer.length;
  const left = buffer.getChannelData(0);
  const right = buffer.numberOfChannels > 1 ? buffer.getChannelData(1) : null;
  const mono = new Float32Array(length);
  let absolutePeak = 0;
  for (let index = 0; index < length; index += 1) {
    const a = left[index] ?? 0;
    const b = right ? (right[index] ?? 0) : a;
    const value = right ? (a + b) * 0.5 : a;
    mono[index] = value;
    const magnitude = Math.abs(value);
    if (magnitude > absolutePeak) absolutePeak = magnitude;
  }

  const peakCount = Math.max(1, Math.min(MAX_PEAKS, Math.round(buffer.duration * 90)));
  const peaks = new Float32Array(peakCount);
  const samplesPerPeak = Math.max(1, Math.floor(length / peakCount));
  const normalizer = absolutePeak > 1e-6 ? 1 / absolutePeak : 1;
  for (let bucket = 0; bucket < peakCount; bucket += 1) {
    const start = bucket * samplesPerPeak;
    const end = Math.min(length, start + samplesPerPeak);
    let bucketPeak = 0;
    for (let index = start; index < end; index += 1) {
      const magnitude = Math.abs(mono[index] ?? 0);
      if (magnitude > bucketPeak) bucketPeak = magnitude;
    }
    peaks[bucket] = Math.min(1, bucketPeak * normalizer);
  }

  return {
    audio: {
      name: nameOverride ?? (file instanceof File ? file.name : "Cached audio"),
      durationSec: buffer.duration,
      sampleRate: buffer.sampleRate,
      channels: buffer.numberOfChannels,
      peaks,
    },
    mono,
  };
}

// ---------------------------------------------------------------------------
// Chart details form
// ---------------------------------------------------------------------------

interface DetailsFormProps {
  chart: VeloKitChart;
  onApply: (draft: DetailsDraft) => string | null;
}

function draftFromChart(chart: VeloKitChart): DetailsDraft {
  return {
    title: chart.title,
    artist: chart.artist,
    license: chart.license,
    difficulty: chart.difficulty,
    bpm: String(chart.tempo.bpm),
    timeSigNum: String(chart.tempo.timeSignature[0]),
    timeSigDen: chart.tempo.timeSignature[1] as TimeSignatureDenominator,
    offsetMs: String(chart.audio.offsetMs),
  };
}

function DetailsForm({ chart, onApply }: DetailsFormProps) {
  const [draft, setDraft] = useState<DetailsDraft>(() => draftFromChart(chart));
  const [formError, setFormError] = useState<string | null>(null);
  const [applied, setApplied] = useState(false);

  useEffect(() => {
    setDraft(draftFromChart(chart));
    setFormError(null);
    setApplied(false);
    // Reset only when a different chart is loaded into the editor.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [chart.id]);

  const patch = <K extends keyof DetailsDraft>(key: K, value: DetailsDraft[K]): void => {
    setDraft((current) => ({ ...current, [key]: value }));
    setApplied(false);
  };

  const handleSubmit = (): void => {
    const error = onApply(draft);
    if (error) {
      setFormError(error);
      setApplied(false);
    } else {
      setFormError(null);
      setApplied(true);
    }
  };

  const duration = chart.audio.durationSec;
  const modeLabel =
    chart.audio.mode === "local"
      ? "Local audio (not stored in browser)"
      : chart.audio.mode === "url"
        ? "Audio URL"
        : "Synthesized kit only";

  return (
    <form
      className="field"
      onSubmit={(event) => {
        event.preventDefault();
        handleSubmit();
      }}
    >
      <div className="studio-form-grid">
        <label className="field">
          <span className="control-label">Title</span>
          <input
            type="text"
            value={draft.title}
            maxLength={160}
            onChange={(event) => patch("title", event.target.value)}
          />
        </label>
        <label className="field">
          <span className="control-label">Artist</span>
          <input
            type="text"
            value={draft.artist}
            maxLength={160}
            onChange={(event) => patch("artist", event.target.value)}
          />
        </label>
        <label className="field">
          <span className="control-label">Difficulty</span>
          <select
            value={draft.difficulty}
            onChange={(event) => patch("difficulty", event.target.value as Difficulty)}
          >
            {DIFFICULTIES.map((difficulty) => (
              <option key={difficulty} value={difficulty}>
                {difficulty}
              </option>
            ))}
          </select>
        </label>
        <label className="field">
          <span className="control-label">License</span>
          <input
            type="text"
            value={draft.license}
            maxLength={120}
            onChange={(event) => patch("license", event.target.value)}
          />
        </label>
        <label className="field">
          <span className="control-label">Tempo (BPM)</span>
          <input
            type="number"
            min={MIN_BPM}
            max={MAX_BPM}
            step={1}
            value={draft.bpm}
            onChange={(event) => patch("bpm", event.target.value)}
          />
        </label>
        <div className="field">
          <span className="control-label">Time signature</span>
          <div className="control-row">
            <label className="sr-only" htmlFor="studio-ts-num">
              Beats per bar
            </label>
            <select
              id="studio-ts-num"
              value={draft.timeSigNum}
              onChange={(event) => patch("timeSigNum", event.target.value)}
              aria-label="Beats per bar"
            >
              {TIME_SIG_NUMERATORS.map((numerator) => (
                <option key={numerator} value={String(numerator)}>
                  {numerator}
                </option>
              ))}
            </select>
            <span aria-hidden="true">/</span>
            <select
              value={draft.timeSigDen}
              onChange={(event) =>
                patch("timeSigDen", Number(event.target.value) as TimeSignatureDenominator)
              }
              aria-label="Beat unit"
            >
              {TIME_SIG_DENOMINATORS.map((denominator) => (
                <option key={denominator} value={denominator}>
                  {denominator}
                </option>
              ))}
            </select>
          </div>
        </div>
        <label className="field">
          <span className="control-label">Chart offset (ms)</span>
          <input
            type="number"
            min={-5000}
            max={5000}
            step={1}
            value={draft.offsetMs}
            onChange={(event) => patch("offsetMs", event.target.value)}
          />
          <span className="field-hint">Audio starts at song time + offset. Use for lead-in silence.</span>
        </label>
        <div className="field">
          <span className="control-label">Duration</span>
          <div className="field-hint" style={{ paddingTop: 8, fontSize: "0.84rem", color: "var(--text)" }}>
            {duration.toFixed(2)} s · {modeLabel}
          </div>
        </div>
      </div>

      {formError ? (
        <p className="inline-alert" role="alert">
          {formError}
        </p>
      ) : applied ? (
        <p className="inline-success" role="status">
          Chart details validated and applied.
        </p>
      ) : null}

      <div className="button-row">
        <button type="submit" className="btn btn-chip">
          Apply details
        </button>
        <button
          type="button"
          className="btn btn-ghost btn-chip"
          onClick={() => {
            setDraft(draftFromChart(chart));
            setFormError(null);
            setApplied(false);
          }}
        >
          Revert fields
        </button>
      </div>
    </form>
  );
}

// ---------------------------------------------------------------------------
// Studio
// ---------------------------------------------------------------------------

function ChartStudio() {
  const searchParams = useSearchParams();
  const queryGroove = searchParams.get("groove");
  const queryCustom = searchParams.get("custom");

  const storageRef = useRef<VeloKitStorage | null>(null);
  if (!storageRef.current) storageRef.current = new VeloKitStorage();
  const storage = storageRef.current;

  const [hydrated, setHydrated] = useState(false);
  const [chart, setChart] = useState<VeloKitChart>(() => {
    if (queryGroove && STARTER_GROOVES.some((groove) => groove.id === queryGroove)) {
      return cloneStarterGroove(queryGroove);
    }
    return createBlankChart();
  });
  const [savedCharts, setSavedCharts] = useState<VeloKitChart[]>([]);
  const [audioInfo, setAudioInfo] = useState<LoadedAudio | null>(null);
  const [decoding, setDecoding] = useState(false);
  const [dragActive, setDragActive] = useState(false);
  const [message, setMessage] = useState<StudioMessage | null>(null);
  const [isSaved, setIsSaved] = useState(false);

  // Desktop bridge (YouTube import) + state.
  const [desktopBridge, setDesktopBridge] = useState<VeloKitDesktopBridge | null>(null);
  const [youtubeUrl, setYoutubeUrl] = useState("");
  const [youtubeBusy, setYoutubeBusy] = useState(false);
  const [youtubeStatus, setYoutubeStatus] = useState<string | null>(null);
  const [youtubeError, setYoutubeError] = useState<string | null>(null);

  // Auto-chart controls + state.
  const [acBpmText, setAcBpmText] = useState("0");
  const [acSteps, setAcSteps] = useState(0);
  const [acSensitivity, setAcSensitivity] = useState(1);
  const [acMinGap, setAcMinGap] = useState(0.06);
  const [analysisRunning, setAnalysisRunning] = useState(false);
  const [analysisProgress, setAnalysisProgress] = useState(0);
  const [analysisStage, setAnalysisStage] = useState("");
  const [analysisError, setAnalysisError] = useState<string | null>(null);
  const [analysisResult, setAnalysisResult] = useState<AutoChartResult | null>(null);
  const [analysisNote, setAnalysisNote] = useState<string | null>(null);

  const monoRef = useRef<Float32Array | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const workerRef = useRef<Worker | null>(null);
  const requestIdRef = useRef(0);
  const chartRef = useRef(chart);
  const pendingAutoApplyRef = useRef(false);

  useEffect(() => {
    chartRef.current = chart;
  }, [chart]);

  // The Electron preload exposes window.velokitDesktop before React mounts.
  useEffect(() => {
    if (typeof window !== "undefined" && window.velokitDesktop?.isDesktop) {
      setDesktopBridge(window.velokitDesktop);
    }
  }, []);

  /** Restores locally cached audio (IndexedDB) for a chart that points at audio.mode = "local". */
  const tryLoadCachedAudio = useCallback((target: VeloKitChart) => {
    if (target.audio.mode !== "local") return;
    void loadChartAudio(target.id)
      .then(async (stored) => {
        if (!stored) return;
        const decoded = await decodeLocalAudio(stored.blob, stored.name);
        if (chartRef.current.id !== target.id) return;
        monoRef.current = decoded.mono;
        setAudioInfo(decoded.audio);
      })
      .catch(() => {
        // A missing or unreadable cache entry just leaves the audio unloaded.
      });
  }, []);

  // Resolve the starting chart from storage / URL once on mount.
  useEffect(() => {
    let stored: VeloKitChart[] = [];
    try {
      const state = storage.load();
      stored = state.customCharts;
      setSavedCharts(stored);
      if (queryCustom) {
        const match = stored.find((item) => item.id === queryCustom);
        if (match) {
          const normalised = normalizeChart(match);
          setChart(normalised);
          tryLoadCachedAudio(normalised);
          setMessage({ tone: "info", text: `Opened saved chart “${match.title}”.` });
        } else {
          setMessage({
            tone: "error",
            text: `Saved chart “${queryCustom}” was not found in this browser. Started a starter copy instead.`,
          });
        }
      } else if (queryGroove && STARTER_GROOVES.some((groove) => groove.id === queryGroove)) {
        const copy = starterCopy(queryGroove);
        setChart(copy);
        setMessage({
          tone: "info",
          text: `Editing a remix copy of “${copy.title}”. Save to browser to keep it — the original starter groove stays untouched.`,
        });
      } else if (!queryGroove && state.activeChartId) {
        const match = stored.find((item) => item.id === state.activeChartId);
        if (match) {
          const normalised = normalizeChart(match);
          setChart(normalised);
          tryLoadCachedAudio(normalised);
        }
      }
    } catch (error) {
      setMessage({ tone: "error", text: `Could not read saved charts: ${errorMessage(error)}` });
    }
    setHydrated(true);
    // Hydration runs once from the URL captured on the first render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Keep the URL pointing at the saved chart currently open.
  useEffect(() => {
    if (!hydrated || typeof window === "undefined") return;
    const saved = savedCharts.some((item) => item.id === chart.id);
    const next = saved ? `?custom=${encodeURIComponent(chart.id)}` : window.location.pathname;
    window.history.replaceState(null, "", next);
  }, [hydrated, chart.id, savedCharts]);

  // Terminate any running worker on unmount.
  useEffect(
    () => () => {
      workerRef.current?.terminate();
      workerRef.current = null;
    },
    [],
  );

  const resetAnalysis = useCallback(() => {
    workerRef.current?.terminate();
    workerRef.current = null;
    setAnalysisRunning(false);
    setAnalysisProgress(0);
    setAnalysisStage("");
    setAnalysisError(null);
    setAnalysisResult(null);
    setAnalysisNote(null);
  }, []);

  const handleChartChange = useCallback((next: VeloKitChart) => {
    chartRef.current = next;
    setChart(next);
    setMessage(null);
  }, []);

  const handleApplyDetails = useCallback(
    (draft: DetailsDraft): string | null => {
      const bpm = Number(draft.bpm);
      const numerator = Number(draft.timeSigNum);
      const offsetMs = Number(draft.offsetMs);
      if (!Number.isFinite(bpm) || bpm < MIN_BPM || bpm > MAX_BPM) {
        return `Tempo must be between ${MIN_BPM} and ${MAX_BPM} BPM.`;
      }
      if (!Number.isInteger(numerator) || numerator < 1 || numerator > 16) {
        return "Beats per bar must be a whole number between 1 and 16.";
      }
      if (!Number.isFinite(offsetMs) || offsetMs < -5000 || offsetMs > 5000) {
        return "Chart offset must be between −5000 and 5000 ms.";
      }
      const candidate: VeloKitChart = {
        ...chart,
        title: draft.title.trim(),
        artist: draft.artist.trim(),
        license: draft.license.trim(),
        difficulty: draft.difficulty,
        tempo: {
          ...chart.tempo,
          bpm,
          timeSignature: [numerator, draft.timeSigDen],
        },
        audio: { ...chart.audio, offsetMs },
      };
      const validated = validateChart(candidate);
      if (!validated.valid || !validated.chart) {
        return validated.errors[0]?.message ?? "Those chart details are not valid.";
      }
      chartRef.current = validated.chart;
      setChart(validated.chart);
      return null;
    },
    [chart],
  );

  const handleAudioFile = useCallback(
    (file: File) => {
      if (file.size > MAX_AUDIO_BYTES) {
        setMessage({
          tone: "error",
          text: `“${file.name}” is ${(file.size / (1024 * 1024)).toFixed(0)} MB. Keep local audio under 200 MB.`,
        });
        return;
      }
      setDecoding(true);
      pendingAutoApplyRef.current = false;
      setMessage({ tone: "info", text: `Decoding ${file.name} locally…` });
      resetAnalysis();
      const targetChartId = chartRef.current.id;
      void decodeLocalAudio(file)
        .then(({ audio, mono }) => {
          const base = chartRef.current;
          const durationSec = Math.round(audio.durationSec * 1000) / 1000;
          const kept = base.notes.filter((note) => note.timeSec <= durationSec - 0.001);
          const dropped = base.notes.length - kept.length;
          const candidate: VeloKitChart = {
            ...base,
            audio: {
              mode: "local",
              durationSec: Math.max(MIN_AUDIO_SECONDS, durationSec),
              offsetMs: base.audio.offsetMs,
            },
            notes: kept,
          };
          const validated = validateChart(candidate);
          if (!validated.valid || !validated.chart) {
            throw new Error(validated.errors[0]?.message ?? "Could not fit the chart to this audio.");
          }
          monoRef.current = mono;
          setAudioInfo(audio);
          chartRef.current = validated.chart;
          setChart(validated.chart);
          void saveChartAudio(targetChartId, file, { name: file.name }).catch(() => {});
          setMessage({
            tone: "success",
            text: `Decoded ${file.name}: ${audio.durationSec.toFixed(2)} s, ${audio.sampleRate} Hz, ${audio.channels} channel${
              audio.channels === 1 ? "" : "s"
            }.${dropped > 0 ? ` Removed ${dropped} note${dropped === 1 ? "" : "s"} past the new duration.` : ""} Audio cached on this machine for Play.`,
          });
        })
        .catch((error: unknown) => {
          setMessage({
            tone: "error",
            text: `Could not decode “${file.name}”: ${errorMessage(error)}`,
          });
        })
        .finally(() => setDecoding(false));
    },
    [resetAnalysis],
  );

  const handleFileInput = (event: ChangeEvent<HTMLInputElement>): void => {
    const file = event.target.files?.[0];
    if (file) handleAudioFile(file);
    event.target.value = "";
  };

  const handleDrop = (event: DragEvent<HTMLDivElement>): void => {
    event.preventDefault();
    setDragActive(false);
    const file = event.dataTransfer.files?.[0];
    if (file) handleAudioFile(file);
  };

  const handleNewChart = useCallback(() => {
    resetAnalysis();
    pendingAutoApplyRef.current = false;
    monoRef.current = null;
    setAudioInfo(null);
    try {
      const blank = createBlankChart();
      chartRef.current = blank;
      setChart(blank);
      setMessage({
        tone: "info",
        text: "Started a blank 8-second synth chart at 100 BPM. Add notes or drop in audio to set the duration.",
      });
    } catch (error) {
      setMessage({ tone: "error", text: errorMessage(error) });
    }
  }, [resetAnalysis]);

  const handleSaveChart = useCallback(() => {
    try {
      const saved = storage.saveCustomChart(chart);
      setSavedCharts(storage.getCustomCharts());
      setIsSaved(true);
      setMessage({
        tone: "success",
        text: `Saved “${saved.title}” (${saved.notes.length} notes) to this browser. Open it in Play with the button above.`,
      });
    } catch (error) {
      setMessage({ tone: "error", text: `Save failed: ${errorMessage(error)}` });
    }
  }, [chart, storage]);

  const handleOpenSaved = useCallback(
    (item: VeloKitChart) => {
      resetAnalysis();
      pendingAutoApplyRef.current = false;
      monoRef.current = null;
      setAudioInfo(null);
      const normalised = normalizeChart(item);
      chartRef.current = normalised;
      setChart(normalised);
      tryLoadCachedAudio(normalised);
      setMessage({ tone: "info", text: `Opened saved chart “${item.title}”.` });
    },
    [resetAnalysis, tryLoadCachedAudio],
  );

  const handleDeleteSaved = useCallback(
    (item: VeloKitChart) => {
      try {
        const removed = storage.deleteCustomChart(item.id);
        setSavedCharts(storage.getCustomCharts());
        setMessage({
          tone: removed ? "success" : "info",
          text: removed
            ? `Deleted “${item.title}” from this browser. The editor still holds the chart until you leave.`
            : `“${item.title}” was already removed.`,
        });
      } catch (error) {
        setMessage({ tone: "error", text: `Delete failed: ${errorMessage(error)}` });
      }
    },
    [storage],
  );

  const startAnalysis = useCallback(
    (source: { mono: Float32Array; sampleRate: number; durationSec: number }, autoApply: boolean) => {
      resetAnalysis();
      pendingAutoApplyRef.current = autoApply;
      setAnalysisError(null);
      const sampleRate = source.sampleRate;
      // Copy so transferring the buffer to the worker does not detach the
      // decoded audio kept for waveform display and playback.
      const slice = source.mono.slice();
      const parsedBpm = Number(acBpmText);
      const bpm = acBpmText.trim() === "" || !Number.isFinite(parsedBpm) ? 0 : parsedBpm;
      requestIdRef.current += 1;
      const requestId = `ac-${requestIdRef.current}`;

      let worker: Worker;
      try {
        // Reuse the worker between runs so the ONNX model stays warm in memory.
        worker = workerRef.current ?? new Worker(new URL("../../workers/autoChart.worker.ts", import.meta.url));
      } catch (error) {
        pendingAutoApplyRef.current = false;
        setAnalysisError(`The auto-chart worker could not start: ${errorMessage(error)}`);
        return;
      }
      workerRef.current = worker;
      setAnalysisRunning(true);
      setAnalysisProgress(0.01);
      setAnalysisStage("Starting worker");

      worker.onmessage = (event: MessageEvent<AutoChartWorkerResponse>) => {
        const data = event.data;
        if (!data || data.requestId !== requestId) return;
        if (data.type === "progress") {
          setAnalysisProgress(Math.max(0, Math.min(1, data.progress)));
          setAnalysisStage(data.stage);
          return;
        }
        if (data.type === "result") {
          setAnalysisResult(data.result);
          setAnalysisRunning(false);
          setAnalysisProgress(1);
          setAnalysisStage("Analysis complete");
          let appliedSummary = "";
          if (pendingAutoApplyRef.current) {
            pendingAutoApplyRef.current = false;
            const merged = mergeOnsetsIntoChart(chartRef.current, data.result.onsets, "replace");
            if (merged.error || !merged.chart) {
              setMessage({
                tone: "error",
                text: merged.error ?? "The auto-chart hits could not be applied.",
              });
            } else {
              // The auto-chart BPM field starts at 0 ("estimate"). When it was
              // left there, adopt the worker's tempo estimate so Play's beat
              // grid, count-in and metronome match the song instead of the
              // blank chart's 100 BPM template.
              const tempoRequested = Number(acBpmText);
              const useEstimate = !acBpmText.trim() || !(tempoRequested > 0);
              const chartToApply = withEstimatedTempo(
                merged.chart,
                useEstimate ? data.result.estimatedBpm : null,
                data.result.gridOriginSec,
              );
              chartRef.current = chartToApply;
              setChart(chartToApply);
              if (data.result.engine === "model") {
                markModelAutoChart(window.localStorage, chartToApply.id);
              }
              const skippedNote =
                merged.skipped > 0
                  ? ` ${merged.skipped} hit${merged.skipped === 1 ? "" : "s"} skipped on the same pad within ${Math.round(MIN_SAME_PAD_GAP_SEC * 1000)} ms.`
                  : "";
              const tempoNote =
                chartToApply.tempo.bpm !== merged.chart.tempo.bpm
                  ? ` Tempo set to ${chartToApply.tempo.bpm} BPM from the detected hits.`
                  : "";
              const gridNote =
                chartToApply.tempo.originSec !== merged.chart.tempo.originSec
                  ? ` Beat grid aligned to the song's first downbeat at ${chartToApply.tempo.originSec?.toFixed(3)} s.`
                  : "";
              appliedSummary = ` Placed ${merged.added} hit${merged.added === 1 ? "" : "s"} on the timeline.${skippedNote}${tempoNote}${gridNote}`;
              let savedNote = "";
              try {
                storage.saveCustomChart(chartToApply);
                setSavedCharts(storage.getCustomCharts());
                setIsSaved(true);
                savedNote = " Saved to this browser, so importing this link again reopens it instantly.";
              } catch {
                savedNote = " Press Save to browser to keep it.";
              }
              setMessage({
                tone: "success",
                text: `Auto-chart placed ${merged.added} hit${merged.added === 1 ? "" : "s"} on the timeline.${skippedNote}${tempoNote}${savedNote} Review the hits and fix pad labels if needed, then open in Play.`,
              });
            }
          }
          setAnalysisNote(
            `Found ${data.result.onsets.length} candidate hit${data.result.onsets.length === 1 ? "" : "s"} using the ${engineLabel(
              data.result.engine,
            )}.${appliedSummary}`,
          );
          return;
        }
        if (data.type === "error") {
          pendingAutoApplyRef.current = false;
          setAnalysisError(data.error);
          setAnalysisRunning(false);
          setAnalysisStage("");
          worker.terminate();
          if (workerRef.current === worker) workerRef.current = null;
        }
      };
      worker.onerror = (event: ErrorEvent) => {
        pendingAutoApplyRef.current = false;
        setAnalysisError(`Worker error: ${event.message || "unknown failure"}`);
        setAnalysisRunning(false);
        setAnalysisStage("");
        worker.terminate();
        if (workerRef.current === worker) workerRef.current = null;
      };

      const request: AutoChartRequest = {
        type: "analyze",
        requestId,
        samples: slice,
        sampleRate,
        bpm,
        stepsPerBeat: acSteps,
        sensitivity: acSensitivity,
        minGapSec: acMinGap,
      };
      worker.postMessage(request, [slice.buffer as ArrayBuffer]);
    },
    [acBpmText, acMinGap, acSensitivity, acSteps, resetAnalysis, storage],
  );

  const handleRunAnalysis = useCallback(() => {
    const mono = monoRef.current;
    if (!mono || !audioInfo) {
      setAnalysisError("Load a local audio file first — the auto-chart worker analyses decoded samples only.");
      return;
    }
    startAnalysis(
      { mono, sampleRate: audioInfo.sampleRate, durationSec: audioInfo.durationSec },
      false,
    );
  }, [audioInfo, startAnalysis]);

  const handleYouTubeImport = useCallback(async (overrideUrl?: string) => {
    if (!desktopBridge) {
      setYoutubeError(
        "YouTube import runs in the VeloKit Windows desktop app. In a browser tab, use Choose audio file below.",
      );
      return;
    }
    if (youtubeBusy) return;
    const rawUrl = (typeof overrideUrl === "string" ? overrideUrl : youtubeUrl).trim();
    if (!rawUrl) {
      setYoutubeError("Paste a YouTube video link first.");
      return;
    }
    setYoutubeBusy(true);
    setYoutubeError(null);
    try {
      const videoId = extractYouTubeVideoId(rawUrl);
      const chartId = videoId ? `yt-${videoId}` : null;

      // 1. Saved chart for this video: open it from local storage, no network at
      // all — unless it was written by the old spectral-flux detector. Those
      // charts are rebuilt with the drum model from the cached audio instead.
      let staleSaved: VeloKitChart | null = null;
      if (chartId) {
        const saved = storage.getCustomCharts().find((item) => item.id === chartId);
        if (saved) {
          const normalised = normalizeChart(saved);
          if (hasModelAutoChart(window.localStorage, chartId)) {
            setYoutubeStatus("Already downloaded earlier. Opening the saved chart…");
            pendingAutoApplyRef.current = false;
            resetAnalysis();
            monoRef.current = null;
            setAudioInfo(null);
            chartRef.current = normalised;
            setChart(normalised);
            setIsSaved(true);
            const stored = await loadChartAudio(chartId);
            if (stored) {
              try {
                const decoded = await decodeLocalAudio(stored.blob, stored.name);
                if (chartRef.current.id === chartId) {
                  monoRef.current = decoded.mono;
                  setAudioInfo(decoded.audio);
                }
                setMessage({
                  tone: "success",
                  text: `“${normalised.title}” is already downloaded. Reopened the saved chart (${normalised.notes.length} notes) with its cached audio — nothing was fetched again.`,
                });
              } catch (decodeError) {
                setMessage({
                  tone: "info",
                  text: `“${normalised.title}” was already imported. Reopened the saved chart, but the cached audio could not be decoded (${errorMessage(decodeError)}).`,
                });
              }
            } else {
              setMessage({
                tone: "info",
                text: `“${normalised.title}” was already imported. Reopened the saved chart (${normalised.notes.length} notes); the audio cache entry is missing, so press Import & chart again to fetch the audio once.`,
              });
            }
            return;
          }
          staleSaved = normalised;
          setYoutubeStatus("Saved chart came from the old detector. Re-transcribing with the drum model…");
        }
      }

      // 2. Cached audio: reuse the cache and skip yt-dlp entirely. Charts saved by
      // the old detector keep their title/artist but are re-transcribed from scratch.
      let reusedCache = false;
      let audioBlob: Blob | null = null;
      let audioName = "";
      let sourceTitle = "";
      let sourceArtist = "";
      let resolvedVideoId = videoId ?? "";
      if (chartId) {
        const stored = await loadChartAudio(chartId);
        if (stored) {
          reusedCache = true;
          audioBlob = stored.blob;
          audioName = stored.name;
          sourceTitle = staleSaved ? staleSaved.title : stored.name.replace(/\.[a-z0-9]{2,5}$/i, "");
          sourceArtist = staleSaved ? staleSaved.artist : "YouTube";
        }
      }

      if (!audioBlob) {
        setYoutubeStatus("Fetching the audio track with the local yt-dlp helper…");
        const response = await desktopBridge.importYouTube(rawUrl);
        if (!response.ok) throw new Error(response.error);
        const payload = response.data;
        if (!(payload.data instanceof ArrayBuffer) || payload.data.byteLength === 0) {
          throw new Error("The YouTube import returned no audio data.");
        }
        if (payload.data.byteLength > MAX_AUDIO_BYTES) {
          throw new Error("The imported audio is larger than the 200 MB studio limit.");
        }
        resolvedVideoId = payload.videoId;
        sourceTitle = payload.title;
        sourceArtist = payload.artist;
        const safeTitle = sanitizeFileName(payload.title, `youtube-${payload.videoId}`);
        audioName = `${safeTitle}.${payload.ext}`;
        audioBlob = new File([payload.data], audioName, { type: payload.mime });
      }

      setYoutubeStatus(
        reusedCache
          ? `Audio already cached. Decoding “${audioName}” locally…`
          : `Fetched “${sourceTitle}”. Decoding audio locally…`,
      );
      const { audio, mono } = await decodeLocalAudio(audioBlob, audioName);
      const durationSec = Math.round(audio.durationSec * 1000) / 1000;
      const base = staleSaved ?? chartRef.current;
      const candidate: VeloKitChart = {
        ...base,
        id: `yt-${resolvedVideoId || Date.now().toString(36)}`,
        title: (staleSaved ? base.title : sourceTitle || audioName).slice(0, 160),
        artist: (staleSaved ? base.artist : sourceArtist || "YouTube").slice(0, 160),
        license: "YouTube import for personal practice",
        audio: {
          mode: "local",
          durationSec: Math.max(MIN_AUDIO_SECONDS, durationSec),
          offsetMs: base.audio.offsetMs,
        },
        notes: [],
      };
      const validated = validateChart(candidate);
      if (!validated.valid || !validated.chart) {
        throw new Error(validated.errors[0]?.message ?? "Could not fit the chart to this audio.");
      }
      monoRef.current = mono;
      chartRef.current = validated.chart;
      setAudioInfo(audio);
      setChart(validated.chart);
      setIsSaved(false);
      resetAnalysis();
      if (!reusedCache && audioBlob instanceof File) {
        await saveChartAudio(validated.chart.id, audioBlob, { name: audioName });
      }
      setMessage({
        tone: "info",
        text: staleSaved
          ? `Rebuilding “${candidate.title}” with the drum model from the cached audio (${durationSec.toFixed(1)} s) — no download needed. Running auto-chart…`
          : reusedCache
            ? `Reusing cached audio for “${sourceTitle || audioName}” (${durationSec.toFixed(1)} s) — no download needed. Running auto-chart…`
            : `Imported “${sourceTitle}” from YouTube: ${durationSec.toFixed(1)} s, ${audio.sampleRate} Hz. Audio cached on this machine for Play. Running auto-chart…`,
      });
      setYoutubeStatus("Transcribing drums in the auto-chart worker…");
      startAnalysis({ mono, sampleRate: audio.sampleRate, durationSec: audio.durationSec }, true);
    } catch (error) {
      pendingAutoApplyRef.current = false;
      setYoutubeError(errorMessage(error));
    } finally {
      setYoutubeBusy(false);
      setYoutubeStatus(null);
    }
  }, [desktopBridge, youtubeBusy, youtubeUrl, resetAnalysis, startAnalysis, storage]);

  const handlePasteAndImport = useCallback(async () => {
    if (!desktopBridge || youtubeBusy || decoding) return;
    let text = "";
    try {
      text = (await navigator.clipboard.readText()).trim();
    } catch {
      setYoutubeError(
        "Could not read the clipboard. Click the link box and paste with Ctrl+V instead.",
      );
      return;
    }
    if (!text) {
      setYoutubeError("The clipboard is empty. Copy a YouTube link first, or paste it with Ctrl+V.");
      return;
    }
    const looksLikeLink =
      /^https?:\/\//i.test(text) || /^(www\.)?(youtube\.com|youtu\.be)\//i.test(text);
    if (!looksLikeLink) {
      setYoutubeError(
        "The clipboard does not look like a link. Copy the video address from your browser and press Paste & chart again.",
      );
      return;
    }
    setYoutubeUrl(text);
    if (youtubeError) setYoutubeError(null);
    await handleYouTubeImport(text);
  }, [decoding, desktopBridge, handleYouTubeImport, youtubeBusy, youtubeError]);

  const handleCancelAnalysis = useCallback(() => {
    pendingAutoApplyRef.current = false;
    workerRef.current?.terminate();
    workerRef.current = null;
    setAnalysisRunning(false);
    setAnalysisStage("Cancelled");
    setAnalysisNote("Analysis cancelled. Previous results, if any, were cleared.");
  }, []);

  const handleApplyOnsets = useCallback(
    (mode: "replace" | "append") => {
      const result = analysisResult;
      if (!result) return;
      if (result.onsets.length === 0) {
        setMessage({
          tone: "info",
          text: "No candidate hits to apply. Lower the sensitivity or import audio with clearer transients.",
        });
        return;
      }
      const merged = mergeOnsetsIntoChart(chart, result.onsets, mode);
      if (merged.error || !merged.chart) {
        setMessage({
          tone: "error",
          text: merged.error ?? "The auto-chart hits could not be applied.",
        });
        return;
      }
      const tempoRequested = Number(acBpmText);
      const useEstimate = !acBpmText.trim() || !(tempoRequested > 0);
      const chartToApply =
        mode === "replace"
          ? withEstimatedTempo(
              merged.chart,
              useEstimate ? result.estimatedBpm : null,
              result.gridOriginSec,
            )
          : merged.chart;
      chartRef.current = chartToApply;
      setChart(chartToApply);
      if (result.engine === "model" && mode === "replace") {
        markModelAutoChart(window.localStorage, chartToApply.id);
      }
      const tempoNote =
        chartToApply.tempo.bpm !== merged.chart.tempo.bpm
          ? ` Tempo set to ${chartToApply.tempo.bpm} BPM from the detected hits.`
          : "";
      const gridNote =
        chartToApply.tempo.originSec !== merged.chart.tempo.originSec
          ? ` Beat grid aligned to the song's first downbeat at ${chartToApply.tempo.originSec?.toFixed(3)} s.`
          : "";
      setMessage({
        tone: "success",
        text: `${mode === "replace" ? "Replaced the chart with" : "Added"} ${merged.added} hit${merged.added === 1 ? "" : "s"}${
          merged.skipped > 0
            ? ` (${merged.skipped} skipped: same pad within ${Math.round(MIN_SAME_PAD_GAP_SEC * 1000)} ms)`
            : ""
        }.${tempoNote}${gridNote} Review every hit on the timeline and fix pad labels before saving.`,
      });
    },
    [acBpmText, analysisResult, chart],
  );

  const handleUseEstimatedTempo = useCallback(() => {
    const estimated = analysisResult?.estimatedBpm;
    if (!estimated || !Number.isFinite(estimated)) return;
    const next = withEstimatedTempo(chart, estimated, analysisResult?.gridOriginSec);
    if (next === chart && Math.abs(chart.tempo.bpm - estimated) > 0.01) {
      setMessage({ tone: "error", text: "Tempo could not be applied." });
      return;
    }
    setChart(next);
    setMessage({
      tone: "success",
      text: `Chart tempo set to ${next.tempo.bpm} BPM from the estimated value${
        next.tempo.originSec !== undefined
          ? ` with the beat grid starting at ${next.tempo.originSec.toFixed(3)} s`
          : ""
      }. Re-snap notes with the aligned grid as needed.`,
    });
  }, [analysisResult, chart]);

  const handleOpenInPlay = useCallback(() => {
    try {
      const saved = storage.saveCustomChart(chart);
      setSavedCharts(storage.getCustomCharts());
      setIsSaved(true);
      window.location.assign(`/play?custom=${encodeURIComponent(saved.id)}`);
    } catch (error) {
      setMessage({ tone: "error", text: `Could not open in Play: ${errorMessage(error)}` });
    }
  }, [chart, storage]);

  const audioLabel = useMemo(() => {
    if (audioInfo) return audioInfo.name;
    if (chart.audio.mode === "local") return "local audio — loading from cache or re-upload";
    if (chart.audio.mode === "url") return "audio URL reference";
    return null;
  }, [audioInfo, chart.audio.mode]);

  const progressPct = Math.round(analysisProgress * 100);
  const previewOnsets: AutoChartOnset[] = analysisResult ? analysisResult.onsets.slice(0, 6) : [];
  const establishedSave = isSaved || savedCharts.some((item) => item.id === chart.id);

  return (
    <div className="page-shell">
      <div className="page-heading">
        <div>
          <span className="eyebrow">Chart studio</span>
          <h1>Build a chart on the waveform timeline</h1>
          <p>
            Turn a song into a playable drum chart without reading music. Paste a YouTube link in
            the Windows app or choose an audio file, let auto-chart place the first hits, then press
            Open in Play — no editing needed to start. Nothing you load here leaves your machine.
          </p>
        </div>
        <div className="button-row">
          <button type="button" className="btn btn-chip" onClick={handleNewChart}>
            New blank chart
          </button>
          <button type="button" className="btn btn-chip" onClick={() => downloadChartAsJson(chart)}>
            Export .velokit.json
          </button>
          <button type="button" className="btn btn-primary" onClick={handleSaveChart}>
            {establishedSave ? "Save changes" : "Save to browser"}
          </button>
          <button type="button" className="btn btn-chip" onClick={handleOpenInPlay}>
            Open in Play →
          </button>
        </div>
      </div>

      {message ? (
        <div
          className={
            message.tone === "error"
              ? "inline-alert"
              : message.tone === "success"
                ? "inline-success"
                : "inline-info"
          }
          role={message.tone === "error" ? "alert" : "status"}
          style={{ marginBottom: 14, display: "flex", justifyContent: "space-between", alignItems: "center", gap: 12 }}
        >
          <span>{message.text}</span>
          <button
            type="button"
            className="btn btn-chip btn-ghost"
            onClick={() => setMessage(null)}
            aria-label="Dismiss studio message"
          >
            Dismiss
          </button>
        </div>
      ) : null}

      <div className="studio-quickstart" role="note" aria-label="Quick start for new users">
        <strong>New here? The easy path:</strong>
        <ol>
          <li>
            {desktopBridge
              ? "Paste a YouTube link with Paste & chart, or choose an audio file."
              : "Choose an audio file, or drag it into the box."}
          </li>
          <li>
            Wait for auto-chart to finish
            {desktopBridge ? " (it starts by itself after a link import)" : ", then press Run auto-chart"}.
          </li>
          <li>Press Open in Play. You can fix wrong pad labels later, or just start playing.</li>
        </ol>
      </div>

      <div className="studio-layout">
        <div className="studio-main">
          <section className="studio-panel" aria-labelledby="studio-audio-title">
            <div className="studio-panel-head">
              <div>
                <span className="eyebrow">Step 1</span>
                <h2 id="studio-audio-title">Audio source</h2>
                <p>
                  WAV, MP3, FLAC or OGG up to 200 MB and {MAX_AUDIO_SECONDS / 60} minutes, or a
                  YouTube video link in the Windows desktop app. Decoded locally into mono peaks for
                  the waveform strip and {ANALYSIS_SAMPLE_RATE / 1000} kHz samples for analysis.
                </p>
              </div>
              <div className="button-row">
                <button
                  type="button"
                  className="btn btn-chip"
                  onClick={() => fileInputRef.current?.click()}
                  disabled={decoding}
                >
                  {decoding ? "Decoding…" : audioInfo ? "Replace audio" : "Choose audio file"}
                </button>
              </div>
            </div>

            <div
              className={`dropzone${dragActive ? " is-dragging" : ""}`}
              onDragOver={(event) => {
                event.preventDefault();
                setDragActive(true);
              }}
              onDragLeave={() => setDragActive(false)}
              onDrop={handleDrop}
            >
              <div className="dropzone-copy">
                <strong>{audioInfo ? audioInfo.name : "Drag an audio file here"}</strong>
                <span>
                  {audioInfo
                    ? "Peaks are aligned with the timeline below. The chart duration follows this audio."
                    : "No local audio loaded yet. You can still edit a synth-only chart, import MIDI in Play, or start from a starter copy."}
                </span>
              </div>
              <button
                type="button"
                className="btn btn-chip"
                onClick={() => fileInputRef.current?.click()}
                disabled={decoding}
              >
                Browse files
              </button>
              <input
                ref={fileInputRef}
                type="file"
                className="sr-only"
                accept=".wav,.mp3,.flac,.ogg,.m4a,.aac,audio/*"
                onChange={handleFileInput}
                tabIndex={-1}
                aria-hidden="true"
              />
            </div>

            <div className="youtube-import" aria-labelledby="studio-youtube-title">
              <div className="youtube-import-head">
                <div>
                  <strong id="studio-youtube-title">Import from YouTube link</strong>
                  <span className="field-hint">
                    {desktopBridge
                      ? YOUTUBE_IMPORT_HINT
                      : "Paste a YouTube link in the VeloKit Windows desktop app to fetch its audio, cache it for Play and auto-chart it. The browser build accepts local files only."}
                  </span>
                </div>
                <span className={`youtube-badge${desktopBridge ? " is-desktop" : ""}`}>
                  {desktopBridge ? "Desktop app" : "Desktop only"}
                </span>
              </div>
              <form
                className="youtube-import-form"
                onSubmit={(event) => {
                  event.preventDefault();
                  void handleYouTubeImport();
                }}
              >
                <label className="sr-only" htmlFor="studio-youtube-url">
                  YouTube video link
                </label>
                <input
                  id="studio-youtube-url"
                  type="text"
                  inputMode="url"
                  autoComplete="off"
                  spellCheck={false}
                  placeholder="https://www.youtube.com/watch?v=…"
                  value={youtubeUrl}
                  onChange={(event) => {
                    setYoutubeUrl(event.target.value);
                    if (youtubeError) setYoutubeError(null);
                  }}
                  disabled={youtubeBusy || decoding}
                  aria-label="YouTube video link"
                />
                <button
                  type="button"
                  className="btn btn-chip"
                  onClick={() => void handlePasteAndImport()}
                  disabled={!desktopBridge || youtubeBusy || decoding}
                  title="Read a copied YouTube link from your clipboard and start the import right away"
                >
                  Paste &amp; chart
                </button>
                <button
                  type="submit"
                  className="btn btn-primary"
                  disabled={!desktopBridge || youtubeBusy || decoding}
                >
                  {youtubeBusy ? "Importing…" : "Import & chart"}
                </button>
              </form>
              {desktopBridge ? (
                <p className="field-hint">
                  Copy the video&apos;s address in your browser, then press <strong>Paste &amp; chart</strong> —
                  or paste it into the box with Ctrl+V. A public video up to 15 minutes works best.
                </p>
              ) : null}
              {!desktopBridge ? (
                <p className="field-hint">
                  Running in a browser tab.{" "}
                  <a
                    className="text-link"
                    href={DESKTOP_RELEASES_URL}
                    target="_blank"
                    rel="noopener noreferrer"
                  >
                    Download the Windows app →
                  </a>
                </p>
              ) : null}
              {youtubeStatus ? (
                <p className="inline-info" role="status">
                  {youtubeStatus}
                </p>
              ) : null}
              {youtubeError ? (
                <p className="inline-alert" role="alert">
                  {youtubeError}
                </p>
              ) : null}
            </div>

            {audioInfo ? (
              <div className="wave-meta">
                <span>
                  Duration <strong>{audioInfo.durationSec.toFixed(2)} s</strong>
                </span>
                <span>
                  Rate <strong>{audioInfo.sampleRate} Hz</strong>
                </span>
                <span>
                  Channels <strong>{audioInfo.channels}</strong>
                </span>
                <span>
                  Peaks <strong>{audioInfo.peaks.length}</strong>
                </span>
                <span>
                  Chart duration <strong>{chart.audio.durationSec.toFixed(2)} s</strong>
                </span>
              </div>
            ) : null}
          </section>

          <ChartTimelineEditor
            chart={chart}
            onChange={handleChartChange}
            peaks={audioInfo?.peaks ?? null}
            audioLabel={audioLabel}
          />
        </div>

        <aside className="studio-sidebar" aria-label="Studio tools">
          <section className="studio-panel" aria-labelledby="studio-details-title">
            <div className="studio-panel-head">
              <div>
                <span className="eyebrow">Step 2</span>
                <h2 id="studio-details-title">Chart details</h2>
              </div>
            </div>
            <DetailsForm chart={chart} onApply={handleApplyDetails} />
          </section>

          <section className="studio-panel" aria-labelledby="studio-auto-title">
            <div className="studio-panel-head">
              <div>
                <span className="eyebrow">Step 3 · optional</span>
                <h2 id="studio-auto-title">Experimental auto-chart</h2>
              </div>
            </div>

            <p className="ac-warning" role="note">
              <strong>Local drum transcription.</strong> {APPROXIMATE_TRANSCRIPTION_WARNING}
            </p>

            <div className="ac-grid studio-form-grid">
              <label className="field">
                <span className="control-label">Tempo (BPM)</span>
                <input
                  type="number"
                  min={0}
                  max={400}
                  step={1}
                  value={acBpmText}
                  onChange={(event) => setAcBpmText(event.target.value)}
                  aria-label="Auto-chart tempo, zero estimates from audio"
                />
                <span className="field-hint">0 estimates tempo from the detected hits.</span>
              </label>
              <label className="field">
                <span className="control-label">Grid snap</span>
                <select value={acSteps} onChange={(event) => setAcSteps(Number(event.target.value))}>
                  {STEPS_PER_BEAT_OPTIONS.map((option) => (
                    <option key={option.value} value={option.value}>
                      {option.label}
                    </option>
                  ))}
                </select>
              </label>
              <label className="field">
                <span className="control-label">Sensitivity · {acSensitivity.toFixed(2)}×</span>
                <input
                  type="range"
                  min={0.25}
                  max={4}
                  step={0.05}
                  value={acSensitivity}
                  onChange={(event) => setAcSensitivity(Number(event.target.value))}
                />
                <span className="field-hint">Higher catches quieter ghost notes and more noise.</span>
              </label>
              <label className="field">
                <span className="control-label">Minimum gap</span>
                <select value={acMinGap} onChange={(event) => setAcMinGap(Number(event.target.value))}>
                  {MIN_GAP_OPTIONS.map((gap) => (
                    <option key={gap} value={gap}>
                      {Math.round(gap * 1000)} ms
                    </option>
                  ))}
                </select>
              </label>
            </div>

            <div className="button-row">
              <button
                type="button"
                className="btn btn-primary"
                onClick={handleRunAnalysis}
                disabled={!audioInfo || analysisRunning || decoding}
                title={
                  audioInfo
                    ? "Run onset detection in a Web Worker"
                    : "Load a local audio file first"
                }
              >
                {analysisRunning ? "Analyzing…" : "Run auto-chart"}
              </button>
              {analysisRunning ? (
                <button type="button" className="btn btn-chip" onClick={handleCancelAnalysis}>
                  Cancel
                </button>
              ) : null}
            </div>

            {analysisRunning || analysisProgress > 0 ? (
              <div>
                <div
                  className="ac-progress"
                  role="progressbar"
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={progressPct}
                  aria-label="Auto-chart analysis progress"
                >
                  <div className="ac-progress-fill" style={{ width: `${progressPct}%` }} />
                </div>
                <div className="ac-stats" style={{ marginTop: 6 }}>
                  <span>{analysisStage || "Working"}</span>
                  <span>
                    <strong>{progressPct}%</strong>
                  </span>
                </div>
              </div>
            ) : null}

            {analysisError ? (
              <p className="inline-alert" role="alert">
                {analysisError}
              </p>
            ) : null}

            {analysisNote ? (
              <p className="inline-info" role="status">
                {analysisNote}
              </p>
            ) : null}

            {analysisResult ? (
              <div className="field">
                <div className="ac-stats">
                  <span>
                    Engine <strong>{engineLabel(analysisResult.engine)}</strong>
                  </span>
                  <span>
                    Hits <strong>{analysisResult.onsets.length}</strong>
                  </span>
                  <span>
                    Analyzed <strong>{analysisResult.analyzedSec.toFixed(1)} s</strong>
                  </span>
                  <span>
                    {analysisResult.engine === "model" ? (
                      <>
                        Frames <strong>50 fps</strong> ({analysisResult.hopSize} ms)
                      </>
                    ) : (
                      <>
                        FFT <strong>{analysisResult.frameSize}</strong> / hop{" "}
                        <strong>{analysisResult.hopSize}</strong>
                      </>
                    )}
                  </span>
                  <span>
                    Tempo est.{" "}
                    <strong>
                      {analysisResult.estimatedBpm !== null
                        ? `${analysisResult.estimatedBpm.toFixed(1)} BPM`
                        : "n/a"}
                    </strong>
                  </span>
                </div>

                <p className="ac-warning">
                  {analysisResult.engine === "model"
                    ? analysisResult.warning
                    : FALLBACK_TRANSCRIPTION_WARNING}
                </p>

                {previewOnsets.length > 0 ? (
                  <div className="wave-meta">
                    {previewOnsets.map((onset, index) => (
                      <span key={`${onset.timeSec.toFixed(3)}-${onset.pad}-${index}`}>
                        {onset.timeSec.toFixed(2)} s ·{" "}
                        <strong>{PAD_REGISTRY[onset.pad].shortLabel}</strong> · v{" "}
                        {onset.velocity.toFixed(2)}
                      </span>
                    ))}
                    {analysisResult.onsets.length > previewOnsets.length ? (
                      <span>+{analysisResult.onsets.length - previewOnsets.length} more</span>
                    ) : null}
                  </div>
                ) : null}

                <div className="button-row">
                  <button
                    type="button"
                    className="btn btn-primary"
                    onClick={() => handleApplyOnsets("replace")}
                    disabled={analysisResult.onsets.length === 0}
                  >
                    Replace notes with hits
                  </button>
                  <button
                    type="button"
                    className="btn btn-chip"
                    onClick={() => handleApplyOnsets("append")}
                    disabled={analysisResult.onsets.length === 0}
                  >
                    Add hits to timeline
                  </button>
                  {analysisResult.estimatedBpm !== null ? (
                    <button
                      type="button"
                      className="btn btn-chip"
                      onClick={handleUseEstimatedTempo}
                    >
                      Use {Math.round(analysisResult.estimatedBpm * 10) / 10} BPM
                    </button>
                  ) : null}
                </div>
                <p className="telemetry-note">
                  {analysisResult.engine === "model"
                    ? "Hits are decoded from the Dettato drum-kit model: kick, snare, closed and open hi-hat, high / mid / floor toms, crash left / right and ride. Left and right crashes come from the same cymbal class, and toms are folded from GM tom keys. Grid snapping is off by default so hits keep the song's real timing."
                    : "Fallback mode: hits are assigned to kick, snare, closed hi-hat, or high / mid / floor toms from five coarse frequency bands. Cymbals other than closed hi-hat are never guessed — add crash and ride hits yourself."}
                </p>
              </div>
            ) : null}

            <p className="worklet-note">
              The worker runs the Dettato drum model (<code>/models/dettato-drums.onnx</code> with
              ONNX Runtime Web) locally in a Web Worker, in 28 s windows over the full song. If the
              model assets are missing it falls back to <code>/wasm/velokit_dsp.js</code> (built
              from <code>crates/velokit-dsp</code>) and then to the built-in TypeScript FFT mirror.
            </p>
          </section>

          <section className="studio-panel" aria-labelledby="studio-saved-title">
            <div className="studio-panel-head">
              <div>
                <span className="eyebrow">Library</span>
                <h2 id="studio-saved-title">Saved in this browser</h2>
              </div>
            </div>
            {savedCharts.length === 0 ? (
              <p className="empty-note">
                No saved charts yet. Press “Save to browser” to keep the chart in local storage.
              </p>
            ) : (
              <div className="saved-list">
                {savedCharts.map((item) => (
                  <div key={item.id} className="saved-item">
                    <div className="saved-item-main">
                      <strong title={item.title}>{item.title}</strong>
                      <span>
                        {item.notes.length} notes · {item.tempo.bpm} BPM ·{" "}
                        {item.audio.mode === "local"
                          ? "local audio"
                          : item.audio.mode === "url"
                            ? "audio URL"
                            : "synth"}
                        {item.id === chart.id ? " · open" : ""}
                      </span>
                    </div>
                    <div className="saved-item-actions">
                      <button
                        type="button"
                        className="btn btn-chip"
                        onClick={() => handleOpenSaved(item)}
                      >
                        Open
                      </button>
                      <Link href={`/play?custom=${encodeURIComponent(item.id)}`} className="btn btn-chip">
                        Play
                      </Link>
                      <button
                        type="button"
                        className="btn btn-chip btn-danger"
                        onClick={() => handleDeleteSaved(item)}
                        aria-label={`Delete ${item.title}`}
                      >
                        Delete
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}
            <p className="worklet-note">
              Charts are stored as validated <code>.velokit.json</code> records in{" "}
              <code>localStorage</code>. Imported local audio is cached in this browser&apos;s{" "}
              <code>IndexedDB</code> (up to 160 MB per chart when space allows), so Studio and Play
              can preload it on this machine without another upload.
            </p>
          </section>
        </aside>
      </div>
    </div>
  );
}

export default function StudioPage() {
  return (
    <ErrorBoundary title="The chart studio hit a sour note.">
      <Suspense
        fallback={
          <div className="page-shell">
            <p className="inline-info" role="status">
              Loading the chart studio…
            </p>
          </div>
        }
      >
        <ChartStudio />
      </Suspense>
    </ErrorBoundary>
  );
}
