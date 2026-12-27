import Link from "next/link";
import {
  STARTER_GROOVES,
  STARTER_GROOVE_BLURBS,
  countBars,
} from "@velokit/chart-schema";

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
    title: "Rust DSP crate, WASM or pure-TS fallback",
    body:
      "crates/velokit-dsp validates charts, parses Standard MIDI files and runs a spectral-flux onset detector behind serde + wasm-bindgen. When the WASM package has not been built, the auto-chart worker runs a pure-TypeScript FFT mirror automatically.",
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
      "Every chart is a validated .velokit.json file. Import .mid files, load local WAV / MP3 / FLAC / OGG audio, edit notes on a zoomable waveform timeline and export. No scrapers, no stream rippers, no accounts.",
  },
];

const QUICK_START = [
  {
    step: "Step 1",
    title: "Calibrate your setup",
    body:
      "Run the guided tap test so VeloKit learns your audio output lag and input latency. Takes about thirty seconds with a space bar or MIDI pad.",
    href: "/calibrate",
    linkLabel: "Open calibration wizard",
  },
  {
    step: "Step 2",
    title: "Pick a starter groove",
    body:
      "Four CC0 grooves span beginner pocket to linear fills. Slow them down, arm an A-B loop over two bars, and turn on the metronome or guide hits.",
    href: "/play",
    linkLabel: "Open practice studio",
  },
  {
    step: "Step 3",
    title: "Make a chart your own",
    body:
      "Upload a local drum recording in Studio, run the experimental auto-chart worker, fix hits on the timeline, then save and practice it in Play.",
    href: "/studio",
    linkLabel: "Open chart studio",
  },
];

