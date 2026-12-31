import { describe, expect, it } from "vitest";
import {
  DRUM_MODEL_FPS,
  DRUM_MODEL_KEY_COUNT,
  DRUM_MODEL_KEY_OFFSET,
  collapseHiHatConflicts,
  estimateDownbeatOrigin,
  estimateDrumGrid,
  estimateTempoFromHits,
  gmDrumToPad,
  pickDrumModelHits,
  resampleAudio,
} from "@/engine/drumModel";

function makeActivation(frames: number): { probs: Float32Array; vels: Float32Array } {
  return {
    probs: new Float32Array(frames * DRUM_MODEL_KEY_COUNT),
    vels: new Float32Array(frames * DRUM_MODEL_KEY_COUNT),
  };
}

function setKey(
  maps: { probs: Float32Array; vels: Float32Array },
  frame: number,
  key: number,
  prob: number,
  vel = prob,
): void {
  const index = frame * DRUM_MODEL_KEY_COUNT + (key - DRUM_MODEL_KEY_OFFSET);
  maps.probs[index] = prob;
  maps.vels[index] = vel;
}

describe("drum model mapping", () => {
  it("maps every kit key to a VeloKit pad and ignores hand percussion", () => {
    expect(gmDrumToPad(36)).toBe("kick");
    expect(gmDrumToPad(35)).toBe("kick");
    expect(gmDrumToPad(38)).toBe("snare");
    expect(gmDrumToPad(37)).toBe("snare");
    expect(gmDrumToPad(42)).toBe("hihat_closed");
    expect(gmDrumToPad(44)).toBe("hihat_closed");
    expect(gmDrumToPad(46)).toBe("hihat_open");
    expect(gmDrumToPad(41)).toBe("tom_floor");
    expect(gmDrumToPad(47)).toBe("tom_mid");
    expect(gmDrumToPad(50)).toBe("tom_high");
    expect(gmDrumToPad(49)).toBe("crash_left");
    expect(gmDrumToPad(57)).toBe("crash_left");
    expect(gmDrumToPad(55)).toBe("crash_right");
    expect(gmDrumToPad(51)).toBe("ride");
    expect(gmDrumToPad(53)).toBe("ride");
    expect(gmDrumToPad(56)).toBeNull();
    expect(gmDrumToPad(69)).toBeNull();
    expect(gmDrumToPad(80)).toBeNull();
  });
});

describe("resampleAudio", () => {
  it("returns the requested output length", () => {
    const input = new Float32Array(48_000);
    const out44 = resampleAudio(input, 48_000, 44_100);
    const out16 = resampleAudio(input, 48_000, 16_000);
    expect(out44.length).toBe(44_100);
    expect(out16.length).toBe(16_000);
  });

  it("keeps a 1 kHz tone at the same energy and attenuates content above the new Nyquist", () => {
    const input = new Float32Array(48_000);
    for (let i = 0; i < input.length; i += 1) {
      input[i] = Math.sin((2 * Math.PI * 1000 * i) / 48_000);
    }
    const out16 = resampleAudio(input, 48_000, 16_000);
    // Skip filter edges; compare RMS on the interior.
    let sum = 0;
    const start = 2000;
    const end = 14_000;
    for (let i = start; i < end; i += 1) sum += out16[i]! * out16[i]!;
    const rms = Math.sqrt(sum / (end - start));
    expect(rms).toBeGreaterThan(0.6);
    expect(rms).toBeLessThan(0.8);

    // 10 kHz is above the 8 kHz Nyquist of 16 kHz audio and must be removed.
    const high = new Float32Array(48_000);
    for (let i = 0; i < high.length; i += 1) {
      high[i] = Math.sin((2 * Math.PI * 10_000 * i) / 48_000);
    }
    const filtered = resampleAudio(high, 48_000, 16_000);
    let highSum = 0;
    for (let i = start; i < end; i += 1) highSum += filtered[i]! * filtered[i]!;
    expect(Math.sqrt(highSum / (end - start))).toBeLessThan(0.05);
  });
});

