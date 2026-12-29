import { expect, test, type Page } from "@playwright/test";

function collectPageErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on("pageerror", (error) => {
    errors.push(error.message);
  });
  return errors;
}

test.describe("VeloKit smoke", () => {
  test("landing page renders hero and all four starter grooves", async ({ page }) => {
    const errors = collectPageErrors(page);
    await page.goto("/");
    await expect(
      page.getByRole("heading", { level: 1, name: /falling-note highway/i }),
    ).toBeVisible();
    await expect(page.locator(".groove-card")).toHaveCount(4);
    await expect(page.locator(".groove-card h3")).toHaveText([
      "Pocket Backbeat",
      "Ghost-Note Funk",
      "Linear Fill Study",
      "Half-Time Shuffle",
    ]);
    await expect(page.getByRole("link", { name: "Practice" }).first()).toBeVisible();
    expect(errors).toEqual([]);
  });

  test("play page renders transport, highway, ten-piece kit and URL state", async ({ page }) => {
    const errors = collectPageErrors(page);
    await page.goto("/play?groove=ghost-note-funk&speed=0.75&pad=kick&loop=1&a=1.5&b=4");
    await expect(page.getByRole("heading", { level: 1, name: "Ghost-Note Funk" })).toBeVisible();
    await expect(page.getByRole("img", { name: /falling-note drum highway/i })).toBeVisible();
    await expect(page.locator(".kit-pad")).toHaveCount(10);
    await expect(page.getByRole("button", { name: /play playback/i })).toBeVisible();
    await expect(page.getByLabel("Pad focus filter")).toHaveValue("kick");
    await expect(page.getByLabel("Practice speed")).toHaveValue("0.75");
    await expect(page.locator(".toolbar-status")).toContainText(/filtered from/);
    // Advanced transport controls stay folded until More controls is opened.
    await expect(page.locator(".loop-readout")).toHaveCount(0);
    await page.getByRole("button", { name: "More controls" }).click();
    await expect(page.locator(".loop-readout")).toContainText("A 00:01.50");
    await expect(page.locator(".loop-readout")).toContainText("B 00:04.00");
    await expect(page.getByRole("button", { name: /pause playback|play playback/i })).toBeVisible();
    await expect(page.locator(".transport-hint")).toHaveCount(0);
    expect(errors).toEqual([]);
  });

  test("play page keyboard triggers the kit and selecting a groove updates the URL", async ({ page }) => {
    const errors = collectPageErrors(page);
    await page.goto("/play");
    await expect(page.getByRole("heading", { level: 1, name: "Pocket Backbeat" })).toBeVisible();
    await expect(page).toHaveURL(/groove=pocket-backbeat/);

    await page.getByLabel("Starter groove").selectOption("linear-fill-study");
    await expect(page.getByRole("heading", { level: 1, name: "Linear Fill Study" })).toBeVisible();
    await expect(page).toHaveURL(/groove=linear-fill-study/);

    await page.getByLabel("Starter groove").blur();
    await page.keyboard.press("KeyF");
    await expect(page.locator(".kit-badge")).toContainText("Snare");
    expect(errors).toEqual([]);
  });

  test("telemetry drawer opens and closes", async ({ page }) => {
    const errors = collectPageErrors(page);
    await page.goto("/play");
    await page.getByRole("button", { name: "More controls" }).click();
    await page.getByRole("button", { name: "Telemetry", exact: true }).click();
    const drawer = page.getByRole("complementary", { name: "Practice telemetry" });
    await expect(drawer).toBeVisible();
    await expect(drawer.getByRole("heading", { name: "Telemetry" })).toBeVisible();
    await expect(drawer).toContainText("Clock source");
    await page.getByRole("button", { name: "Close telemetry" }).click();
    await expect(drawer).toHaveCount(0);
    expect(errors).toEqual([]);
  });

  test("studio page shows waveform timeline, details form and gated auto-chart", async ({ page }) => {
    const errors = collectPageErrors(page);
    await page.goto("/studio");
    await expect(
      page.getByRole("heading", { level: 1, name: /build a chart on the waveform timeline/i }),
    ).toBeVisible();
    await expect(page.locator(".timeline-editor")).toBeVisible();
    await expect(page.locator(".tl-label-row")).toHaveCount(10);
    await expect(page.getByLabel("Title", { exact: true })).toHaveValue("Untitled Groove");
    await expect(page.locator(".ac-warning").first()).toContainText(/approximate transcription/i);
    const runButton = page.getByRole("button", { name: "Run auto-chart" });
    await expect(runButton).toBeDisabled();

    // Add a note in Add mode through a lane Click.
    await page.getByRole("button", { name: "Add Snare notes" }).click();
    const lanes = page.locator(".tl-lanes");
    const box = await lanes.boundingBox();
    if (!box) throw new Error("Timeline lanes are not laid out");
    await lanes.click({ position: { x: 40, y: 42 * 1 + 20 } });
    await expect(page.locator(".tl-note")).toHaveCount(1);
    await expect(page.locator(".tl-count")).toContainText("1 notes");

    // Save to browser.
    await page.getByRole("button", { name: "Save to browser" }).click();
    await expect(page.locator(".saved-item")).toHaveCount(1);
    await expect(page.locator(".saved-item")).toContainText("Untitled Groove");
    await expect(page).toHaveURL(/custom=custom-/);
    expect(errors).toEqual([]);
  });

  test("calibrate page runs the wizard through review and saves offsets", async ({ page }) => {
    const errors = collectPageErrors(page);
    await page.goto("/calibrate");
    await expect(
      page.getByRole("heading", { level: 2, name: /tune the clock to your hands/i }),
    ).toBeVisible();
    await page.getByRole("button", { name: /continue to input offset/i }).click();
    await expect(page.getByRole("heading", { name: "Input offset" })).toBeVisible();
    await page.getByRole("button", { name: "+20", exact: true }).click();
    await page.getByRole("button", { name: /review offsets/i }).click();
    await expect(page.getByRole("heading", { name: /review & apply/i })).toBeVisible();
    await page.getByRole("button", { name: /apply & save calibration/i }).click();
    await expect(page.locator(".inline-success").first()).toContainText(
      /Saved 0 ms audio and \+20 ms input offset with 0 tap samples/i,
    );
    await page.getByRole("link", { name: "Back to Play" }).click();
    await expect(page.getByRole("heading", { level: 1, name: "Pocket Backbeat" })).toBeVisible();
    expect(errors).toEqual([]);
  });
});