function HeroHighway() {
  return (
    <svg viewBox="0 0 560 360" role="img" aria-label="Stylized VeloKit falling-note highway preview">
      <defs>
        <linearGradient id="lp-bg" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor="#06090f" />
          <stop offset="60%" stopColor="#0a0f19" />
          <stop offset="100%" stopColor="#0e1524" />
        </linearGradient>
        <linearGradient id="lp-hit" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor="rgba(246,161,58,0)" />
          <stop offset="100%" stopColor="rgba(246,161,58,0.22)" />
        </linearGradient>
        <linearGradient id="lp-kick" x1="0" y1="0" x2="1" y2="1">
          <stop offset="0%" stopColor="#f6a13a" />
          <stop offset="100%" stopColor="#5a3a16" />
        </linearGradient>
        <linearGradient id="lp-snare" x1="0" y1="0" x2="1" y2="1">
          <stop offset="0%" stopColor="#4bd7ff" />
          <stop offset="100%" stopColor="#16465a" />
        </linearGradient>
        <linearGradient id="lp-hat" x1="0" y1="0" x2="1" y2="1">
          <stop offset="0%" stopColor="#38e6a4" />
          <stop offset="100%" stopColor="#155440" />
        </linearGradient>
        <linearGradient id="lp-tom" x1="0" y1="0" x2="1" y2="1">
          <stop offset="0%" stopColor="#ff8d61" />
          <stop offset="100%" stopColor="#6b3524" />
        </linearGradient>
        <linearGradient id="lp-ride" x1="0" y1="0" x2="1" y2="1">
          <stop offset="0%" stopColor="#6fb7ff" />
          <stop offset="100%" stopColor="#223d66" />
        </linearGradient>
      </defs>

      <rect width="560" height="360" rx="14" fill="url(#lp-bg)" />

      {/* Lanes */}
      {Array.from({ length: 10 }, (_, lane) => (
        <g key={lane}>
          <rect x={lane * 56} y="0" width="56" height="288" fill={lane % 2 === 0 ? "rgba(255,255,255,0.018)" : "rgba(255,255,255,0.006)"} />
          <line x1={lane * 56 + 0.5} y1="0" x2={lane * 56 + 0.5} y2="360" stroke="rgba(255,255,255,0.07)" strokeWidth="1" />
        </g>
      ))}

      {/* Beat grid */}
      <line x1="0" y1="58" x2="560" y2="58" stroke="rgba(246,161,58,0.3)" strokeWidth="1.5" />
      <line x1="0" y1="142" x2="560" y2="142" stroke="rgba(148,163,184,0.12)" strokeWidth="1" />
      <line x1="0" y1="226" x2="560" y2="226" stroke="rgba(246,161,58,0.3)" strokeWidth="1.5" />
      <text x="550" y="52" textAnchor="end" fontFamily="ui-monospace, monospace" fontSize="10" fontWeight="700" fill="rgba(255,214,155,0.7)">
        BAR 5 · 92 BPM
      </text>

      {/* Notes */}
      <g>
        <rect x="8" y="70" width="44" height="26" rx="7" fill="url(#lp-hat)" stroke="rgba(255,255,255,0.3)" />
        <rect x="120" y="34" width="44" height="26" rx="7" fill="url(#lp-hat)" stroke="rgba(255,255,255,0.3)" />
        <rect x="176" y="180" width="44" height="26" rx="7" fill="url(#lp-hat)" stroke="rgba(255,255,255,0.3)" />
        <rect x="232" y="96" width="44" height="26" rx="7" fill="url(#lp-hat)" stroke="rgba(255,255,255,0.3)" />
        <rect x="288" y="14" width="44" height="26" rx="7" fill="url(#lp-hat)" stroke="rgba(255,255,255,0.3)" opacity="0.6" />
        <rect x="64" y="110" width="44" height="28" rx="7" fill="url(#lp-snare)" stroke="rgba(255,255,255,0.32)" />
        <rect x="8" y="20" width="44" height="28" rx="7" fill="url(#lp-snare)" stroke="rgba(255,255,255,0.32)" />
        <rect x="232" y="48" width="44" height="28" rx="7" fill="url(#lp-snare)" stroke="rgba(255,255,255,0.32)" opacity="0.55" />
        <rect x="344" y="122" width="44" height="30" rx="8" fill="url(#lp-kick)" stroke="rgba(255,255,255,0.42)" />
        <rect x="120" y="196" width="44" height="30" rx="8" fill="url(#lp-kick)" stroke="rgba(255,255,255,0.42)" />
        <rect x="8" y="150" width="44" height="30" rx="8" fill="url(#lp-kick)" stroke="rgba(255,255,255,0.3)" opacity="0.65" />
        <rect x="400" y="70" width="44" height="26" rx="7" fill="url(#lp-tom)" stroke="rgba(255,255,255,0.3)" />
        <rect x="456" y="34" width="44" height="26" rx="7" fill="url(#lp-tom)" stroke="rgba(255,255,255,0.3)" />
        <rect x="512" y="12" width="40" height="26" rx="7" fill="url(#lp-ride)" stroke="rgba(255,255,255,0.3)" />
      </g>

      {/* Hit line */}
      <rect x="0" y="252" width="560" height="46" fill="url(#lp-hit)" />
      <line x1="0" y1="288" x2="560" y2="288" stroke="rgba(255,193,107,0.85)" strokeWidth="2" />
      {Array.from({ length: 10 }, (_, lane) => (
        <rect key={lane} x={lane * 56 + 11} y="284" width="34" height="8" rx="4" fill="#080c14" stroke={["#f6a13a", "#4bd7ff", "#38e6a4", "#8af2c9", "#ff8d61", "#f56d92", "#dc64dd", "#ffd166", "#b59cff", "#6fb7ff"][lane]} strokeOpacity="0.75" strokeWidth="1.25" />
      ))}

      {/* Hit feedback */}
      <g>
        <circle cx="86" cy="288" r="22" fill="none" stroke="#64f5c8" strokeWidth="2.5" opacity="0.8" />
        <text x="86" y="252" textAnchor="middle" fontFamily="ui-monospace, monospace" fontSize="11" fontWeight="800" fill="#64f5c8">
          PERFECT
        </text>
        <text x="86" y="242" textAnchor="middle" fontFamily="ui-monospace, monospace" fontSize="9" fill="rgba(255,255,255,0.8)">
          −4ms
        </text>
      </g>

      {/* Legend */}
      <rect x="0" y="300" width="560" height="60" fill="rgba(6,9,15,0.94)" />
      {[
        ["KICK", "Space", "#f6a13a"],
        ["SNARE", "F", "#4bd7ff"],
        ["CH", "D", "#38e6a4"],
        ["OH", "S", "#8af2c9"],
        ["T1", "E", "#ff8d61"],
        ["T2", "R", "#f56d92"],
        ["FT", "W", "#dc64dd"],
        ["CR-L", "Q", "#ffd166"],
        ["CR-R", "P", "#b59cff"],
        ["RIDE", "O", "#6fb7ff"],
      ].map(([label, key, color], index) => (
        <g key={label} transform={`translate(${index * 56 + 28}, 0)`}>
          <circle cx="0" cy="322" r="3.5" fill={color} />
          <text x="0" y="339" textAnchor="middle" fontFamily="ui-monospace, monospace" fontSize="9" fontWeight="700" fill="#e7edf7">
            {label}
          </text>
          <text x="0" y="352" textAnchor="middle" fontFamily="ui-monospace, monospace" fontSize="8.5" fontWeight="600" fill="rgba(160,176,199,0.86)">
            {key}
          </text>
        </g>
      ))}
    </svg>
  );
}