describe("pickDrumModelHits", () => {
  it("finds per-key peaks, folds duplicate GM keys per pad and ignores non-kit keys", () => {
    const maps = makeActivation(120);
    // Kick at frame 10 (0.20 s), snare at frame 20 via two GM keys.
    setKey(maps, 10, 36, 0.9, 0.8);
    setKey(maps, 20, 38, 0.85, 0.7);
    setKey(maps, 20, 40, 0.7, 0.6);
    // Open hat at frame 40, closed hat at frame 44 (80 ms later, allowed).
    setKey(maps, 40, 46, 0.75, 0.5);
    setKey(maps, 44, 42, 0.8, 0.6);
    // Below threshold and non-kit key.
    setKey(maps, 50, 36, 0.2, 0.2);
    setKey(maps, 60, 69, 0.95, 0.9);
    const hits = pickDrumModelHits(maps.probs, maps.vels, 120, {
      threshold: 0.5,
      minGapSec: 0.06,
    });
    expect(hits.map((hit) => [hit.timeSec, hit.pad])).toEqual([
      [0.2, "kick"],
      [0.4, "snare"],
      [0.8, "hihat_open"],
      [0.88, "hihat_closed"],
    ]);
    const snare = hits.find((hit) => hit.pad === "snare")!;
    expect(snare.strength).toBe(0.85);
    expect(snare.velocity).toBeCloseTo(0.79, 2);
    expect(hits.every((hit) => hit.timeSec >= 0 && hit.velocity >= 0.05)).toBe(true);
  });

  it("suppresses weaker re-triggers on the same pad inside the minimum gap", () => {
    const maps = makeActivation(100);
    setKey(maps, 20, 42, 0.9, 0.8); // 0.40 s
    setKey(maps, 22, 42, 0.6, 0.5); // 0.44 s, inside 60 ms gap -> dropped
    setKey(maps, 26, 42, 0.7, 0.6); // 0.52 s, 120 ms later -> kept
    // Same frame on another pad is unaffected.
    setKey(maps, 22, 36, 0.7, 0.6);
    const hits = pickDrumModelHits(maps.probs, maps.vels, 100, {
      threshold: 0.5,
      minGapSec: 0.06,
    });
    expect(hits.map((hit) => `${hit.timeSec}:${hit.pad}`)).toEqual([
      "0.4:hihat_closed",
      "0.44:kick",
      "0.52:hihat_closed",
    ]);
  });

  it("requires a local maximum rather than a plateau", () => {
    const maps = makeActivation(50);
    setKey(maps, 10, 38, 0.7, 0.7);
    setKey(maps, 11, 38, 0.7, 0.7);
    const hits = pickDrumModelHits(maps.probs, maps.vels, 50, { threshold: 0.5 });
    expect(hits).toHaveLength(1);
    expect(hits[0]!.timeSec).toBe(10 / DRUM_MODEL_FPS);
  });

  it("respects the threshold derived from sensitivity", () => {
    const maps = makeActivation(40);
    setKey(maps, 8, 36, 0.35, 0.4);
    expect(pickDrumModelHits(maps.probs, maps.vels, 40, { threshold: 0.5 })).toHaveLength(0);
    expect(pickDrumModelHits(maps.probs, maps.vels, 40, { threshold: 0.3 })).toHaveLength(1);
  });
});

describe("collapseHiHatConflicts", () => {
  const hit = (timeSec: number, pad: "hihat_closed" | "hihat_open" | "kick", strength: number) => ({
    timeSec,
    pad,
    strength,
    velocity: 0.8,
  });

  it("keeps the stronger hat when open and closed fire together", () => {
    const hits = [hit(1.0, "hihat_closed", 0.7), hit(1.02, "hihat_open", 0.9), hit(1.5, "kick", 0.8)];
    expect(collapseHiHatConflicts(hits).map((h) => `${h.timeSec}:${h.pad}`)).toEqual([
      "1.02:hihat_open",
      "1.5:kick",
    ]);
    const reversed = [hit(1.0, "hihat_closed", 0.95), hit(1.02, "hihat_open", 0.8)];
    expect(collapseHiHatConflicts(reversed).map((h) => h.pad)).toEqual(["hihat_closed"]);
  });

  it("leaves distinct hat strokes and other pads alone", () => {
    const hits = [hit(1.0, "hihat_closed", 0.8), hit(1.08, "hihat_open", 0.8), hit(1.0, "kick", 0.6)];
    expect(collapseHiHatConflicts(hits)).toHaveLength(3);
  });
});

describe("estimateTempoFromHits", () => {
  it("recovers a 92 BPM eighth-note groove", () => {
    const hits: Array<{ timeSec: number; strength: number }> = [];
    const step = 60 / 92 / 2;
    for (let i = 0; i < 60; i += 1) hits.push({ timeSec: i * step, strength: i % 2 === 0 ? 0.9 : 0.6 });
    const bpm = estimateTempoFromHits(hits, 24);
    expect(bpm).not.toBeNull();
    expect(Math.abs((bpm ?? 0) - 92)).toBeLessThanOrEqual(1.5);
  });

  it("returns null for sparse input", () => {
    expect(estimateTempoFromHits([{ timeSec: 1, strength: 1 }], 10)).toBeNull();
    expect(estimateTempoFromHits([], 0)).toBeNull();
  });
});

