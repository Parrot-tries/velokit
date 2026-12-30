import { resolve } from "node:path";
import { expect, test, type Page } from "@playwright/test";

function collectPageErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on("pageerror", (error) => {
    errors.push(error.message);
  });
  return errors;
}

/**
 * `e2e/fixtures/drum-loop.wav` is a 4-bar 92 BPM groove at 48 kHz mono rendered
 * from the bundled recorded acoustic kit: kick on 1 and 3, snare on 2 and 4,
 * eighth-note closed hats, a crash on bar 1 and an open hat at the end.
 */
const DRUM_LOOP_WAV = resolve(process.cwd(), "e2e/fixtures/drum-loop.wav");

test.describe("VeloKit studio audio + auto-chart worker", () => {
  test("decodes a local WAV, runs the auto-chart worker, applies hits and saves the chart", async ({
    page,
  }) => {
    const errors = collectPageErrors(page);
    await page.goto("/studio");
    await expect(page.locator(".timeline-editor")).toBeVisible();

    await page.locator('input[type="file"]').setInputFiles(DRUM_LOOP_WAV);
    await expect(page.locator(".wave-meta")).toContainText("Duration", { timeout: 15_000 });
    await expect(page.locator(".wave-meta")).toContainText("48000 Hz");
    await expect(page.locator(".inline-success")).toContainText("Decoded drum-loop.wav");

    // Audio duration (11.6 s) replaces the blank 8 s chart duration.
    await expect(page.locator(".tl-count")).toContainText("11.6 s");

    const runButton = page.getByRole("button", { name: "Run auto-chart" });
    await expect(runButton).toBeEnabled();
    await runButton.click();

    const replaceButton = page.getByRole("button", { name: "Replace notes with hits" });
    await expect(replaceButton).toBeVisible({ timeout: 30_000 });
    // The worker prefers the Dettato ONNX model, then Rust WASM, then the pure-TS mirror.
    await expect(page.locator(".studio-sidebar")).toContainText(
      /Engine\s+(Dettato drum model|Rust WASM detector|pure-TypeScript fallback detector)/,
      { timeout: 60_000 },
    );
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
