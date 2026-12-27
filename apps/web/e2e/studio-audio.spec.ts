import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";

function collectPageErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on("pageerror", (error) => {
    errors.push(error.message);
  });
  return errors;
}

/**
 * Builds a 3.2 s 16-bit mono WAV with three noise-led percussive hits at 0.6 s, 1.5 s
 * and 2.4 s. The short noise burst plus low body passes the detector's broadband
 * percussion gate, the same way a real snare or kick attack does.
 */
function buildClickTrackWav(): Buffer {
  const sampleRate = 22_050;
  const seconds = 3.2;
  const frameCount = Math.floor(sampleRate * seconds);
  const samples = new Float32Array(frameCount);
  const hits = [0.6, 1.5, 2.4];
  hits.forEach((startSec, hitIndex) => {
    const start = Math.floor(startSec * sampleRate);
    const burstLength = Math.floor(0.14 * sampleRate);
    let seed = 0x1234_5678 ^ (hitIndex * 0x9e37);
    for (let index = 0; index < burstLength && start + index < frameCount; index += 1) {
      const t = index / sampleRate;
      const envelope = Math.exp(-t * 38);
      seed = (Math.imul(seed, 1_664_525) + 1_013_904_223) | 0;
      const noise = ((seed >>> 8) & 0xffff) / 0x7fff - 1;
      const bodyFrequency = hitIndex === 2 ? 70 : 190;
      const body = Math.sin(2 * Math.PI * bodyFrequency * t);
      samples[start + index] = 0.72 * envelope * (body * 0.3 + noise * 0.85);
    }
  });

  const dataBytes = frameCount * 2;
  const buffer = Buffer.alloc(44 + dataBytes);
  buffer.write("RIFF", 0, "ascii");
  buffer.writeUInt32LE(36 + dataBytes, 4);
  buffer.write("WAVE", 8, "ascii");
  buffer.write("fmt ", 12, "ascii");
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20);
  buffer.writeUInt16LE(1, 22);
  buffer.writeUInt32LE(sampleRate, 24);
  buffer.writeUInt32LE(sampleRate * 2, 28);
  buffer.writeUInt16LE(2, 32);
  buffer.writeUInt16LE(16, 34);
  buffer.write("data", 36, "ascii");
  buffer.writeUInt32LE(dataBytes, 40);
  for (let index = 0; index < frameCount; index += 1) {
    const value = Math.max(-1, Math.min(1, samples[index] ?? 0));
    buffer.writeInt16LE(Math.round(value * 32767), 44 + index * 2);
  }
  return buffer;
}

test.describe("VeloKit studio audio + auto-chart worker", () => {
  test("decodes a local WAV, runs the auto-chart worker, applies hits and saves the chart", async ({
    page,
  }) => {
    const errors = collectPageErrors(page);
    await page.goto("/studio");
    await expect(page.locator(".timeline-editor")).toBeVisible();

    const dir = mkdtempSync(join(tmpdir(), "velokit-e2e-"));
    const wavPath = join(dir, "three-clicks.wav");
    writeFileSync(wavPath, buildClickTrackWav());

    await page.locator('input[type="file"]').setInputFiles(wavPath);
    await expect(page.locator(".wave-meta")).toContainText("Duration", { timeout: 15_000 });
    await expect(page.locator(".wave-meta")).toContainText("48000 Hz");
    await expect(page.locator(".inline-success")).toContainText("Decoded three-clicks.wav");

    // Audio duration (3.2 s) replaces the blank 8 s chart duration.
    await expect(page.locator(".tl-count")).toContainText("3.2 s");

    const runButton = page.getByRole("button", { name: "Run auto-chart" });
    await expect(runButton).toBeEnabled();
    await runButton.click();

    const replaceButton = page.getByRole("button", { name: "Replace notes with hits" });
    await expect(replaceButton).toBeVisible({ timeout: 30_000 });
    // The worker prefers the Rust WASM package when it is built; otherwise the pure-TS mirror runs.
    await expect(page.locator(".studio-sidebar")).toContainText(/Engine\s+(Rust WASM|TS fallback)/);
    const hitsText = await page.locator(".studio-sidebar .ac-stats").last().innerText();
    const hitsMatch = /Hits\s+(\d+)/.exec(hitsText);
    if (!hitsMatch) throw new Error(`Hits statistic missing: ${hitsText}`);
    expect(Number(hitsMatch[1])).toBeGreaterThanOrEqual(3);

    await replaceButton.click();
    await expect(page.locator(".inline-success").first()).toContainText(/Replaced the chart with \d+ hits/);
    const noteCount = await page.locator(".tl-note").count();
    expect(noteCount).toBeGreaterThanOrEqual(3);

    // Save and check the saved library entry plus the shareable URL.
    await page.getByRole("button", { name: "Save to browser" }).click();
    await expect(page.locator(".saved-item")).toHaveCount(1);
    await expect(page.locator(".saved-item")).toContainText("Untitled Groove");
    await expect(page).toHaveURL(/custom=custom-/);
    expect(errors).toEqual([]);
  });
});
