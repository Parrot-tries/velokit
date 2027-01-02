import Link from "next/link";
import {
  STARTER_GROOVES,
  STARTER_GROOVE_BLURBS,
  countBars,
} from "@velokit/chart-schema";

const APP_VERSION = "1.7.0";
const REPO_URL = "https://github.com/Parrot-tries/velokit";
const RELEASES_URL = `${REPO_URL}/releases`;
const DOCS_URL = `${REPO_URL}/tree/main/docs`;
const SETUP_EXE_URL = `${REPO_URL}/releases/latest/download/VeloKit-Setup.exe`;
const PORTABLE_EXE_URL = `${REPO_URL}/releases/latest/download/VeloKit-Portable.exe`;

const DOWNLOAD_STEPS = [
  {
    step: "01",
    title: "Run the installer",
    body:
      "Double-click VeloKit-Setup.exe. If Windows SmartScreen appears, choose More info, then Run anyway. The build is not code-signed yet.",
  },
  {
    step: "02",
    title: "Pick a folder and install",
    body:
      "Keep the default per-user location or choose another folder. Setup adds a desktop shortcut and a Start Menu entry named VeloKit. The portable exe skips this step.",
  },
  {
    step: "03",
    title: "Paste a YouTube link, or start easy",
    body:
      "VeloKit opens on a Start here page. Choose Import a YouTube link, paste a public youtube.com/watch?v=… or youtu.be/… address and press Paste & chart — VeloKit fetches the audio on this machine, caches it and auto-charts it. New to drumming? Choose Start easy instead.",
  },
  {
    step: "04",
    title: "Press Open in Play and strum the blocks",
    body:
      "You do not have to edit hits first. The chart is saved automatically, the audio preloads from the local cache and a four-beat count-in plays before anything starts. Strum view puts every hit on one lane: press Space or tap the lane as each timestamped block reaches the strum line and the recorded acoustic kit plays every drum in it. The Song map below lists each part with timestamps, drum-by-drum, and lets you loop one part at a time. Easy mode starts at 0.65× speed with the metronome on; guide hits stay off by default for recorded songs, so VeloKit never adds drums to a track that has none.",
  },
  {
    step: "05",
    title: "No install? Use the browser build",
    body:
      "Every route on this site runs in a browser tab with local audio files, MIDI files and .velokit.json charts. YouTube import and the audio cache are desktop-only.",
  },
] as const;

const HERO_PADS = [
  { short: "KICK", name: "Kick", key: "Space", color: "#d97706" },
  { short: "SNARE", name: "Snare", key: "F", color: "#0284c7" },
  { short: "CH", name: "Closed hi-hat", key: "D", color: "#059669" },
  { short: "OH", name: "Open hi-hat", key: "S", color: "#0d9488" },
  { short: "T1", name: "High tom", key: "E", color: "#ea580c" },
  { short: "T2", name: "Mid tom", key: "R", color: "#db2777" },
  { short: "FT", name: "Floor tom", key: "W", color: "#9333ea" },
  { short: "CR-L", name: "Left crash", key: "Q", color: "#ca8a04" },
  { short: "CR-R", name: "Right crash", key: "P", color: "#4f46e5" },
  { short: "RIDE", name: "Ride", key: "O", color: "#2563eb" },
] as const;

/** Lane index and top edge (in SVG units) for the static highway illustration. */
const HIGHWAY_NOTES: ReadonlyArray<readonly [lane: number, y: number]> = [
  [0, 150],
  [0, 86],
  [1, 70],
  [1, 188],
  [2, 40],
  [2, 124],
  [2, 208],
  [3, 236],
  [4, 16],
  [4, 96],
  [5, 168],
  [6, 60],
  [7, 204],
  [8, 32],
  [9, 132],
];

