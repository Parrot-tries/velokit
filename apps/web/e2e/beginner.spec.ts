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

const RECORDED_TEST_CHART = {
  schemaVersion: 1,
  id: "custom-local-test",
  title: "Recorded Song Test",
  artist: "Local file",
  license: "CC-BY-4.0",
  difficulty: "beginner",
  audio: { mode: "local", durationSec: 12, offsetMs: 0 },
  tempo: { bpm: 100, timeSignature: [4, 4], beats: [] },
  kitMapping: {
    kick: "Kick 1",
    snare: "Snare 1",
    hihat_closed: "Closed Hi-Hat",
    hihat_open: "Open Hi-Hat",
    tom_high: "High Tom",
    tom_mid: "Mid Tom",
    tom_floor: "Floor Tom",
    crash_left: "Crash Left",
    crash_right: "Crash Right",
    ride: "Ride 1",
  },
  midiMapping: { "36": "kick", "38": "snare", "42": "hihat_closed" },
  notes: [
    { id: "n1", timeSec: 1, pad: "kick", hand: "R", velocity: 0.8 },
    { id: "n2", timeSec: 1.5, pad: "snare", hand: "L", velocity: 0.8 },
  ],
};

test.describe("VeloKit beginner path", () => {
  test("start page explains the three steps, keys and options in plain language", async ({
    page,
  }) => {
    const errors = collectPageErrors(page);
    await page.goto("/start");

    await expect(
      page.getByRole("heading", { level: 1, name: /play drums in three easy steps/i }),
    ).toBeVisible();
    await expect(page.locator(".start-step")).toHaveCount(3);
    await expect(page.locator(".start-pad")).toHaveCount(10);
    await expect(page.locator(".start-pad").first()).toContainText("Kick");

    const easy = page.getByTestId("start-easy");
    await expect(easy).toBeVisible();
    await expect(easy).toHaveAttribute("href", /easy=1/);
    await expect(easy).toHaveAttribute("href", /groove=pocket-backbeat/);

    // In a browser tab the YouTube card points at the desktop download instead of pretending to work.
    await expect(page.locator(".start-choice-grid")).toContainText(/free Windows app/i);
    await expect(
      page.locator(".start-choice-grid").getByRole("link", { name: "Download for Windows" }),
    ).toHaveAttribute("href", /releases\/latest\/download\/VeloKit-Setup\.exe$/);
    await expect(
      page.locator(".start-glossary dt").filter({ hasText: "Auto-chart" }),
    ).toHaveCount(1);

    // Every starter groove has its own one-click Easy card; Pocket Backbeat leads.
    await expect(page.locator(".start-groove-card")).toHaveCount(4);
    await expect(page.locator(".start-groove-card h3")).toHaveText([
      "Pocket Backbeat",
      "Ghost-Note Funk",
      "Linear Fill Study",
      "Half-Time Shuffle",
    ]);
    await expect(page.getByTestId("start-groove-pocket-backbeat")).toHaveAttribute(
      "href",
      "/play?easy=1&groove=pocket-backbeat",
    );
    await expect(page.getByTestId("start-groove-ghost-note-funk")).toHaveAttribute(
      "href",
      "/play?easy=1&groove=ghost-note-funk",
    );
    await expect(page.locator(".start-groove-card").first()).toContainText("Start here");

    await expect(page.getByRole("link", { name: "Start here", exact: true }).first()).toBeVisible();
    expect(errors).toEqual([]);
  });

  test("easy mode preset slows to 0.65x with guide hits and metronome, and toggles back", async ({
    page,
  }) => {
    const errors = collectPageErrors(page);
    await page.goto("/play?easy=1&groove=pocket-backbeat");
    await expect(page.getByRole("heading", { level: 1, name: "Pocket Backbeat" })).toBeVisible();

    const guide = page.locator(".beginner-bar");
    await expect(guide).toContainText(/Press Play or Enter/i);
    await expect(guide.locator(".beginner-steps li")).toHaveCount(3);

    const speed = page.getByLabel("Practice speed");
    const easy = page.locator(".beginner-toggle");
    // Secondary sound toggles live behind More controls so the page opens clean.
    await expect(page.getByRole("button", { name: "Guide hits" })).toHaveCount(0);
    await page.getByRole("button", { name: "More controls" }).click();
    const guideButton = page.getByRole("button", { name: "Guide hits" });
    const metronome = page.getByRole("button", { name: "Metronome" });

    await expect(speed).toHaveValue("0.65");
    await expect(easy).toHaveAttribute("aria-pressed", "true");
    await expect(easy).toHaveText(/On/);
    await expect(guideButton).toHaveAttribute("aria-pressed", "true");
    await expect(metronome).toHaveAttribute("aria-pressed", "true");
    await expect(page.locator(".beginner-bar")).toHaveClass(/is-easy/);

    // Turning easy mode off restores 1x speed.
    await easy.click();
    await expect(easy).toHaveAttribute("aria-pressed", "false");
    await expect(easy).toHaveText(/Off/);
    await expect(speed).toHaveValue("1");
    await expect(page.locator(".inline-info").first()).toContainText(/Easy mode off/i);

    // Turning it back on re-applies 0.65x, guide hits and metronome.
    await easy.click();
    await expect(easy).toHaveAttribute("aria-pressed", "true");
    await expect(speed).toHaveValue("0.65");
    await expect(guideButton).toHaveAttribute("aria-pressed", "true");
    await expect(metronome).toHaveAttribute("aria-pressed", "true");
    await expect(page).toHaveURL(/speed=0\.65/);
    expect(errors).toEqual([]);
  });

  test("fresh playback plays a four-beat count-in before the chart starts", async ({ page }) => {
    const errors = collectPageErrors(page);
    await page.goto("/play?groove=pocket-backbeat");
    await expect(page.getByRole("heading", { level: 1, name: "Pocket Backbeat" })).toBeVisible();

    await page.getByRole("button", { name: "More controls" }).click();
    const countInButton = page.getByRole("button", { name: "Count-in" });
    await expect(countInButton).toHaveAttribute("aria-pressed", "true");

    await page.getByRole("button", { name: /play playback/i }).click();
    const overlay = page.locator(".count-in-overlay");
    await expect(overlay).toBeVisible();
    await expect(overlay.locator(".count-in-label")).toHaveText("Count-in");
    await expect(overlay.locator(".count-in-number")).toHaveText("4");

    // While counting in, the chart clock has not started.
    const early = parseTransportSeconds(await page.locator(".transport-time").innerText());
    expect(early).toBeLessThan(0.05);

    // Pocket Backbeat is 92 BPM, so four beats take about 2.6 s.
    await expect(overlay).toHaveCount(0, { timeout: 6_000 });
    await expect
      .poll(
        async () => parseTransportSeconds(await page.locator(".transport-time").innerText()),
        { timeout: 3_000 },
      )
      .toBeGreaterThan(0.2);
    expect(errors).toEqual([]);
  });

  test("changing speed during the count-in restarts the count-in instead of skipping it", async ({
    page,
  }) => {
    const errors = collectPageErrors(page);
    await page.goto("/play?groove=pocket-backbeat");
    await expect(page.getByRole("heading", { level: 1, name: "Pocket Backbeat" })).toBeVisible();

    await page.getByRole("button", { name: /play playback/i }).click();
    const overlay = page.locator(".count-in-overlay");
    await expect(overlay).toBeVisible();

    await page.getByLabel("Practice speed").selectOption("1");
    // The speed change re-arms the count-in at the new tempo.
    await expect(overlay).toBeVisible();
    await expect(overlay.locator(".count-in-number")).toHaveText("4");
    await page.waitForTimeout(900);
    const stillCounting = parseTransportSeconds(await page.locator(".transport-time").innerText());
    expect(stillCounting).toBeLessThan(0.05);
    await expect(overlay).toBeVisible();

    await expect(overlay).toHaveCount(0, { timeout: 4_000 });
    await expect
      .poll(
        async () => parseTransportSeconds(await page.locator(".transport-time").innerText()),
        { timeout: 3_000 },
      )
      .toBeGreaterThan(0.2);
    expect(errors).toEqual([]);
  });

  test("count-in can be turned off and offers no lead-in overlay", async ({ page }) => {
    const errors = collectPageErrors(page);
    await page.goto("/play?groove=pocket-backbeat");

    await page.getByRole("button", { name: "More controls" }).click();
    const countInButton = page.getByRole("button", { name: "Count-in" });
    await countInButton.click();
    await expect(countInButton).toHaveAttribute("aria-pressed", "false");

    await page.getByRole("button", { name: /play playback/i }).click();
    await expect(page.locator(".count-in-overlay")).toHaveCount(0);
    await expect
      .poll(
        async () => parseTransportSeconds(await page.locator(".transport-time").innerText()),
        { timeout: 2_000 },
      )
      .toBeGreaterThan(0.05);
    expect(errors).toEqual([]);
  });

  test("recorded songs default to no synthetic guide hits, even in Easy mode", async ({ page }) => {
    const errors = collectPageErrors(page);
    // A legacy v0 payload keeps the test small; the app migrates it on load. The stored
    // setting has guide hits on, which recorded audio must override.
    await page.addInitScript((chart) => {
      if (window.localStorage.getItem("velokit.state.v1")) return;
      window.localStorage.setItem(
        "velokit.state.v1",
        JSON.stringify({
          version: 0,
          settings: { guide: true, metronome: false },
          charts: [chart],
          history: [],
        }),
      );
    }, RECORDED_TEST_CHART);

    await page.goto("/play?custom=custom-local-test");
    await expect(page.getByRole("heading", { level: 1, name: "Recorded Song Test" })).toBeVisible();

    await page.getByRole("button", { name: "More controls" }).click();
    const guideButton = page.getByRole("button", { name: "Guide hits" });
    const metronome = page.getByRole("button", { name: "Metronome" });
    await expect(guideButton).toHaveAttribute("aria-pressed", "false");

    // Guide hits can still be switched on explicitly for a synth demo.
    await guideButton.click();
    await expect(guideButton).toHaveAttribute("aria-pressed", "true");
    await guideButton.click();
    await expect(guideButton).toHaveAttribute("aria-pressed", "false");

    // Easy mode on recorded audio only slows down and turns on the metronome.
    await page.locator(".beginner-toggle").click();
    await expect(page.getByLabel("Practice speed")).toHaveValue("0.65");
    await expect(metronome).toHaveAttribute("aria-pressed", "true");
    await expect(guideButton).toHaveAttribute("aria-pressed", "false");
    expect(errors).toEqual([]);
  });

  test("studio Paste & chart reads the clipboard and validates the link before importing", async ({
    page,
  }) => {
    const errors = collectPageErrors(page);
    await page.addInitScript(() => {
      const w = window as unknown as {
        __clipboardText: string;
        __pastedImports: string[];
        velokitDesktop: unknown;
      };
      w.__clipboardText = "";
      w.__pastedImports = [];
      w.velokitDesktop = {
        isDesktop: true,
        platform: "win32",
        versions: { app: "1.6.2", electron: "45.8.2", chrome: "140" },
        importYouTube: async (url: string) => {
          w.__pastedImports.push(url);
          return { ok: false, error: "Simulated import stop" };
        },
      };
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: {
          readText: async () => w.__clipboardText,
        },
      });
    });

    await page.goto("/studio");
    await expect(page.locator(".studio-quickstart")).toContainText(/New here\?/);
    await expect(page.locator(".youtube-badge.is-desktop")).toHaveText("Desktop app");

    const pasteButton = page.getByRole("button", { name: "Paste & chart" });
    await expect(pasteButton).toBeEnabled();

    // Not a link: explain what to copy and do not call the desktop import bridge.
    await page.evaluate(() => {
      (window as unknown as { __clipboardText: string }).__clipboardText = "just some text";
    });
    await pasteButton.click();
    await expect(page.locator(".youtube-import .inline-alert")).toContainText(/does not look like a link/i);

    // A real link is written into the box and sent to the import bridge unchanged.
    const link = "https://www.youtube.com/watch?v=dQw4w9WgXcQ";
    await page.evaluate((value) => {
      (window as unknown as { __clipboardText: string }).__clipboardText = value;
    }, link);
    await pasteButton.click();
    await expect(page.locator(".youtube-import .inline-alert")).toContainText("Simulated import stop");
    await expect(page.locator("#studio-youtube-url")).toHaveValue(link);
    const calls = await page.evaluate(
      () => (window as unknown as { __pastedImports: string[] }).__pastedImports,
    );
    expect(calls).toEqual([link]);
    expect(errors).toEqual([]);
  });
});