describe("estimateDrumGrid", () => {
  type GridHit = {
    timeSec: number;
    pad:
      | "kick"
      | "snare"
      | "hihat_closed"
      | "hihat_open"
      | "crash_left";
    strength: number;
  };

  function groove(bpm: number, originSec: number, bars: number, startBar = 0): GridHit[] {
    const beat = 60 / bpm;
    const hits: GridHit[] = [];
    for (let bar = startBar; bar < startBar + bars; bar += 1) {
      const barStart = originSec + bar * 4 * beat;
      hits.push({ timeSec: barStart, pad: "kick", strength: 0.95 });
      hits.push({ timeSec: barStart, pad: "crash_left", strength: 0.8 });
      hits.push({ timeSec: barStart + beat, pad: "snare", strength: 0.9 });
      hits.push({ timeSec: barStart + 2 * beat, pad: "kick", strength: 0.9 });
      hits.push({ timeSec: barStart + 3 * beat, pad: "snare", strength: 0.9 });
      for (let eighth = 0; eighth < 8; eighth += 1) {
        hits.push({
          timeSec: barStart + (eighth * beat) / 2,
          pad: "hihat_closed",
          strength: 0.6,
        });
      }
    }
    return hits.sort((a, b) => a.timeSec - b.timeSec);
  }

  it("recovers the tempo and the first downbeat from an off-zero groove", () => {
    const hits = groove(100, 0.3, 12);
    const grid = estimateDrumGrid(hits, 30);
    expect(grid).not.toBeNull();
    expect(Math.abs((grid?.bpm ?? 0) - 100)).toBeLessThanOrEqual(0.25);
    expect(grid?.originSec ?? -1).toBeGreaterThanOrEqual(0);
    const bar = (4 * 60) / (grid?.bpm ?? 100);
    expect(grid?.originSec ?? -1).toBeLessThan(bar);
    const anchor = 0.3;
    const cycles = Math.round((anchor - (grid?.originSec ?? 0)) / bar);
    expect(Math.abs((grid?.originSec ?? 0) + cycles * bar - anchor)).toBeLessThan(0.03);
  });

  it("keeps the origin inside one bar when the drumming enters later", () => {
    const bpm = 96;
    const beat = 60 / bpm;
    const firstDrum = 0.3 + 4 * 4 * beat;
    const hits = groove(bpm, 0.3, 10, 4);
    const grid = estimateDrumGrid(hits, 45);
    expect(grid).not.toBeNull();
    expect(Math.abs((grid?.bpm ?? 0) - bpm)).toBeLessThanOrEqual(0.25);
    const bar = (4 * 60) / (grid?.bpm ?? bpm);
    expect(grid?.originSec ?? -1).toBeGreaterThanOrEqual(0);
    expect(grid?.originSec ?? bar).toBeLessThan(bar);
    const cycles = Math.round((firstDrum - (grid?.originSec ?? 0)) / bar);
    expect(Math.abs((grid?.originSec ?? 0) + cycles * bar - firstDrum)).toBeLessThan(0.03);
  });

  it("returns null when there are too few hits or no duration", () => {
    expect(estimateDrumGrid(groove(100, 0.3, 1).slice(0, 4), 30)).toBeNull();
    expect(estimateDrumGrid(groove(100, 0.3, 2), 0)).toBeNull();
  });

  it("picks the crash and kick downbeat over the other three beat positions", () => {
    const bar = 2; // 120 BPM
    const hits: GridHit[] = [];
    for (let index = 0; index < 8; index += 1) {
      const start = 0.5 + index * bar;
      hits.push({ timeSec: start, pad: "crash_left", strength: 0.9 });
      hits.push({ timeSec: start, pad: "kick", strength: 0.95 });
      hits.push({ timeSec: start + 0.5, pad: "snare", strength: 0.9 });
      hits.push({ timeSec: start + 1.0, pad: "kick", strength: 0.85 });
      hits.push({ timeSec: start + 1.5, pad: "snare", strength: 0.9 });
    }
    const origin = estimateDownbeatOrigin(hits, 120);
    expect(origin).toBeCloseTo(0.5, 2);
  });
});
