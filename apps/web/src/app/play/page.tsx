"use client";

import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  DRUM_PAD_IDS,
  PAD_DEFINITIONS,
  STARTER_GROOVES,
  cloneStarterGroove,
  filterChartByPad,
  formatKeyCode,
  isDrumPadId,
  type DrumPadId,
  type MidiMapping,
  type VeloKitChart,
} from "@velokit/chart-schema";
import { AudioEngine, type EngineEvent, type TransportState } from "@/audio/AudioEngine";
import { ACOUSTIC_KIT_CREDIT } from "@/audio/DrumKitSamples";
import { StrumCanvas } from "@/components/StrumCanvas";
import { SongPartsPanel } from "@/components/SongPartsPanel";
import { CoachBar } from "@/components/CoachBar";
import {
  buildSongParts,
  buildStrumGroups,
  findStrumGroup,
  formatPartTime,
  type SongPart,
  type StrumGroup,
} from "@/lib/songParts";
import {
  HitDetector,
  createEmptySummary,
  type DetectorEvent,
  type DetectorSummary,
} from "@/engine/HitDetector";
import { MidiBridge, midiBridge, type MidiBridgeState } from "@/engine/MidiBridge";
import { parseMidiFile } from "@/engine/midiFile";
import { importMidiWithWasm, preloadVelokitCore } from "@/wasm/velokitCore";
import {
  VeloKitStorage,
  createDefaultSettings,
  type VeloKitSettings,
} from "@/engine/Storage";
import { loadChartAudio, saveChartAudio } from "@/engine/audioLibrary";
import { HighwayCanvas, type HighwayHandle } from "@/components/HighwayCanvas";
import { DrumKitSvg, type DrumKitHandle } from "@/components/DrumKitSvg";
import {
  PRACTICE_SPEEDS,
  TransportBar,
  formatTransportTime,
} from "@/components/TransportBar";
import { TelemetryPanel } from "@/components/TelemetryPanel";
import { CalibrationModal, type CalibrationResult } from "@/components/CalibrationModal";
import { MidiLearnModal } from "@/components/MidiLearnModal";
import { downloadChartAsJson } from "@/components/ChartTimelineEditor";
import { ErrorBoundary } from "@/components/ErrorBoundary";

type ChartSource = "starter" | "custom";
type NoticeTone = "info" | "success" | "error";

interface Notice {
  tone: NoticeTone;
  text: string;
}

const MAX_AUDIO_BYTES = 200 * 1024 * 1024;
const MAX_MIDI_BYTES = 5 * 1024 * 1024;
const DEFAULT_GROOVE_ID = "pocket-backbeat";
const EASY_SPEED = 0.65;
const COUNT_IN_KEY = "velokit.count-in.v1";
const VIEW_MODE_KEY = "velokit.view-mode.v1";
const SPEED_OPTIONS: readonly number[] = PRACTICE_SPEEDS;
type PlayViewMode = "strum" | "highway";
type KitStatus = "loading" | "recorded" | "synth";
const PAD_ORDER: readonly DrumPadId[] = DRUM_PAD_IDS;

function parseFiniteNumber(raw: string | null): number | null {
  if (raw === null || raw.trim() === "") return null;
  const value = Number(raw);
  return Number.isFinite(value) ? value : null;
}

function isTypingTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return (
    target.tagName === "INPUT" ||
    target.tagName === "TEXTAREA" ||
    target.tagName === "SELECT" ||
    target.isContentEditable
  );
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : "Unexpected error";
}

function describeMidiState(state: MidiBridgeState): string {
  if (state.permission === "granted") {
    const connected = state.devices.filter((device) => device.state === "connected").length;
    if (connected > 0) return `MIDI · ${connected} input${connected === 1 ? "" : "s"} connected`;
    return "MIDI · no inputs detected";
  }
  if (state.permission === "requesting") return "MIDI · waiting for permission";
  if (state.permission === "denied") return "MIDI · permission denied";
  if (state.permission === "unsupported") return "MIDI · not supported in this browser";
  return "Keyboard ready";
}

function safeEventTimestamp(timeStamp: number): number {
  const now = performance.now();
  if (!Number.isFinite(timeStamp) || timeStamp > now + 1_000 || timeStamp < now - 60_000) {
    return now;
  }
  return timeStamp;
}