export default function LandingPage() {
  return (
    <div className="landing">
      <section className="hero" aria-labelledby="hero-title">
        <div>
          <span className="hero-kicker">Open-source drum studio · runs fully in your browser</span>
          <h1 id="hero-title" className="hero-title">
            Learn drums on the <em>falling-note highway</em> built for real practice.
          </h1>
          <p className="hero-lede">
            VeloKit is a rhythm game and a practice studio in one. Play along with a click-accurate
            AudioWorklet clock, a canvas note highway and a playable ten-piece SVG kit through your
            keyboard or Web MIDI drums. Then slow it down, loop two bars, read your timing bias and
            build your own charts from local audio or MIDI files.
          </p>
          <div className="hero-actions">
            <Link href="/play" className="btn btn-primary btn-lg">
              Start practicing
            </Link>
            <Link href="/studio" className="btn btn-chip btn-lg">
              Open chart studio
            </Link>
            <Link href="/calibrate" className="btn btn-ghost btn-lg">
              Calibrate latency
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
          <HeroHighway />
          <div className="hero-now">
            <div className="hero-now-meta">
              <strong>Pocket Backbeat · 92 BPM</strong>
              <span>8 bars · eighth-note hats · backbeat on 2 and 4</span>
            </div>
            <div className="hero-now-keys" aria-hidden="true">
              <kbd>Space</kbd>
              <kbd>F</kbd>
              <kbd>D</kbd>
              <kbd>O</kbd>
            </div>
          </div>
        </div>
      </section>

      <section className="landing-section" aria-labelledby="quick-start-title">
        <div className="section-head">
          <span className="eyebrow">Quick start</span>
          <h2 id="quick-start-title">Three steps from first tap to full track</h2>
          <p>
            No account, no install, no sample library to download. Every tool below works on the
            same browser tab and keeps your settings, custom charts and practice history in local
            storage.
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
      </section>

      <section className="landing-section" aria-labelledby="grooves-title">
        <div className="section-head">
          <span className="eyebrow">Featured starter grooves</span>
          <h2 id="grooves-title">Four grooves, every pad in the kit</h2>
          <p>
            Written for VeloKit under CC0-1.0, synthesized in real time by the built-in drum engine
            so they work offline the moment the page loads. Jump straight in or open one in the
            studio to remix it.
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
      </section>

      <section className="landing-section" aria-labelledby="architecture-title">
        <div className="section-head">
          <span className="eyebrow">Under the hood</span>
          <h2 id="architecture-title">Built like an instrument, not a toy</h2>
          <p>
            VeloKit is a pnpm + Turborepo monorepo with a shared Zod chart contract, a clippy-clean
            Rust DSP crate and a Next.js client whose hot paths never touch React.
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
      </section>

      <section className="landing-cta" aria-labelledby="cta-title">
        <div>
          <span className="eyebrow">Ready when you are</span>
          <h2 id="cta-title">Sticks down, metronome on.</h2>
          <p>
            Open the practice studio and press Enter or Space to play. Your keyboard is already
            mapped to all ten pads, and the starter grooves sound complete with no audio files at
            all.
          </p>
        </div>
        <div className="landing-cta-actions">
          <Link href="/play?groove=pocket-backbeat" className="btn btn-primary btn-lg">
            Practice Pocket Backbeat
          </Link>
          <Link href="/studio" className="btn btn-chip btn-lg">
            Build a chart from audio
          </Link>
        </div>
      </section>
    </div>
  );
}