const ARCHITECTURE_HIGHLIGHTS = [
  {
    number: "01",
    title: "AudioWorklet clock + SAB telemetry",
    body:
      "A dedicated clock worklet renders every quantum with an allocation-free process(), publishes peak, RMS and frame counters through a seqlock SharedArrayBuffer when the page is cross-origin isolated, and automatically falls back to MessagePort packets otherwise.",
  },
  {
    number: "02",
    title: "Canvas highway, SVG kit, zero per-frame React",
    body:
      "The falling-note highway paints inside its own requestAnimationFrame loop and reads song time through a ref. The ten-piece SVG kit recoils through the Web Animations API. React only re-renders on discrete events such as a judged hit or a transport change.",
  },
  {
    number: "03",
    title: "Learned drum transcription on-device, Rust core fallback",
    body:
      "The auto-chart worker runs the Dettato drum-kit model (Apache-2.0) through ONNX Runtime Web in 28 s windows over the full song: kick, snare, hats, toms, crashes and ride at 50 fps, with raw timing kept by default. crates/velokit-core validates charts, parses MIDI, runs storage migrations and owns the auto-chart pipeline; crates/velokit-dsp exposes it to WASM, with a pure-TypeScript mirror kept as fallback.",
  },
  {
    number: "04",
    title: "Deterministic, clock-injected judging",
    body:
      "HitDetector never reads wall clocks. Effective press time is press minus (inputOffset + audioOffset), graded at 35 ms / 75 ms / 120 ms windows. A-B loop wraps re-arm every note inside the range and fade audio edges so wraps never click.",
  },
  {
    number: "05",
    title: "Web MIDI Learn + calibration wizard",
    body:
      "Map any pad to any note with one Learn click, monitor incoming messages, scale velocity and measure your real tap lag against scheduled clicks. Offsets persist in versioned localStorage and feed judging immediately.",
  },
  {
    number: "06",
    title: "Charts that stay yours",
    body:
      "Every chart is a validated .velokit.json file. Import .mid files, load local WAV / MP3 / FLAC / OGG audio, edit notes on a zoomable waveform timeline and export. The Windows app adds a YouTube link field that fetches audio through yt-dlp and caches it locally for Play.",
  },
];

const QUICK_START = [
  {
    step: "Step 1",
    title: "Press Space to start, then strum",
    body:
      "Open Easy mode: 0.65× speed, guide hits and the metronome are already on. Press Space to start, then tap Space again each time a named block crosses the amber line. A big Coach bar above the lane always says what is next. Miss one? Nothing bad happens — keep going.",
    href: "/play?easy=1&groove=pocket-backbeat",
    linkLabel: "Start easy — Pocket Backbeat",
  },
  {
    step: "Step 2",
    title: "Slow down and loop the tricky part",
    body:
      "The screen opens with only the essentials. Open More controls for speed, A-B loop, offset and sound toggles, or press Loop this part in the Song map below the kit to practise one section at a time. Calibration is optional: try it later if the score feels slightly early or late.",
    href: "/start",
    linkLabel: "Read the 3-step guide",
  },
  {
    step: "Step 3",
    title: "Bring your own song",
    body:
      "In the Windows app, paste a YouTube link in Studio and press Paste & chart. VeloKit fetches the audio, places a first set of hits, saves the chart and caches the audio for Play. Pasting the same link again never downloads it twice.",
    href: "/studio",
    linkLabel: "Open chart studio",
  },
];

const MONOREPO_TREE = `apps/web/                Next.js 16 client, routes, worklets
apps/desktop/            Electron shell, yt-dlp import, NSIS + portable exe
packages/chart-schema/   Zod contract, timing math, CC0 grooves
crates/velokit-core/     Rust domain core: validation, timing, storage, MIDI, auto-chart
crates/velokit-dsp/      Thin WASM boundary: JSON-envelope exports, storage adapter
tools/parity/            esbuild oracle harness + generated parity fixtures
docs/                    architecture, chart-format-v1, troubleshooting
.github/workflows/       Web + Rust + WASM checks`;

