import { expect, test, type Page } from "@playwright/test";

function collectPageErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on("pageerror", (error) => {
    errors.push(error.message);
  });
  return errors;
}

test.describe("VeloKit strum view, recorded kit and song map", () => {
  test("strum view loads the recorded acoustic kit and lists timestamped parts with drum detail", async ({
    page,
  }) => {
    const errors = collectPageErrors(page);
    await page.goto("/play?groove=pocket-backbeat");
    await expect(page.getByRole("heading", { level: 1, name: "Pocket Backbeat" })).toBeVisible();

    // Strum view is the default lane and keeps the accessible highway label.
    await expect(page.getByRole("button", { name: "Strum view" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    await expect(page.getByRole("img", { name: /falling-note drum highway/i })).toBeVisible();

    // The bundled recorded kit finishes decoding in the background and reports the CC BY credit.
    const kitStatus = page.locator(".kit-status");
    await expect(kitStatus).toHaveClass(/kit-status-recorded/, { timeout: 20_000 });
    await expect(kitStatus).toContainText("Recorded acoustic drum kit loaded");
    await expect(kitStatus).toContainText("Re: TUNES");
    await expect(kitStatus).toContainText("CC BY 4.0");

    // Pocket Backbeat (8 bars, 92 BPM) becomes two four-bar parts with timestamps.
    const parts = page.locator(".part-card");
    await expect(parts).toHaveCount(2);
    const first = parts.first();
    await expect(first).toContainText("0:00 – 0:10");
    await expect(first).toContainText("Part 1");
    await expect(first).toContainText("Bars 1–4");
    await expect(first).toContainText("Opening groove");
    await expect(first).toContainText("Closed Hi-Hat");
    await expect(first).toContainText("×32");
    await expect(first.locator(".part-row")).toHaveCount(4);
    // 4 bars × 16 steps per row, and all 58 part hits rendered as filled cells.
    await expect(first.locator(".part-cell")).toHaveCount(4 * 4 * 16);
    await expect(first.locator(".part-cell.is-hit")).toHaveCount(58);
    await expect(first.locator(".part-grid").first()).toHaveAttribute("title", /Bar 1: X/);
    expect(errors).toEqual([]);
  });

  test("Space strums the nearest chord, scores its drums, and part looping seeks to the timestamp", async ({
    page,
  }) => {
    const errors = collectPageErrors(page);
    await page.goto("/play?groove=pocket-backbeat");
    await expect(page.getByRole("heading", { level: 1, name: "Pocket Backbeat" })).toBeVisible();
    await expect(page.locator(".kit-status")).toHaveClass(/kit-status-recorded/, { timeout: 20_000 });

    // Turn the count-in off so the first blocks start immediately.
    await page.getByRole("button", { name: "More controls" }).click();
    await page.getByRole("button", { name: "Count-in" }).click();
    await page.getByRole("button", { name: /play playback/i }).click();
    await expect(page.getByRole("button", { name: /pause playback/i })).toBeVisible();

    // Strum in a tight loop across the first beats; any press inside ±120 ms snaps to a block.
    for (let index = 0; index < 24; index += 1) {
      await page.keyboard.press("Space");
      await page.waitForTimeout(45);
    }
    const hud = page.locator(".play-hud");
    await expect(hud).toContainText(/[1-9]\d* \/ 117 judged/);
    await expect(hud).not.toContainText("Awaiting hits");

    // Loop Part 2 from the song map: loop points jump to the part's timestamps and playback
    // continues inside that window.
    await page.getByRole("button", { name: /Loop Part 2/i }).click();
    await expect(page.locator(".loop-readout")).toContainText("A 00:10.43");
    await expect(page.locator(".loop-readout")).toContainText("B 00:20.87");
    await expect(page.locator(".part-card.is-active")).toContainText("Part 2");
    await expect
      .poll(
        async () => {
          const text = await page.locator(".transport-time").innerText();
          const match = /^(\d+):(\d+(?:\.\d+)?)/.exec(text.trim());
          if (!match) return 0;
          return Number(match[1]) * 60 + Number(match[2]);
        },
        { timeout: 5_000 },
      )
      .toBeGreaterThan(10.4);

    // Switching to Highway view keeps timestamps in the URL state and restores the ten lanes.
    await page.getByRole("button", { name: "Highway view" }).click();
    await expect(page.getByRole("button", { name: "Highway view" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    await expect(page.locator(".highway-canvas")).toHaveAttribute(
      "aria-label",
      /^Falling-note drum highway for Pocket Backbeat\./,
    );
    await expect(page).toHaveURL(/view=highway/);
    expect(errors).toEqual([]);
  });
});
