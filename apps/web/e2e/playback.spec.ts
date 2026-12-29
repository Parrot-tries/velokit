import { expect, test, type Page } from "@playwright/test";

function collectPageErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on("pageerror", (error) => {
    errors.push(error.message);
  });
  return errors;
}

function parseTransportSeconds(text: string): number {
  const match = /^(\d+):(\d+(?:\.\d+)?)/.exec(text.trim());
  if (!match) throw new Error(`Unexpected transport time text: ${text}`);
  return Number(match[1]) * 60 + Number(match[2]);
}

test.describe("VeloKit playback", () => {
  test("transport plays, loads the clock worklet, counts stray presses and wraps an A-B loop", async ({
    page,
  }) => {
    const errors = collectPageErrors(page);
    await page.goto("/play?groove=pocket-backbeat");
    await expect(page.getByRole("heading", { level: 1, name: "Pocket Backbeat" })).toBeVisible();

    await page.getByRole("button", { name: /play playback/i }).click();
    await expect(page.getByRole("button", { name: /pause playback/i })).toBeVisible();

    await expect
      .poll(
        async () => parseTransportSeconds(await page.locator(".transport-time").innerText()),
        { timeout: 6_000 },
      )
      .toBeGreaterThan(0.3);

    // Crash-left has no note anywhere near this moment, so it must count as a stray press.
    await page.keyboard.press("KeyQ");
    await expect(page.locator(".hud-combo small")).toContainText(/[1-9]\d* stray/);

    // Set an A-B loop while playing and wait for at least one wrap.
    await page.getByRole("button", { name: "More controls" }).click();
    await page.getByRole("button", { name: "Set A", exact: true }).click();
    await page.waitForTimeout(650);
    await page.getByRole("button", { name: "Set B", exact: true }).click();
    await expect(page.locator(".loop-readout")).not.toContainText("B —");
    await expect(page.getByRole("button", { name: /loop on/i })).toBeVisible();

    const readout = await page.locator(".loop-readout").innerText();
    const bMatch = /B (\d+):(\d+(?:\.\d+)?)/.exec(readout);
    if (!bMatch) throw new Error(`Loop B point missing from readout: ${readout}`);
    const loopB = Number(bMatch[1]) * 60 + Number(bMatch[2]);

    await page.waitForTimeout(1900);
    const afterWrap = parseTransportSeconds(await page.locator(".transport-time").innerText());
    expect(afterWrap).toBeLessThan(loopB + 0.1);

    // The worklet must be online and publishing telemetry through SAB when the build is
    // cross-origin isolated, or through the MessagePort fallback otherwise.
    await page.getByRole("button", { name: "Telemetry", exact: true }).click();
    const drawer = page.getByRole("complementary", { name: "Practice telemetry" });
    await expect(drawer).toBeVisible();
    await expect(drawer).toContainText(
      /SharedArrayBuffer ring telemetry|MessagePort telemetry fallback/,
    );
    await expect(drawer).toContainText("worklet online");
    await expect(drawer).toContainText(/Rendered frames/);

    await page.getByRole("button", { name: "Pause playback" }).click();
    await expect(page.getByRole("button", { name: /resume playback/i })).toBeVisible();
    expect(errors).toEqual([]);
  });

  test("pressing Enter toggles playback and Stop rewinds to zero", async ({ page }) => {
    const errors = collectPageErrors(page);
    await page.goto("/play");
    // Clicking the lane in strum view starts playback, so focus elsewhere before testing Enter.
    await page.locator("h1").first().click();
    await page.keyboard.press("Enter");
    await expect(page.getByRole("button", { name: /pause playback/i })).toBeVisible();
    await page.waitForTimeout(500);
    await page.keyboard.press("Enter");
    await expect(page.getByRole("button", { name: /resume playback/i })).toBeVisible();
    await page.getByRole("button", { name: "Stop and return to start" }).click();
    await expect(page.locator(".transport-time")).toContainText("00:00.00 /");
    await expect(page.getByRole("button", { name: /play playback/i })).toBeVisible();
    expect(errors).toEqual([]);
  });
});