function PlayStudio() {
  const searchParams = useSearchParams();

  const queryGroove = searchParams.get("groove");
  const queryCustom = searchParams.get("custom");
  const queryEasy = searchParams.get("easy") === "1";
  const querySpeedRaw = parseFiniteNumber(searchParams.get("speed"));
  const queryPad = searchParams.get("pad");
  const queryView = searchParams.get("view");
  const queryLoop = searchParams.get("loop") === "1";
  const queryLoopA = parseFiniteNumber(searchParams.get("a"));
  const queryLoopB = parseFiniteNumber(searchParams.get("b"));

  const storageRef = useRef<VeloKitStorage | null>(null);
  if (!storageRef.current) storageRef.current = new VeloKitStorage();
  const storage = storageRef.current;

  const [hydrated, setHydrated] = useState(false);
  const [chartSource, setChartSource] = useState<ChartSource>("starter");
  const [baseChart, setBaseChart] = useState<VeloKitChart>(() => {
    const candidate = queryGroove
      ? STARTER_GROOVES.find((groove) => groove.id === queryGroove)
      : undefined;
    return cloneStarterGroove(candidate ? candidate.id : DEFAULT_GROOVE_ID);
  });
  const [customCharts, setCustomCharts] = useState<VeloKitChart[]>([]);
  const [settings, setSettings] = useState<VeloKitSettings>(() => createDefaultSettings());
  const [transportState, setTransportState] = useState<TransportState>("stopped");
  const [speed, setSpeed] = useState<number>(() =>
    querySpeedRaw !== null && SPEED_OPTIONS.includes(querySpeedRaw)
      ? querySpeedRaw
      : queryEasy
        ? EASY_SPEED
        : 1,
  );
  const [chartOffsetMs, setChartOffsetMs] = useState<number>(() => baseChart.audio.offsetMs);
  const [loopEnabled, setLoopEnabled] = useState<boolean>(queryLoop);
  const [loopStartSec, setLoopStartSec] = useState<number | null>(() =>
    queryLoopA !== null && queryLoopA >= 0 ? queryLoopA : null,
  );
  const [loopEndSec, setLoopEndSec] = useState<number | null>(() =>
    queryLoopB !== null && queryLoopB > 0 ? queryLoopB : null,
  );
  const [activePadFilter, setActivePadFilter] = useState<DrumPadId | null>(() =>
    isDrumPadId(queryPad) ? queryPad : null,
  );
  const [telemetryOpen, setTelemetryOpen] = useState(false);
  const [calibrationOpen, setCalibrationOpen] = useState(false);
  const [midiLearnOpen, setMidiLearnOpen] = useState(false);
  const [summary, setSummary] = useState<DetectorSummary>(() => createEmptySummary(0));
  const [audioName, setAudioName] = useState<string | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [midiSummary, setMidiSummary] = useState("Keyboard ready");
  const [shareCopied, setShareCopied] = useState(false);
  const [countInEnabled, setCountInEnabled] = useState(true);
  const [countIn, setCountIn] = useState({
    active: false,
    beatsRemaining: 0,
    beatsTotal: 4,
  });
  // Recorded/imported songs start with synthetic guide hits off so VeloKit never
  // layers drums over a track that has none. Starter grooves keep the stored setting.
  const [audioGuide, setAudioGuide] = useState(false);
  // Strum view is the default: one lane, timestamped blocks, one key/tap per chord.
  const [viewMode, setViewMode] = useState<PlayViewMode>(
    queryView === "highway" ? "highway" : "strum",
  );
  const [kitStatus, setKitStatus] = useState<KitStatus>("loading");
  const [activePartIndex, setActivePartIndex] = useState(0);

  const engineRef = useRef<AudioEngine | null>(null);
  const detectorRef = useRef<HitDetector | null>(null);
  const highwayRef = useRef<HighwayHandle | null>(null);
  const kitRef = useRef<DrumKitHandle | null>(null);
  const timeDisplayRef = useRef<HTMLSpanElement | null>(null);

  const practiceChart = useMemo(
    () => filterChartByPad(baseChart, activePadFilter),
    [baseChart, activePadFilter],
  );
  const chartHasRecordedAudio = baseChart.audio.mode !== "synth";
  const effectiveGuide = chartHasRecordedAudio ? audioGuide : settings.guide;
  const easyMode =
    speed === EASY_SPEED && settings.metronome && (chartHasRecordedAudio || settings.guide);
  const songParts = useMemo(() => buildSongParts(practiceChart), [practiceChart]);
  const strumGroups = useMemo(() => buildStrumGroups(practiceChart.notes), [practiceChart]);
  const practiceChartRef = useRef(practiceChart);
  practiceChartRef.current = practiceChart;
  const songPartsRef = useRef(songParts);
  songPartsRef.current = songParts;
  const strumGroupsRef = useRef(strumGroups);
  strumGroupsRef.current = strumGroups;
  const viewModeRef = useRef(viewMode);
  viewModeRef.current = viewMode;
  const settingsRef = useRef(settings);
  settingsRef.current = settings;
  const overlayOpenRef = useRef(calibrationOpen || midiLearnOpen);
  overlayOpenRef.current = calibrationOpen || midiLearnOpen;

  const sessionStartRef = useRef<string | null>(null);
  const sessionSavedRef = useRef(false);
  const shareTimerRef = useRef<number | null>(null);

  const keyHints = useMemo(() => {
    const hints: Partial<Record<DrumPadId, string>> = {};
    for (const pad of PAD_ORDER) {
      const codes = settings.keybinds[pad];
      const first = codes?.[0];
      if (first) hints[pad] = formatKeyCode(first);
    }
    return hints;
  }, [settings.keybinds]);

  // -------------------------------------------------------------------------
  // Latest-callback refs (engine/detector subscriptions never need re-binding)
  // -------------------------------------------------------------------------

  const engineEventRef = useRef<(event: EngineEvent) => void>(() => undefined);
  const detectorEventRef = useRef<(event: DetectorEvent, next: DetectorSummary) => void>(
    () => undefined,
  );
  const handlePadPressRef = useRef<
    (pad: DrumPadId, velocity: number, perfMs: number) => void
  >(() => undefined);
  const handleStrumRef = useRef<(perfMs: number) => void>(() => undefined);
  const togglePlayRef = useRef<() => void>(() => undefined);
  const finalizeSessionRef = useRef<() => void>(() => undefined);

  const finalizeSession = useCallback(() => {
    if (sessionSavedRef.current) return;
    const detector = detectorRef.current;
    const engine = engineRef.current;
    const startedAt = sessionStartRef.current;
    if (!detector || !engine || !startedAt) return;
    const snapshot = detector.getSummary();
    if (snapshot.judged <= 0) return;
    sessionSavedRef.current = true;
    const chart = practiceChartRef.current;
    try {
      storage.addPracticeSession({
        id: `session-${Date.now().toString(36)}`,
        chartId: chart.id,
        chartTitle: chart.title,
        startedAt,
        endedAt: new Date().toISOString(),
        speed: engine.getPlaybackRate(),
        score: snapshot.score,
        accuracyPct: Math.round(snapshot.accuracyPct * 10) / 10,
        maxCombo: snapshot.maxCombo,
        counts: { ...snapshot.counts },
        averageDeltaMs: snapshot.averageDeltaMs,
        rushingMs: snapshot.rushingMs,
        draggingMs: snapshot.draggingMs,
        strayPresses: snapshot.strayPresses,
      });
    } catch {
      // Persistence is best-effort; a full localStorage must never interrupt practice.
    }
  }, [storage]);
  finalizeSessionRef.current = finalizeSession;

  const handleEngineEvent = useCallback((event: EngineEvent) => {
    const detector = detectorRef.current;
    const syncSummary = (): void => {
      if (detector) setSummary(detector.getSummary());
    };
    if (event.type === "state") {
      setTransportState(event.state);
      if (event.state === "playing") {
        if (!sessionStartRef.current) {
          sessionStartRef.current = new Date().toISOString();
          sessionSavedRef.current = false;
          detector?.resetAt(event.songTimeSec);
          syncSummary();
          highwayRef.current?.clearPulses();
          kitRef.current?.setOpenHat(false);
        }
      } else if (event.state === "stopped") {
        finalizeSessionRef.current();
        sessionStartRef.current = null;
        sessionSavedRef.current = false;
      }
      return;
    }
    if (event.type === "seek") {
      detector?.resetAt(event.songTimeSec);
      syncSummary();
      highwayRef.current?.clearPulses();
      kitRef.current?.setOpenHat(false);
      return;
    }
    if (event.type === "loop") {
      detector?.resetRange(event.loop.startSec, event.loop.endSec);
      syncSummary();
      highwayRef.current?.clearPulses();
      return;
    }
    if (event.type === "countin") {
      setCountIn({
        active: event.active,
        beatsRemaining: event.beatsRemaining,
        beatsTotal: event.beatsTotal,
      });
      return;
    }
    if (event.type === "ended") {
      finalizeSessionRef.current();
      sessionStartRef.current = null;
      sessionSavedRef.current = false;
    }
  }, []);
  engineEventRef.current = handleEngineEvent;

  const handleDetectorEvent = useCallback(
    (event: DetectorEvent, nextSummary: DetectorSummary) => {
      setSummary(nextSummary);
      if (event.kind !== "note") return;
      highwayRef.current?.pulse(event.pad, event.grade, event.deltaMs);
      kitRef.current?.pulse(event.pad, event.grade, event.hand);
      if (event.grade !== "miss") {
        if (event.pad === "hihat_open") kitRef.current?.setOpenHat(true);
        if (event.pad === "hihat_closed") kitRef.current?.setOpenHat(false);
      }
    },
    [],
  );
  detectorEventRef.current = handleDetectorEvent;

  const handlePadPress = useCallback(
    (pad: DrumPadId, velocity: number, performanceTimeMs: number) => {
      if (overlayOpenRef.current) return;
      const engine = engineRef.current;
      if (!engine) return;
      const pressTime = safeEventTimestamp(performanceTimeMs);
      const pressSongTime = engine.performanceTimeToSongTime(pressTime);
      engine.triggerPad(pad, velocity);
      const detector = detectorRef.current;
      if (engine.isPlaying() && detector && !engine.isCountingIn()) {
        const result = detector.press(pad, pressSongTime, engine.getSongTime(), velocity);
        if (!result.matched) kitRef.current?.pulse(pad);
      } else {
        kitRef.current?.pulse(pad);
        if (pad === "hihat_open") kitRef.current?.setOpenHat(true);
        if (pad === "hihat_closed") kitRef.current?.setOpenHat(false);
      }
    },
    [],
  );
  handlePadPressRef.current = handlePadPress;

  /**
   * Strum input: finds the chord block nearest the strum time and fires every drum in it
   * through the normal pad path, so the recorded kit sounds and the detector scores each
   * note. Outside the snap window the press is ignored (no stray drum noise).
   */
  const handleStrum = useCallback((performanceTimeMs: number) => {
    const engine = engineRef.current;
    if (!engine || engine.isCountingIn()) return;
    const pressTime = safeEventTimestamp(performanceTimeMs);
    const songTime = engine.performanceTimeToSongTime(pressTime);
    const groups = strumGroupsRef.current;
    const index = findStrumGroup(groups, songTime);
    if (index < 0) return;
    const group: StrumGroup | undefined = groups[index];
    if (!group) return;
    for (const note of group.notes) {
      handlePadPressRef.current(note.pad, Math.max(0.45, note.velocity), pressTime);
    }
  }, []);
  handleStrumRef.current = handleStrum;

  const handlePlayPause = useCallback(() => {
    const engine = engineRef.current;
    if (!engine) return;
    if (engine.isPlaying()) {
      engine.pause();
      return;
    }
    void engine
      .play()
      .then(() => {
        if (!engine.isPlaying()) {
          setNotice({
            tone: "error",
            text: "Audio could not start. Allow this tab to play sound, then press Play again.",
          });
        } else {
          setNotice((current) => (current?.tone === "error" ? null : current));
        }
      })
      .catch((error: unknown) => {
        setNotice({ tone: "error", text: `Playback failed: ${errorMessage(error)}` });
      });
  }, []);
  togglePlayRef.current = handlePlayPause;

  // -------------------------------------------------------------------------
  // Engine + detector lifecycle
  // -------------------------------------------------------------------------

  useEffect(() => {
    const engine = new AudioEngine();
    engineRef.current = engine;
    engine.setOffsets({
      audioOffsetMs: settingsRef.current.audioOffsetMs,
      inputOffsetMs: settingsRef.current.inputOffsetMs,
    });
    engine.setMetronome(settingsRef.current.metronome);
    engine.setGuide(settingsRef.current.guide);
    const detector = new HitDetector(practiceChartRef.current, {
      audioOffsetMs: settingsRef.current.audioOffsetMs,
      inputOffsetMs: settingsRef.current.inputOffsetMs,
    });
    detectorRef.current = detector;
    setSummary(detector.getSummary());
    const unsubscribeEngine = engine.subscribe((event) => engineEventRef.current(event));
    const unsubscribeDetector = detector.subscribe((event, nextSummary) =>
      detectorEventRef.current(event, nextSummary),
    );
    // Warm the recorded drum kit in the background so the first Play already uses it.
    void engine
      .warmKit()
      .then((ready) => {
        if (engineRef.current === engine) setKitStatus(ready ? "recorded" : "synth");
      })
      .catch(() => {
        if (engineRef.current === engine) setKitStatus("synth");
      });
    return () => {
      unsubscribeDetector();
      unsubscribeEngine();
      detectorRef.current = null;
      engineRef.current = null;
      engine.dispose();
    };
  }, []);

  // Hydrate persisted settings + resolve the chart requested in the URL.
  useEffect(() => {
    const stored = storage.load();
    if (queryEasy) {
      // Easy mode links are self-contained: the slow speed, guide hits and metronome always apply.
      storage.updateSettings({ guide: true, metronome: true });
      setSettings({ ...stored.settings, guide: true, metronome: true });
    } else {
      setSettings(stored.settings);
    }
    try {
      setCountInEnabled(window.localStorage.getItem(COUNT_IN_KEY) !== "0");
      const storedView = window.localStorage.getItem(VIEW_MODE_KEY);
      if (queryView === "highway" || queryView === "strum") {
        setViewMode(queryView);
      } else if (storedView === "highway" || storedView === "strum") {
        setViewMode(storedView);
      }
    } catch {
      // Storage can throw in private mode; keep the default count-in on.
    }
    setCustomCharts(stored.customCharts);

    let resolved: VeloKitChart = practiceChartRef.current;
    if (queryCustom) {
      const match = stored.customCharts.find((chart) => chart.id === queryCustom);
      if (match) {
        resolved = match;
        setChartSource("custom");
        setBaseChart(match);
      } else {
        setNotice({
          tone: "error",
          text: `Saved chart “${queryCustom}” was not found in this browser. Loaded the starter groove instead.`,
        });
      }
    } else if (!queryGroove && stored.activeChartId) {
      const match = stored.customCharts.find((chart) => chart.id === stored.activeChartId);
      if (match) {
        resolved = match;
        setChartSource("custom");
        setBaseChart(match);
      }
    } else if (queryGroove && !STARTER_GROOVES.some((groove) => groove.id === queryGroove)) {
      setNotice({
        tone: "info",
        text: `Unknown starter groove “${queryGroove}”. Loaded ${resolved.title} instead.`,
      });
    }

    if (resolved.audio.mode === "local") {
      setNotice({
        tone: "info",
        text: "This chart points at local audio. Checking this machine's audio cache first; if nothing is cached, load the same file with “Load audio” to hear it alongside the notes.",
      });
    } else if (resolved.audio.mode === "url") {
      setNotice({
        tone: "info",
        text: "This chart references an audio URL. VeloKit is fetching it into the browser for playback.",
      });
    }

    // Keep URL-provided loop points inside the resolved chart.
    const duration = resolved.audio.durationSec;
    setLoopStartSec((current) => {
      if (current === null) return null;
      return current >= 0 && current < duration - 0.05
        ? Math.round(current * 100) / 100
        : null;
    });
    setLoopEndSec((current) => {
      if (current === null) return null;
      const clamped = Math.min(current, duration);
      return clamped > 0.05 ? Math.round(clamped * 100) / 100 : null;
    });
    setHydrated(true);
    // Initial hydration runs once from the URL captured on first render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Load a chart into the transport + detector whenever the practice view changes.
  useEffect(() => {
    const engine = engineRef.current;
    const detector = detectorRef.current;
    if (!engine || !detector) return;
    engine.setChart(practiceChart);
    detector.loadChart(practiceChart, 0);
    setSummary(detector.getSummary());
    setChartOffsetMs(practiceChart.audio.offsetMs);
  }, [practiceChart]);

  // A-B loop wiring. Runs after the chart effect so the loop re-arms after setChart.
  useEffect(() => {
    const engine = engineRef.current;
    const detector = detectorRef.current;
    if (!engine) return;
    const duration = engine.getSongDuration();
    const validRange =
      loopStartSec !== null &&
      loopEndSec !== null &&
      loopStartSec >= 0 &&
      loopEndSec <= duration &&
      loopEndSec - loopStartSec >= 0.05;
    if (loopEnabled && validRange && loopStartSec !== null && loopEndSec !== null) {
      engine.setLoop({ startSec: loopStartSec, endSec: loopEndSec });
      if (detector) {
        detector.resetAt(engine.getSongTime());
        setSummary(detector.getSummary());
      }
      highwayRef.current?.clearPulses();
    } else if (!loopEnabled) {
      engine.setLoop(null);
    }
  }, [loopEnabled, loopStartSec, loopEndSec, practiceChart]);

  // Settings + speed push into the engine.
  useEffect(() => {
    const engine = engineRef.current;
    const detector = detectorRef.current;
    if (!engine) return;
    engine.setOffsets({
      audioOffsetMs: settings.audioOffsetMs,
      inputOffsetMs: settings.inputOffsetMs,
    });
    engine.setMetronome(settings.metronome);
    engine.setGuide(effectiveGuide);
    engine.setCountInBeats(countInEnabled ? 4 : 0);
    engine.setPlaybackRate(speed);
    detector?.setOffsets({
      audioOffsetMs: settings.audioOffsetMs,
      inputOffsetMs: settings.inputOffsetMs,
    });
    midiBridge.setMapping(settings.midiMapping);
    midiBridge.setVelocityScale(settings.midiVelocityScale);
  }, [settings, speed, effectiveGuide, countInEnabled]);

  // Load remote chart audio when a chart declares audio.mode === "url".
  const urlAudioKey =
    baseChart.audio.mode === "url" && baseChart.audio.url
      ? `${baseChart.id}|${baseChart.audio.url}`
      : null;
  useEffect(() => {
    if (!urlAudioKey) return;
    const engine = engineRef.current;
    const url = baseChart.audio.url;
    if (!engine || !url) return;
    let cancelled = false;
    void (async () => {
      try {
        const response = await fetch(url);
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const blob = await response.blob();
        const buffer = await engine.decodeAudioFile(blob);
        if (cancelled) return;
        engine.setAudioBuffer(buffer);
        setAudioName(url.split("/").pop() ?? "Chart audio");
        setNotice({
          tone: "success",
          text: `Loaded chart audio (${buffer.duration.toFixed(1)} s, ${buffer.sampleRate} Hz).`,
        });
      } catch (error) {
        if (!cancelled) {
          setNotice({
            tone: "error",
            text: `Could not load the chart audio URL: ${errorMessage(error)}. Use “Load audio” to pick the file locally.`,
          });
        }
      }
    })();
    return () => {
      cancelled = true;
    };
    // Only reload when the URL or chart identity changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [urlAudioKey]);

  // Preload locally cached audio (IndexedDB) for charts that point at audio.mode = "local".
  const localAudioKey =
    baseChart.audio.mode === "local" ? `${baseChart.id}|local` : null;
  useEffect(() => {
    if (!localAudioKey) return;
    const engine = engineRef.current;
    if (!engine) return;
    const chartId = baseChart.id;
    let cancelled = false;
    void loadChartAudio(chartId)
      .then(async (stored) => {
        if (!stored || cancelled) return;
        const buffer = await engine.decodeAudioFile(stored.blob);
        if (cancelled) return;
        engine.setAudioBuffer(buffer);
        setAudioName(stored.name);
        setNotice({
          tone: "success",
          text: `Preloaded “${stored.name}” from this machine's audio cache (${buffer.duration.toFixed(1)} s, ${buffer.sampleRate} Hz).`,
        });
      })
      .catch(() => {
        // No cached audio (or it could not be decoded): the manual Load audio button still works.
      });
    return () => {
      cancelled = true;
    };
    // Keyed by chart id and mode so loading the same chart again does not re-decode.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [localAudioKey]);

  // Keyboard + MIDI input wiring.
  useEffect(() => {
    const codeToPad = (code: string): DrumPadId | null => {
      const keybinds = settingsRef.current.keybinds;
      for (const pad of PAD_ORDER) {
        const codes = keybinds[pad];
        if (codes?.includes(code)) return pad;
      }
      return null;
    };

    const handleKeyDown = (event: KeyboardEvent): void => {
      if (overlayOpenRef.current) return;
      if (isTypingTarget(event.target)) return;
      if (event.ctrlKey || event.metaKey || event.altKey) return;
      if (event.code === "Enter") {
        event.preventDefault();
        if (event.repeat) return;
        togglePlayRef.current();
        return;
      }
      if (event.code === "Space" && viewModeRef.current === "strum") {
        event.preventDefault();
        if (event.repeat) return;
        const engine = engineRef.current;
        // Space is the one key a beginner needs: it starts playback when stopped or
        // paused, waits through the count-in, then strums the nearest block in play.
        if (engine && !engine.isPlaying()) {
          togglePlayRef.current();
          return;
        }
        handleStrumRef.current(event.timeStamp);
        return;
      }
      const pad = codeToPad(event.code);
      if (!pad) return;
      event.preventDefault();
      if (event.repeat) return;
      handlePadPressRef.current(pad, 0.9, event.timeStamp);
    };

    window.addEventListener("keydown", handleKeyDown);

    const bridge: MidiBridge = midiBridge;
    bridge.setMapping(settingsRef.current.midiMapping);
    bridge.setVelocityScale(settingsRef.current.midiVelocityScale);
    bridge.setClockProvider(() => {
      const engine = engineRef.current;
      const ctx = engine?.getAudioContext() ?? null;
      if (!engine || !ctx) return null;
      return { ctxTimeSec: ctx.currentTime, performanceNowMs: performance.now() };
    });
    setMidiSummary(describeMidiState(bridge.getState()));
    const unsubscribePad = bridge.subscribePad((event) => {
      handlePadPressRef.current(event.pad, event.velocity, event.performanceTimeMs);
    });
    const unsubscribeState = bridge.subscribeState((state) => {
      setMidiSummary(describeMidiState(state));
      engineRef.current?.setMidiJitter(state.jitterMs);
    });

    return () => {
      window.removeEventListener("keydown", handleKeyDown);
      unsubscribePad();
      unsubscribeState();
      bridge.setClockProvider(null);
    };
  }, []);

  // Transport time readout + automatic miss sweep, kept out of React state.
  useEffect(() => {
    let frameId = 0;
    const activePartRef = { current: 0 };
    const tick = (): void => {
      frameId = window.requestAnimationFrame(tick);
      const engine = engineRef.current;
      if (!engine) return;
      const songTime = engine.getSongTime();
      if (engine.isPlaying() && !engine.isCountingIn()) {
        detectorRef.current?.advance(songTime);
      }
      const display = timeDisplayRef.current;
      if (display) {
        display.textContent = `${formatTransportTime(songTime)} / ${formatTransportTime(
          engine.getSongDuration(),
        )}`;
      }
      const parts = songPartsRef.current;
      let partIndex = activePartRef.current;
      for (let index = 0; index < parts.length; index += 1) {
        const part = parts[index];
        if (part && songTime >= part.startSec && songTime < part.endSec) {
          partIndex = index;
          break;
        }
      }
      if (partIndex !== activePartRef.current) {
        activePartRef.current = partIndex;
        setActivePartIndex(partIndex);
      }
    };
    frameId = window.requestAnimationFrame(tick);
    return () => window.cancelAnimationFrame(frameId);
  }, []);

  // Shareable URL state (groove / saved chart, speed, A-B loop, pad focus).
  useEffect(() => {
    if (!hydrated || typeof window === "undefined") return;
    const params = new URLSearchParams();
    if (chartSource === "custom") params.set("custom", baseChart.id);
    else params.set("groove", baseChart.id);
    if (speed !== 1) params.set("speed", String(speed));
    if (loopEnabled) params.set("loop", "1");
    if (loopStartSec !== null) params.set("a", loopStartSec.toFixed(2));
    if (loopEndSec !== null) params.set("b", loopEndSec.toFixed(2));
    if (activePadFilter) params.set("pad", activePadFilter);
    if (viewMode === "highway") params.set("view", "highway");
    const query = params.toString();
    const next = `${window.location.pathname}${query ? `?${query}` : ""}`;
    window.history.replaceState(null, "", next);
  }, [hydrated, chartSource, baseChart.id, speed, loopEnabled, loopStartSec, loopEndSec, activePadFilter, viewMode]);

  useEffect(
    () => () => {
      if (shareTimerRef.current !== null) window.clearTimeout(shareTimerRef.current);
    },
    [],
  );

  // -------------------------------------------------------------------------
  // Handlers
  // -------------------------------------------------------------------------

  const resetForNewChart = useCallback(() => {
    setLoopEnabled(false);
    setLoopStartSec(null);
    setLoopEndSec(null);
    setAudioName(null);
    setAudioGuide(false);
    setNotice(null);
    engineRef.current?.setAudioBuffer(null);
  }, []);

  const handleSelectStarter = useCallback(
    (id: string) => {
      if (!STARTER_GROOVES.some((groove) => groove.id === id)) return;
      resetForNewChart();
      setChartSource("starter");
      setBaseChart(cloneStarterGroove(id));
    },
    [resetForNewChart],
  );

  const handleSelectCustom = useCallback(
    (id: string) => {
      const match = customCharts.find((chart) => chart.id === id);
      if (!match) return;
      resetForNewChart();
      setChartSource("custom");
      setBaseChart(match);
      storage.setActiveChartId(match.id);
      if (match.audio.mode === "local") {
        setNotice({
          tone: "info",
          text: "This chart points at local audio. Checking this machine's audio cache; if nothing is cached, use “Load audio” so it plays alongside the notes.",
        });
      }
    },
    [customCharts, resetForNewChart, storage],
  );

  const handleSpeedChange = useCallback((value: number) => {
    if (!Number.isFinite(value)) return;
    setSpeed(value);
  }, []);

  const handleToggleEasy = useCallback(() => {
    if (easyMode) {
      setSpeed(1);
      setNotice({ tone: "info", text: "Easy mode off — back to 1× speed." });
      return;
    }
    setSpeed(EASY_SPEED);
    if (chartHasRecordedAudio) {
      // Keep synthetic guide hits out of recorded songs; the metronome is enough of a guide.
      storage.updateSettings({ metronome: true });
      setSettings({ ...settings, metronome: true });
      setNotice({
        tone: "info",
        text: "Easy mode on — 0.65× speed and metronome. Guide hits stay off for recorded audio so VeloKit never adds drums to a drumless track; turn them on under Sound if you want a demo.",
      });
    } else {
      storage.updateSettings({ guide: true, metronome: true });
      setSettings({ ...settings, guide: true, metronome: true });
      setNotice({
        tone: "info",
        text: "Easy mode on — 0.65× speed, guide hits and metronome. Press Play or Enter when you are ready.",
      });
    }
  }, [chartHasRecordedAudio, easyMode, settings, storage]);

  const handleToggleCountIn = useCallback(() => {
    setCountInEnabled((current) => {
      const next = !current;
      try {
        window.localStorage.setItem(COUNT_IN_KEY, next ? "1" : "0");
      } catch {
        // Storage failure only affects persistence between visits.
      }
      return next;
    });
  }, []);

  const handleToggleLoop = useCallback(() => {
    setLoopEnabled((current) => !current);
  }, []);

  const handleSetLoopPoint = useCallback(
    (which: "a" | "b") => {
      const engine = engineRef.current;
      if (!engine) return;
      const now = Math.round(engine.getSongTime() * 100) / 100;
      if (which === "a") {
        if (now >= engine.getSongDuration() - 0.05) {
          setNotice({ tone: "info", text: "Move playback back from the end before setting point A." });
          return;
        }
        setLoopStartSec(now);
        if (loopEndSec !== null && loopEndSec <= now + 0.05) setLoopEndSec(null);
        setNotice(null);
        return;
      }
      const start = loopStartSec ?? (now > 0.05 ? 0 : null);
      if (start === null) {
        setNotice({
          tone: "info",
          text: "Play or seek forward first, then set point A before point B.",
        });
        return;
      }
      if (now <= start + 0.05) {
        setNotice({ tone: "info", text: "Point B must land at least 50 ms after point A." });
        return;
      }
      if (loopStartSec === null) setLoopStartSec(start);
      setLoopEndSec(now);
      setLoopEnabled(true);
      setNotice(null);
    },
    [loopStartSec, loopEndSec],
  );

  const handleClearLoop = useCallback(() => {
    setLoopStartSec(null);
    setLoopEndSec(null);
    setNotice(null);
  }, []);

  const handleOffsetChange = useCallback((value: number) => {
    if (!Number.isFinite(value)) return;
    const clamped = Math.max(-500, Math.min(500, Math.round(value)));
    setChartOffsetMs(clamped);
    engineRef.current?.setChartOffsetSec(clamped / 1000);
  }, []);

  const handleToggleMetronome = useCallback(() => {
    setSettings((current) => {
      const metronome = !current.metronome;
      storage.updateSettings({ metronome });
      return { ...current, metronome };
    });
  }, [storage]);

  const handleToggleGuide = useCallback(() => {
    if (chartHasRecordedAudio) {
      setAudioGuide((current) => !current);
      return;
    }
    setSettings((current) => {
      const guide = !current.guide;
      storage.updateSettings({ guide });
      return { ...current, guide };
    });
  }, [chartHasRecordedAudio, storage]);

  const handleAudioUpload = useCallback((file: File) => {
    if (file.size > MAX_AUDIO_BYTES) {
      setNotice({
        tone: "error",
        text: `“${file.name}” is ${(file.size / (1024 * 1024)).toFixed(0)} MB. Keep local audio under 200 MB.`,
      });
      return;
    }
    const engine = engineRef.current;
    if (!engine) return;
    setNotice({ tone: "info", text: `Decoding ${file.name}…` });
    void engine
      .decodeAudioFile(file)
      .then((buffer) => {
        engine.setAudioBuffer(buffer);
        setAudioName(file.name);
        // Loading audio onto a starter synth groove makes it a recorded song, so
        // synthetic guide hits stay off unless the player turns them on explicitly.
        setBaseChart((current) =>
          current.audio.mode === "synth"
            ? { ...current, audio: { ...current.audio, mode: "local" } }
            : current,
        );
        if (baseChart.audio.mode === "local") {
          void saveChartAudio(baseChart.id, file, { name: file.name }).catch(() => {});
        }
        setNotice({
          tone: "success",
          text: `Loaded ${file.name} (${buffer.duration.toFixed(1)} s, ${buffer.sampleRate} Hz). Adjust chart offset if the first downbeat is shifted.`,
        });
      })
      .catch((error: unknown) => {
        setNotice({
          tone: "error",
          text: `Could not decode “${file.name}”: ${errorMessage(error)}`,
        });
      });
  }, [baseChart]);

  const handleMidiImport = useCallback(
    (file: File) => {
      if (file.size > MAX_MIDI_BYTES) {
        setNotice({ tone: "error", text: `“${file.name}” is too large for a Standard MIDI File (5 MB limit).` });
        return;
      }
      const title = file.name.replace(/\.(mid|midi)$/i, "");
      void file
        .arrayBuffer()
        .then(async (buffer) => {
          const bytes = new Uint8Array(buffer);
          const wasm = await preloadVelokitCore();
          // Prefer the Rust core when its WASM package is present; the TypeScript
          // parser stays as the offline fallback.
          const parsed = wasm
            ? importMidiWithWasm(wasm, bytes, title)
            : parseMidiFile(bytes, title);
          storage.saveCustomChart(parsed);
          const refreshed = storage.getCustomCharts();
          resetForNewChart();
          setCustomCharts(refreshed);
          setChartSource("custom");
          setBaseChart(parsed);
          setNotice({
            tone: "success",
            text: `Imported “${file.name}” as “${parsed.title}”: ${parsed.notes.length} percussion hits at ${parsed.tempo.bpm} BPM. Saved to this browser and available under Saved charts.`,
          });
        })
        .catch((error: unknown) => {
          setNotice({
            tone: "error",
            text: `MIDI import failed: ${errorMessage(error)}`,
          });
        });
    },
    [resetForNewChart, storage],
  );

  const handleApplyCalibration = useCallback(
    (result: CalibrationResult) => {
      try {
        storage.saveCalibration({
          audioOffsetMs: result.audioOffsetMs,
          inputOffsetMs: result.inputOffsetMs,
          samples: result.samples,
        });
      } catch (error) {
        setNotice({
          tone: "error",
          text: `Calibration could not be saved: ${errorMessage(error)}`,
        });
        return;
      }
      setSettings((current) => ({
        ...current,
        audioOffsetMs: result.audioOffsetMs,
        inputOffsetMs: result.inputOffsetMs,
      }));
      setNotice({
        tone: "success",
        text: `Calibration applied — audio offset ${result.audioOffsetMs} ms, input offset ${result.inputOffsetMs} ms. Judging uses the sum of both.`,
      });
    },
    [storage],
  );

  const handleMappingChange = useCallback(
    (mapping: MidiMapping) => {
      setSettings((current) => {
        storage.updateSettings({ midiMapping: mapping });
        return { ...current, midiMapping: mapping };
      });
      midiBridge.setMapping(mapping);
    },
    [storage],
  );

  const handleVelocityScaleChange = useCallback(
    (scale: number) => {
      if (!Number.isFinite(scale)) return;
      const clamped = Math.min(2, Math.max(0.25, scale));
      setSettings((current) => {
        storage.updateSettings({ midiVelocityScale: clamped });
        return { ...current, midiVelocityScale: clamped };
      });
      midiBridge.setVelocityScale(clamped);
    },
    [storage],
  );

  const handlePadFilterChange = useCallback((raw: string) => {
    setActivePadFilter(raw !== "" && isDrumPadId(raw) ? raw : null);
  }, []);

  const handleExportChart = useCallback(() => {
    try {
      downloadChartAsJson(baseChart);
      setNotice({ tone: "success", text: `Exported ${baseChart.id}.velokit.json.` });
    } catch (error) {
      setNotice({ tone: "error", text: `Export failed: ${errorMessage(error)}` });
    }
  }, [baseChart]);

  const handleCopyShare = useCallback(() => {
    const params = new URLSearchParams();
    if (chartSource === "custom") params.set("custom", baseChart.id);
    else params.set("groove", baseChart.id);
    if (speed !== 1) params.set("speed", String(speed));
    if (loopEnabled) params.set("loop", "1");
    if (loopStartSec !== null) params.set("a", loopStartSec.toFixed(2));
    if (loopEndSec !== null) params.set("b", loopEndSec.toFixed(2));
    if (activePadFilter) params.set("pad", activePadFilter);
    if (viewMode === "highway") params.set("view", "highway");
    const query = params.toString();
    const url = `${window.location.origin}${window.location.pathname}${query ? `?${query}` : ""}`;
    const markCopied = (): void => {
      setShareCopied(true);
      if (shareTimerRef.current !== null) window.clearTimeout(shareTimerRef.current);
      shareTimerRef.current = window.setTimeout(() => setShareCopied(false), 2200);
    };
    if (navigator.clipboard?.writeText) {
      void navigator.clipboard
        .writeText(url)
        .then(markCopied)
        .catch(() => {
          setNotice({ tone: "info", text: `Copy this link to share your practice state: ${url}` });
        });
    } else {
      setNotice({ tone: "info", text: `Copy this link to share your practice state: ${url}` });
    }
  }, [chartSource, baseChart.id, speed, loopEnabled, loopStartSec, loopEndSec, activePadFilter, viewMode]);

  const handleViewMode = useCallback((mode: PlayViewMode) => {
    setViewMode(mode);
    try {
      window.localStorage.setItem(VIEW_MODE_KEY, mode);
    } catch {
      // View preference only; private mode keeps the in-memory choice.
    }
    highwayRef.current?.clearPulses();
  }, []);

  const handlePlayPart = useCallback((part: SongPart) => {
    const engine = engineRef.current;
    if (!engine) return;
    const duration = engine.getSongDuration();
    const startSec = Math.max(0, Math.min(duration - 0.1, part.startSec));
    const endSec = Math.min(duration, Math.max(startSec + 0.05, part.endSec));
    setLoopStartSec(Math.round(startSec * 100) / 100);
    setLoopEndSec(Math.round(endSec * 100) / 100);
    setLoopEnabled(true);
    engine.setLoop({ startSec, endSec });
    engine.seek(startSec);
    highwayRef.current?.clearPulses();
    detectorRef.current?.resetAt(startSec);
    setSummary(detectorRef.current?.getSummary() ?? createEmptySummary(0));
    setNotice({
      tone: "info",
      text: `Looping ${part.label} (bars ${part.startBar}–${part.endBar}, ${formatPartTime(
        startSec,
      )}–${formatPartTime(endSec)}).`,
    });
    if (!engine.isPlaying()) {
      void engine
        .play()
        .then(() => {
          if (!engine.isPlaying()) {
            setNotice({
              tone: "error",
              text: "Audio could not start. Allow this tab to play sound, then press Play again.",
            });
          }
        })
        .catch((error: unknown) => {
          setNotice({ tone: "error", text: `Playback failed: ${errorMessage(error)}` });
        });
    }
  }, []);

  const handleKitTrigger = useCallback((pad: DrumPadId, velocity?: number) => {
    handlePadPressRef.current(pad, velocity ?? 0.85, performance.now());
  }, []);

  const getSongTime = useCallback(() => engineRef.current?.getSongTime() ?? 0, []);
  const getTelemetry = useCallback(() => engineRef.current?.getTelemetry() ?? null, []);

  // -------------------------------------------------------------------------
  // Render
  // -------------------------------------------------------------------------

  const judged = summary.judged;
  const accuracyText = judged > 0 ? `${summary.accuracyPct.toFixed(1)}%` : "—";
  const averageDelta = summary.averageDeltaMs;
  const averageText =
    averageDelta === null
      ? "No timed hits yet"
      : `${averageDelta > 0.05 ? "+" : averageDelta < -0.05 ? "−" : ""}${Math.abs(
          averageDelta,
        ).toFixed(1)} ms avg`;
  const biasText =
    summary.biasLabel === "no-hits"
      ? "Awaiting hits"
      : summary.biasLabel === "on-time"
        ? "On time ±8 ms"
        : summary.biasLabel === "rushing"
          ? "Rushing (early)"
          : "Dragging (late)";

  const studioHref =
    chartSource === "custom"
      ? `/studio?custom=${encodeURIComponent(baseChart.id)}`
      : `/studio?groove=${encodeURIComponent(baseChart.id)}`;

  const isFiltered = practiceChart.notes.length !== baseChart.notes.length || activePadFilter !== null;

  return (
    <div className="page-shell">
      <div className="page-heading">
        <div>
          <span className="eyebrow">Practice studio</span>
          <h1>{baseChart.title}</h1>
          <p>
            Follow the blocks down to the amber line and press <kbd>Space</kbd> — or tap the lane.
            The Coach bar tells you what to do next.
          </p>
        </div>
        <div className="button-row">
          <Link href="/start" className="btn btn-chip">
            Start guide
          </Link>
          <button type="button" className="btn btn-chip" onClick={handleCopyShare}>
            {shareCopied ? "Link copied ✓" : "Copy share link"}
          </button>
          <Link href={studioHref} className="btn btn-chip">
            Open in Studio
          </Link>
        </div>
      </div>

      <section
        className={`beginner-bar${easyMode ? " is-easy" : ""}`}
        aria-label="How to play"
      >
        <ol className="beginner-steps">
          <li>
            <span className="beginner-num" aria-hidden="true">
              1
            </span>
            <span>
              <strong>Press Play or Enter.</strong> Four clicks count you in.
            </span>
          </li>
          <li>
            <span className="beginner-num" aria-hidden="true">
              2
            </span>
            <span>
              {viewMode === "strum" ? (
                <>
                  <strong>Press Space on each block</strong> when it hits the amber line — or tap
                  the lane. Every drum in the block plays together.
                </>
              ) : (
                <>
                  <strong>Hit the key on each block</strong> as it crosses the amber line. Space =
                  kick, F = snare, D = closed hi-hat.
                </>
              )}
            </span>
          </li>
          <li>
            <span className="beginner-num" aria-hidden="true">
              3
            </span>
            <span>
              <strong>Start slow.</strong> Easy mode slows the song and turns the metronome on. No
              score to lose.
            </span>
          </li>
        </ol>
        <div className="beginner-actions">
          <div className="view-switch" role="group" aria-label="Highway view">
            <button
              type="button"
              className={`btn btn-chip view-switch-btn${viewMode === "strum" ? " is-active" : ""}`}
              aria-pressed={viewMode === "strum"}
              onClick={() => handleViewMode("strum")}
            >
              Strum view
            </button>
            <button
              type="button"
              className={`btn btn-chip view-switch-btn${viewMode === "highway" ? " is-active" : ""}`}
              aria-pressed={viewMode === "highway"}
              onClick={() => handleViewMode("highway")}
            >
              Highway view
            </button>
          </div>
          <button
            type="button"
            className={`btn beginner-toggle${easyMode ? " btn-primary" : " btn-chip"}`}
            aria-pressed={easyMode}
            onClick={handleToggleEasy}
          >
            {easyMode ? "Easy mode: On" : "Easy mode: Off"}
          </button>
        </div>
      </section>

      <div className="play-toolbar" role="group" aria-label="Chart selection and focus">
        <label className="toolbar-field">
          <span className="control-label">Starter groove</span>
          <select
            value={chartSource === "starter" ? baseChart.id : ""}
            onChange={(event) => handleSelectStarter(event.target.value)}
            aria-label="Starter groove"
          >
            {chartSource !== "starter" ? (
              <option value="" disabled>
                — pick a starter groove —
              </option>
            ) : null}
            {STARTER_GROOVES.map((groove) => (
              <option key={groove.id} value={groove.id}>
                {groove.title} · {groove.tempo.bpm} BPM · {groove.difficulty}
              </option>
            ))}
          </select>
        </label>

        <label className="toolbar-field">
          <span className="control-label">Saved charts</span>
          <select
            value={chartSource === "custom" ? baseChart.id : ""}
            onChange={(event) => handleSelectCustom(event.target.value)}
            disabled={customCharts.length === 0}
            aria-label="Saved charts"
          >
            <option value="">
              {customCharts.length === 0 ? "No saved charts yet" : "Choose a saved chart…"}
            </option>
            {customCharts.map((chart) => (
              <option key={chart.id} value={chart.id}>
                {chart.title} · {chart.tempo.bpm} BPM · {chart.notes.length} notes
              </option>
            ))}
          </select>
        </label>

        <details className="toolbar-more">
          <summary>More song options</summary>
          <label className="toolbar-field">
            <span className="control-label">Pad focus</span>
            <select
              value={activePadFilter ?? ""}
              onChange={(event) => handlePadFilterChange(event.target.value)}
              aria-label="Pad focus filter"
            >
              <option value="">All ten pads</option>
              {PAD_DEFINITIONS.map((pad) => (
                <option key={pad.id} value={pad.id}>
                  {pad.label} only
                </option>
              ))}
            </select>
          </label>
        </details>

        <div className="toolbar-spacer" />

        <div className="toolbar-status" aria-live="polite">
          <strong>{midiSummary}</strong>
          <span>
            {practiceChart.notes.length} notes
            {isFiltered
              ? ` · filtered from ${baseChart.notes.length}`
              : ` · ${baseChart.difficulty} · ${baseChart.license}`}
          </span>
        </div>
      </div>

      <div className="play-messages" aria-live="polite">
        {notice ? (
          <div
            className={
              notice.tone === "error"
                ? "inline-alert"
                : notice.tone === "success"
                  ? "inline-success"
                  : "inline-info"
            }
            role={notice.tone === "error" ? "alert" : "status"}
          >
            <span>{notice.text}</span>
            <button
              type="button"
              className="btn btn-chip btn-ghost"
              onClick={() => setNotice(null)}
              aria-label="Dismiss message"
            >
              Dismiss
            </button>
          </div>
        ) : null}
      </div>

      <div className="play-layout">
        <div className="play-stage">
          <div className="play-column">
            <CoachBar
              groups={strumGroups}
              parts={songParts}
              getSongTime={getSongTime}
              transportState={transportState}
              countInActive={countIn.active}
              countInBeatsRemaining={countIn.beatsRemaining}
              countInBeatsTotal={countIn.beatsTotal}
              countInEnabled={countInEnabled}
            />

            <div className="play-hud" aria-label="Live score summary">
              <div
                className="hud-cell hud-combo"
                title="Combo: notes hit in a row. Stray: a key press with no block nearby."
              >
                <span>Combo</span>
                <strong>{summary.combo}</strong>
                <small>
                  max {summary.maxCombo} · {summary.strayPresses} stray
                </small>
              </div>
              <div
                className="hud-cell"
                title="Accuracy: share of notes you hit. P = Perfect, G = Great, OK = Good, M = Miss."
              >
                <span>Accuracy</span>
                <strong>{accuracyText}</strong>
                <small>
                  {judged} / {summary.totalNotes} judged
                </small>
              </div>
              <div className="hud-cell" title="Score grows with accurate hits.">
                <span>Score</span>
                <strong>{summary.score.toLocaleString("en-US")}</strong>
                <small>
                  P {summary.counts.perfect} · G {summary.counts.great} · OK{" "}
                  {summary.counts.good} · M {summary.counts.miss}
                </small>
              </div>
            </div>

            <div className="highway-stage">
              {viewMode === "strum" ? (
                <StrumCanvas
                  ref={highwayRef}
                  chart={practiceChart}
                  getSongTime={getSongTime}
                  isPlaying={transportState === "playing"}
                  speed={speed}
                  activePad={activePadFilter}
                  keyHints={keyHints}
                  onStrum={() => {
                    const engine = engineRef.current;
                    if (engine && !engine.isPlaying()) {
                      togglePlayRef.current();
                      return;
                    }
                    handleStrumRef.current(performance.now());
                  }}
                />
              ) : (
                <HighwayCanvas
                  ref={highwayRef}
                  chart={practiceChart}
                  getSongTime={getSongTime}
                  isPlaying={transportState === "playing"}
                  speed={speed}
                  activePad={activePadFilter}
                  keyHints={keyHints}
                />
              )}
              {countIn.active ? (
                <div className="count-in-overlay" role="status" aria-live="assertive">
                  <span className="count-in-label">Count-in</span>
                  <span className="count-in-number">{countIn.beatsRemaining}</span>
                  <span className="count-in-hint">
                    {countIn.beatsRemaining} of {countIn.beatsTotal} beats until the first note
                  </span>
                </div>
              ) : null}
            </div>

            <details className="hud-more">
              <summary>More stats</summary>
              <div className="hud-more-grid">
                <div className="hud-cell hud-bias">
                  <span>Timing bias</span>
                  <strong className={`bias-${summary.biasLabel}`}>{biasText}</strong>
                  <small>{averageText}</small>
                </div>
                <p>
                  Perfect ±35 ms · Great ±75 ms · Good ±120 ms. Early means rushing, late means
                  dragging; Calibrate under More controls fixes a steady offset.
                </p>
              </div>
            </details>

            <TransportBar
              chartTitle={baseChart.title}
              chartArtist={`${baseChart.artist} · ${baseChart.tempo.bpm} BPM`}
              transportState={transportState}
              speed={speed}
              durationSec={practiceChart.audio.durationSec}
              timeDisplayRef={timeDisplayRef}
              loopEnabled={loopEnabled}
              loopStartSec={loopStartSec}
              loopEndSec={loopEndSec}
              offsetMs={chartOffsetMs}
              metronome={settings.metronome}
              guide={effectiveGuide}
              countIn={countInEnabled}
              audioName={audioName}
              telemetryOpen={telemetryOpen}
              onPlayPause={handlePlayPause}
              onStop={() => engineRef.current?.stop()}
              onSpeedChange={handleSpeedChange}
              onToggleLoop={handleToggleLoop}
              onSetLoopPoint={handleSetLoopPoint}
              onClearLoop={handleClearLoop}
              onOffsetChange={handleOffsetChange}
              onToggleMetronome={handleToggleMetronome}
              onToggleGuide={handleToggleGuide}
              onToggleCountIn={handleToggleCountIn}
              onAudioUpload={handleAudioUpload}
              onMidiImport={handleMidiImport}
              onOpenCalibration={() => setCalibrationOpen(true)}
              onOpenMidiLearn={() => setMidiLearnOpen(true)}
              onToggleTelemetry={() => setTelemetryOpen((open) => !open)}
              onExportChart={handleExportChart}
            />
          </div>

          <div className="play-column">
            <div className="kit-panel">
              <DrumKitSvg
                ref={kitRef}
                onTrigger={handleKitTrigger}
                keyHints={keyHints}
                activePad={activePadFilter}
              />
            </div>
          </div>
        </div>
      </div>

      <div className={`kit-status kit-status-${kitStatus}`} role="status">
        <strong>
          {kitStatus === "recorded"
            ? "Recorded acoustic drum kit loaded"
            : kitStatus === "synth"
              ? "Built-in synth kit active (recorded kit unavailable)"
              : "Loading recorded acoustic drum kit…"}
        </strong>
        <span>
          {kitStatus === "recorded"
            ? ACOUSTIC_KIT_CREDIT
            : "Real sampled hits load in the background; every pad already plays."}
        </span>
      </div>

      <SongPartsPanel
        chart={practiceChart}
        parts={songParts}
        activePartIndex={activePartIndex}
        onPlayPart={handlePlayPart}
      />

      <TelemetryPanel
        open={telemetryOpen}
        summary={summary}
        chartDurationSec={practiceChart.audio.durationSec}
        chartTempo={practiceChart.tempo}
        getTelemetry={getTelemetry}
        onClose={() => setTelemetryOpen(false)}
      />

      <CalibrationModal
        open={calibrationOpen}
        onClose={() => setCalibrationOpen(false)}
        currentAudioOffsetMs={settings.audioOffsetMs}
        currentInputOffsetMs={settings.inputOffsetMs}
        onApply={handleApplyCalibration}
      />

      <MidiLearnModal
        open={midiLearnOpen}
        onClose={() => setMidiLearnOpen(false)}
        midiMapping={settings.midiMapping}
        velocityScale={settings.midiVelocityScale}
        onMappingChange={handleMappingChange}
        onVelocityScaleChange={handleVelocityScaleChange}
      />
    </div>
  );
}

export default function PlayPage() {
  return (
    <ErrorBoundary title="The practice studio hit a sour note.">
      <Suspense
        fallback={
          <div className="page-shell">
            <p className="inline-info" role="status">
              Loading the practice studio…
            </p>
          </div>
        }
      >
        <PlayStudio />
      </Suspense>
    </ErrorBoundary>
  );
}