const BUILD_COMMANDS = `pnpm install
pnpm dev                # http://localhost:3000
pnpm build              # worklets + Next.js build
pnpm --filter @velokit/desktop dist   # Windows setup + portable exe
pnpm -r test            # schema, web, desktop tests
pnpm wasm:build         # optional Rust core + DSP -> WASM
cargo test --workspace`;

const REPO_FACTS = [
  ["121", "TypeScript tests"],
  ["57", "Rust tests"],
  ["7", "Desktop shell unit tests"],
  ["20", "Playwright browser checks"],
] as const;

function HeroHighway() {
  return (
    <svg
      viewBox="0 0 560 336"
      role="img"
      aria-label="Flat diagram of VeloKit's ten-lane falling-note highway, with pad-colored note blocks descending toward a hit line"
    >
      <rect width="560" height="336" fill="#fbf8f1" />

      {HERO_PADS.map((pad, lane) => (
        <g key={pad.name}>
          <rect
            x={lane * 56}
            y="0"
            width="56"
            height="336"
            fill={lane % 2 === 0 ? "#f7f2e8" : "#f1ebdd"}
          />
          <line
            x1={lane * 56 + 0.5}
            y1="0"
            x2={lane * 56 + 0.5}
            y2="336"
            stroke="rgba(18,16,12,0.16)"
            strokeWidth="1"
          />
        </g>
      ))}

      {[56, 140, 224].map((y) => (
        <line
          key={`bar-${y}`}
          x1="0"
          y1={y}
          x2="560"
          y2={y}
          stroke="rgba(18,16,12,0.3)"
          strokeWidth="1"
        />
      ))}
      {[98, 182].map((y) => (
        <line
          key={`beat-${y}`}
          x1="0"
          y1={y}
          x2="560"
          y2={y}
          stroke="rgba(18,16,12,0.1)"
          strokeWidth="1"
        />
      ))}

      {HIGHWAY_NOTES.map(([lane, y], index) => (
        <rect
          key={index}
          x={lane * 56 + 6}
          y={y}
          width="44"
          height="24"
          rx="3"
          fill={HERO_PADS[lane]?.color ?? "#12100c"}
          stroke="#12100c"
          strokeWidth="1.5"
        />
      ))}

      <rect x="0" y="262" width="560" height="42" fill="#f6d79b" />
      <line x1="0" y1="262" x2="560" y2="262" stroke="rgba(18,16,12,0.32)" strokeWidth="1" />
      <line x1="0" y1="286" x2="560" y2="286" stroke="#12100c" strokeWidth="2" />
      {HERO_PADS.map((pad, lane) => (
        <rect
          key={`target-${pad.name}`}
          x={lane * 56 + 11}
          y="291"
          width="34"
          height="8"
          rx="1"
          fill="#fbf8f1"
          stroke={pad.color}
          strokeWidth="1.5"
        />
      ))}

      <rect x="252" y="230" width="136" height="22" fill="#12100c" />
      <text
        x="320"
        y="245"
        textAnchor="middle"
        fontFamily="ui-monospace, monospace"
        fontSize="9.5"
        fontWeight="800"
        letterSpacing="0.08em"
        fill="#f2b23e"
      >
        PERFECT −4 ms
      </text>

      <rect x="0" y="304" width="560" height="32" fill="#12100c" />
      <text
        x="12"
        y="324"
        fontFamily="ui-monospace, monospace"
        fontSize="9.5"
        fontWeight="700"
        letterSpacing="0.1em"
        fill="#f1ecdf"
      >
        FALLING-NOTE HIGHWAY · 10 LANES
      </text>
      <text
        x="548"
        y="324"
        textAnchor="end"
        fontFamily="ui-monospace, monospace"
        fontSize="9.5"
        fontWeight="700"
        letterSpacing="0.1em"
        fill="#f2b23e"
      >
        BAR 5 · 92 BPM · 4/4
      </text>
    </svg>
  );
}

