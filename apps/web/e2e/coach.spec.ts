import { expect, test, type Page } from "@playwright/test";

function collectPageErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on("pageerror", (error) => {
    errors.push(error.message);
  });
  return errors;
}

test.describe("VeloKit Coach bar and simple default layout", () => {
  test("Coach bar tells a beginner what to press before and during playback", async ({ page }) => {
    const errors = collectPageErrors(page);
    await page.goto("/play?groove=pocket-backbeat");
    await expect(page.getByRole("heading", { level: 1, name: "Pocket Backbeat" })).toBeVisible();

    const coach = page.locator(".coach-bar");
    await expect(coach).toHaveAttribute("data-tone", "ready");
    await expect(coach.locator(".coach-headline")).toHaveText("Press Space or Enter to start");
    await expect(coach).toContainText(/First up: .* at 0:00/);
    await expect(coach).toContainText(/four count-in clicks/i);
    await expect(coach.locator(".coach-part")).toContainText("Part 1");

    // Advanced transport groups stay folded by default; the simple hint explains where they are.
    await expect(page.locator(".transport-simple-hint")).toContainText(/More controls/);
    await expect(page.getByRole("button", { name: "Guide hits" })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Telemetry", exact: true })).toHaveCount(0);

    // Turn the count-in off, start, and watch the Coach move to the upcoming block then STRUM NOW.
    await page.getByRole("button", { name: "More controls" }).click();
    await expect(page.getByRole("button", { name: "More controls" })).toHaveAttribute(
      "aria-expanded",
      "true",
    );
    await page.getByRole("button", { name: "Count-in" }).click();
    // Space is the single key: it starts playback from stopped, then strums in play.
    await page.keyboard.press("Space");
    await expect(page.getByRole("button", { name: /pause playback/i })).toBeVisible();

    await expect(coach.locator(".coach-headline")).toHaveText(/^Next: /);
    await expect(coach).toHaveAttribute("data-tone", "waiting");
    await expect(coach).toHaveAttribute("data-tone", "now", { timeout: 4_000 });
    await expect(coach.locator(".coach-headline")).toContainText("STRUM NOW");
    await expect(coach.locator(".coach-count")).toHaveText("NOW");

    // Pausing switches the Coach to a resume instruction; Space resumes.
    await page.getByRole("button", { name: /pause playback/i }).click();
    await expect(coach).toHaveAttribute("data-tone", "paused");
    await expect(coach.locator(".coach-headline")).toHaveText("Paused");
    await page.keyboard.press("Space");
    await expect(page.getByRole("button", { name: /pause playback/i })).toBeVisible();
    expect(errors).toEqual([]);
  });

  test("a start-page groove card opens Easy mode directly and the song options fold away", async ({
    page,
  }) => {
    const errors = collectPageErrors(page);
    await page.goto("/start");
    await page.getByTestId("start-groove-ghost-note-funk").click();
    await expect(page.getByRole("heading", { level: 1, name: "Ghost-Note Funk" })).toBeVisible();
    // The URL syncs the Easy preset as speed=0.65; the button and settings confirm Easy mode.
    await expect(page).toHaveURL(/speed=0\.65/);
    await expect(page).toHaveURL(/groove=ghost-note-funk/);
    await expect(page.locator(".beginner-toggle")).toHaveAttribute("aria-pressed", "true");
    await expect(page.getByLabel("Practice speed")).toHaveValue("0.65");
    // Pad focus is a secondary option: folded inside More song options.
    await expect(page.locator(".toolbar-more summary")).toHaveText("More song options");
    await expect(page.getByLabel("Pad focus filter")).toHaveValue("");
    expect(errors).toEqual([]);
  });
});