export default function LandingPage() {
  return (
    <div className="landing">
      <div className="lp-wrap">
        <div className="lp-rail">
          <span>VeloKit — open-source drum practice studio</span>
          <span>Next.js 16 · Rust core · WASM · Web Audio · Web MIDI</span>
        </div>

        <section className="hero" aria-labelledby="hero-title">
          <div className="hero-copy">
            <span className="lp-stamp">Open source · MIT license · v{APP_VERSION}</span>
            <h1 id="hero-title" className="hero-title">
              Learn drums on a <em>falling-note highway</em> built for real practice.
            </h1>
            <p className="hero-lede">
              VeloKit turns any song into a drum game you can practise at your own speed. Strum each
              block as it reaches the line and real recorded drums play — no drum kit, no music
              reading, no account. Start with four free grooves in Easy mode, or paste a YouTube link
              in the Windows app and VeloKit builds a first chart for you, caches the audio and opens
              it in Play.
            </p>
            <div className="hero-actions">
              <a
                href={SETUP_EXE_URL}
                className="btn btn-primary btn-lg"
                target="_blank"
                rel="noopener"
              >
                Download for Windows
              </a>
              <Link href="/play?easy=1&groove=pocket-backbeat" className="btn btn-chip btn-lg">
                Start easy in your browser
              </Link>
              <Link href="/start" className="btn btn-ghost btn-lg">
                Start here — 3 steps
              </Link>
              <Link href="/studio" className="btn btn-ghost btn-lg">
                Open chart studio
              </Link>
            </div>
            <div className="hero-stats">
              <div className="hero-stat">
                <strong>10 pads</strong>
                <span>kick to ride</span>
              </div>
              <div className="hero-stat">
                <strong>±35 ms</strong>
                <span>perfect window</span>
              </div>
              <div className="hero-stat">
                <strong>4 grooves</strong>
                <span>CC0 starter pack</span>
              </div>
              <div className="hero-stat">
                <strong>0 uploads</strong>
                <span>local-first storage</span>
              </div>
            </div>
          </div>

          <div className="hero-visual">
            <div className="figure-head">
              <span>Fig. 01 — Practice highway</span>
              <span>Pocket Backbeat · 92 BPM</span>
            </div>
            <HeroHighway />
            <ul className="pad-ledger" aria-label="Default keyboard mapping for the ten pads">
              {HERO_PADS.map((pad) => (
                <li key={pad.name} title={pad.name}>
                  <i className="pad-dot" style={{ background: pad.color }} aria-hidden="true" />
                  <span className="pad-name">{pad.short}</span>
                  <kbd>{pad.key}</kbd>
                </li>
              ))}
            </ul>
          </div>
        </section>
      </div>

      <section className="landing-section" id="download" aria-labelledby="download-title">
        <div className="lp-wrap">
          <div className="section-head">
            <span className="eyebrow">Windows desktop app · v{APP_VERSION}</span>
            <h2 id="download-title">Install it, paste a YouTube link, get a chart</h2>
            <p>
              The Windows app wraps the same Studio in a desktop window, serves it from 127.0.0.1
              without browser flags and bundles yt-dlp so a pasted YouTube link becomes a decoded
              audio track, a cached Play asset and a first-pass drum chart.
            </p>
          </div>
          <div className="dl-grid">
            <div className="dl-panel">
              <div className="repo-panel-head">
                <span>Download</span>
                <span>Windows 10/11 · x64</span>
              </div>
              <div className="dl-body">
                <a
                  href={SETUP_EXE_URL}
                  className="btn btn-primary btn-lg dl-primary"
                  target="_blank"
                  rel="noopener"
                >
                  Download VeloKit-Setup.exe
                </a>
                <a
                  href={PORTABLE_EXE_URL}
                  className="btn btn-chip btn-lg"
                  target="_blank"
                  rel="noopener"
                >
                  Portable VeloKit-Portable.exe
                </a>
                <ul className="dl-facts">
                  <li>
                    <strong>Installer</strong> per-user, choose your folder, adds Start Menu and
                    desktop shortcuts
                  </li>
                  <li>
                    <strong>Portable</strong> one exe, no install step, same app and local server
                  </li>
                  <li>
                    <strong>Unsigned build</strong> SmartScreen may say “Windows protected your PC”:
                    More info, then Run anyway
                  </li>
                  <li>
                    <strong>Network</strong> internet is needed only for YouTube imports; practice,
                    DSP and storage stay on this machine
                  </li>
                </ul>
                <p className="dl-note">
                  Auto-chart runs the Dettato drum-kit model locally over the whole song and keeps
                  raw 50 fps timing by default, so hits line up with the recording instead of a
                  fixed grid. Pads are folded from 61 General MIDI drum keys into kick, snare,
                  closed / open hi-hat, three toms, crash left / right and ride; ghost notes, very
                  dense hi-hats and cymbal bleed can still need a pass on the timeline. Timing
                  during play uses pre-decoded audio and calibrated offsets, so no download or
                  network delay touches a hit.
                </p>
              </div>
            </div>
            <div className="dl-panel">
              <div className="repo-panel-head">
                <span>Install guide</span>
                <span>About two minutes</span>
              </div>
              <ol className="dl-steps">
                {DOWNLOAD_STEPS.map((item) => (
                  <li key={item.step}>
                    <span className="step-num">{item.step}</span>
                    <div>
                      <strong>{item.title}</strong>
                      <p>{item.body}</p>
                    </div>
                  </li>
                ))}
              </ol>
            </div>
          </div>
        </div>
      </section>

      <section className="landing-section" aria-labelledby="quick-start-title">
        <div className="lp-wrap">
          <div className="section-head">
            <span className="eyebrow">Quick start</span>
            <h2 id="quick-start-title">Three steps from first tap to full track</h2>
            <p>
              No account and no sample library to download. Every tool below works in the same
              browser tab, and the Windows app adds YouTube import plus a local audio cache. Settings,
              custom charts and practice history stay on your machine.
            </p>
          </div>
          <div className="step-grid">
            {QUICK_START.map((item) => (
              <article key={item.step} className="step-card">
                <span className="step-num">{item.step}</span>
                <h3>{item.title}</h3>
                <p>{item.body}</p>
                <Link href={item.href} className="text-link">
                  {item.linkLabel} →
                </Link>
              </article>
            ))}
          </div>
        </div>
      </section>

      <section className="landing-section" aria-labelledby="grooves-title">
        <div className="lp-wrap">
          <div className="section-head">
            <span className="eyebrow">Starter grooves</span>
            <h2 id="grooves-title">Four grooves, every pad in the kit</h2>
            <p>
              Written for VeloKit under CC0-1.0 and played by the recorded acoustic drum kit bundled
              in the app (Re: TUNES, CC BY 4.0): real kick, snare, hi-hat, toms, crash and ride hits
              with soft/hard velocity layers and round-robin alternates. Every groove opens in the
              Strum view timeline with a live Coach bar, per-part Song map and timestamps.
            </p>
          </div>
          <div className="groove-grid">
            {STARTER_GROOVES.map((groove) => {
              const bars = countBars(groove.tempo, groove.audio.durationSec);
              const blurb = STARTER_GROOVE_BLURBS[groove.id] ?? "";
              const usedPads = new Set(groove.notes.map((note) => note.pad)).size;
              return (
                <article key={groove.id} className="groove-card">
                  <div className="groove-top">
                    <span className={`difficulty-pill diff-${groove.difficulty}`}>
                      {groove.difficulty}
                    </span>
                    <span className="groove-tempo">{groove.tempo.bpm} BPM · 4/4</span>
                  </div>
                  <h3>{groove.title}</h3>
                  <p className="groove-blurb">{blurb}</p>
                  <div className="groove-meta">
                    <span>{groove.notes.length} notes</span>
                    <span>{bars} bars</span>
                    <span>{usedPads} pads</span>
                  </div>
                  <div className="groove-actions">
                    <Link href={`/play?groove=${groove.id}`} className="btn btn-primary">
                      Practice
                    </Link>
                    <Link href={`/studio?groove=${groove.id}`} className="btn btn-chip">
                      Edit copy
                    </Link>
                  </div>
                </article>
              );
            })}
          </div>
        </div>
      </section>

      <section className="landing-section" aria-labelledby="architecture-title">
        <div className="lp-wrap">
          <div className="section-head">
            <span className="eyebrow">Under the hood</span>
            <h2 id="architecture-title">Built like an instrument, not a toy</h2>
            <p>
              VeloKit is a pnpm + Turborepo monorepo: a shared Zod chart contract, a clippy-clean
              Rust core crate, a thin WebAssembly boundary and a Next.js client whose hot paths never touch React.
            </p>
          </div>
          <div className="arch-grid">
            {ARCHITECTURE_HIGHLIGHTS.map((item) => (
              <article key={item.number} className="arch-card">
                <span className="arch-num">{item.number}</span>
                <h3>{item.title}</h3>
                <p>{item.body}</p>
              </article>
            ))}
          </div>
        </div>
      </section>

      <section className="landing-section" id="repository" aria-labelledby="repository-title">
        <div className="lp-wrap">
          <div className="section-head">
            <span className="eyebrow">Repository</span>
            <h2 id="repository-title">One repo, three workspaces, no backend to run</h2>
            <p>
              Everything ships as source you can read: MIT-licensed TypeScript and Rust, a
              versioned chart format, a CI matrix that builds the WASM DSP and drives Playwright,
              and docs that explain the timing model end to end.
            </p>
          </div>
          <div className="repo-grid">
            <div className="repo-panel">
              <div className="repo-panel-head">
                <span>Monorepo layout</span>
                <span>pnpm + Turborepo</span>
              </div>
              <pre className="repo-code">{MONOREPO_TREE}</pre>
            </div>
            <div className="repo-panel">
              <div className="repo-panel-head">
                <span>Build and verify</span>
                <span>Node 22+ · Rust 1.75+</span>
              </div>
              <pre className="repo-code">{BUILD_COMMANDS}</pre>
              <ul className="repo-facts" aria-label="Verified checks">
                {REPO_FACTS.map(([value, label]) => (
                  <li key={label}>
                    <strong>{value}</strong> {label}
                  </li>
                ))}
              </ul>
            </div>
          </div>
          <div className="repo-links">
            <a href={SETUP_EXE_URL} className="btn btn-primary btn-lg" target="_blank" rel="noopener">
              Download VeloKit-Setup.exe
            </a>
            <a href={REPO_URL} className="btn btn-chip btn-lg" target="_blank" rel="noopener">
              GitHub repository ↗
            </a>
            <a href={RELEASES_URL} className="btn btn-chip btn-lg" target="_blank" rel="noopener">
              Release notes ↗
            </a>
            <a href={DOCS_URL} className="btn btn-ghost btn-lg" target="_blank" rel="noopener">
              Read the docs ↗
            </a>
          </div>
        </div>
      </section>

      <section className="landing-section landing-section-last" aria-labelledby="cta-title">
        <div className="lp-wrap">
          <div className="landing-cta">
            <div>
              <span className="eyebrow">Ready when you are</span>
              <h2 id="cta-title">Sticks down, metronome on.</h2>
              <p>
                Open Easy mode and press Enter to start. Space plays the kick, F plays the snare and D
                plays the closed hi-hat — the keys are also printed on every lane. The starter grooves
                sound complete with no audio files at all.
              </p>
            </div>
            <div className="landing-cta-actions">
              <Link
                href="/play?easy=1&groove=pocket-backbeat"
                className="btn btn-primary btn-lg"
              >
                Start easy — Pocket Backbeat
              </Link>
              <Link href="/start" className="btn btn-chip btn-lg">
                Open the 3-step guide
              </Link>
            </div>
          </div>
        </div>
      </section>
    </div>
  );
}
