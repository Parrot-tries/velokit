"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import {
  DEFAULT_KEYBINDS,
  PAD_DEFINITIONS,
  STARTER_GROOVES,
  STARTER_GROOVE_BLURBS,
  formatKeyCode,
} from "@velokit/chart-schema";
import type { VeloKitDesktopBridge } from "@/types/velokit-desktop";

const SETUP_EXE_URL =
  "https://github.com/Parrot-tries/velokit/releases/latest/download/VeloKit-Setup.exe";
const EASY_HREF = "/play?easy=1&groove=pocket-backbeat";
const EASY_SPEED = 0.65;

const DIFFICULTY_LABEL: Record<string, string> = {
  beginner: "Start here",
  intermediate: "Next step",
  advanced: "Stretch",
};

const THREE_STEPS = [
  {
    number: "1",
    title: "Press Play or Enter",
    body: "Four clicks count you in, then the song starts. You can pause or restart any time with the same button.",
  },
  {
    number: "2",
    title: "Press Space on each block",
    body: "When a block reaches the amber line, press Space or tap the lane. The block names the drums inside it (Kick, Snare, Closed Hi-Hat…) and plays them together. A big Coach bar above the lane always tells you the next move.",
  },
  {
    number: "3",
    title: "Leave Easy mode on at first",
    body: "Easy mode slows the song to 0.65× and turns the metronome on so you can hear the beat. There is no score to lose — speed up whenever it feels right.",
  },
] as const;

const GLOSSARY = [
  {
    term: "Amber line",
    meaning: "The hit line near the bottom of the highway. Press a lane's key as its block touches it.",
  },
  {
    term: "Guide hits",
    meaning: "Quiet drum sounds VeloKit plays on every chart note so you can hear the pattern. They start off for recorded songs and can be switched on under Sound; turn them off to hear only your own hits.",
  },
  {
    term: "Easy mode",
    meaning: "A one-click setup: 0.65× speed and metronome on, plus guide hits for the built-in starter grooves. Use the Easy mode button at the top of the practice page.",
  },
  {
    term: "Count-in",
    meaning: "Four metronome clicks before the groove starts on a fresh Play, so you know the tempo before the first block arrives. Turn it off with the Count-in button under Sound.",
  },
  {
    term: "Combo",
    meaning: "How many notes you have hit in a row without missing one.",
  },
  {
    term: "Stray press",
    meaning: "A key press made when no block was close. It is harmless; just keep following the blocks.",
  },
  {
    term: "Calibration",
    meaning: "An optional 30-second tap test that measures your speaker and keyboard delay. Play first, calibrate later if scores feel off.",
  },
  {
    term: "Kit sounds",
    meaning: "VeloKit plays a recorded acoustic drum kit (Re: TUNES, CC BY 4.0): real kick, snare, hi-hat, toms, crash and ride hits with soft and hard velocity layers and round-robin alternates. The kit ships inside the app, so nothing needs downloading; a synth kit stands in only while the samples load.",
  },
  {
    term: "Strum view and Song map",
    meaning: "Strum view is the default single-lane highway: one block per chord, with timestamps on the left ruler. Under the kit, the Song map breaks the song into timestamped parts and shows every drum on a 16th-note grid so you can see exactly what plays when and loop one part at a time.",
  },
  {
    term: "Auto-chart",
    meaning: "VeloKit's estimate of the drum hits in a song. It is approximate, so expect a few wrong pad labels or missed ghost notes. It only keeps sharp, noise-like drum attacks, so a song without drums usually gives few or no hits.",
  },
] as const;

export default function StartPage() {
  const [desktopBridge, setDesktopBridge] = useState<VeloKitDesktopBridge | null>(null);

  useEffect(() => {
    setDesktopBridge(window.velokitDesktop ?? null);
  }, []);

  const isDesktop = desktopBridge !== null;

  return (
    <div className="page-shell start-page">
      <section className="start-hero" aria-labelledby="start-title">
        <span className="eyebrow">Start here</span>
        <h1 id="start-title">Play drums in three easy steps</h1>
        <p>
          No drum kit, no music reading and no setup needed. Pick a groove, press Space (or tap the
          lane) on each block as it reaches the amber line, and real recorded drums play. Everything
          below works with a normal keyboard.
        </p>
        <div className="start-actions">
          <Link href={EASY_HREF} className="btn btn-primary btn-lg" data-testid="start-easy">
            Start easy — Pocket Backbeat
          </Link>
          <Link href="/play" className="btn btn-chip btn-lg">
            Open practice studio
          </Link>
        </div>
        <p className="start-meta">
          92 BPM <span aria-hidden="true">·</span> beginner groove <span aria-hidden="true">·</span>{" "}
          about 35 seconds in Easy mode <span aria-hidden="true">·</span> press Enter to begin
        </p>
      </section>

      <section aria-labelledby="start-steps-title">
        <div className="start-section-head">
          <h2 id="start-steps-title">How to play</h2>
          <p>Read this once and you know the whole game.</p>
        </div>
        <ol className="start-steps">
          {THREE_STEPS.map((step) => (
            <li key={step.number} className="start-step">
              <span className="start-step-num" aria-hidden="true">
                {step.number}
              </span>
              <h3>{step.title}</h3>
              <p>{step.body}</p>
            </li>
          ))}
        </ol>
      </section>

      <section aria-labelledby="start-grooves-title">
        <div className="start-section-head">
          <h2 id="start-grooves-title">Pick a groove</h2>
          <p>
            Four free practice songs are built in. Each one opens in Easy mode, ready to play on
            your keyboard. Start with Pocket Backbeat.
          </p>
        </div>
        <div className="start-grooves">
          {STARTER_GROOVES.map((groove) => {
            const easySeconds = Math.round(groove.audio.durationSec / EASY_SPEED);
            const minutes = Math.floor(easySeconds / 60);
            const seconds = String(easySeconds % 60).padStart(2, "0");
            const blurb = STARTER_GROOVE_BLURBS[groove.id] ?? "";
            return (
              <article
                className={`start-groove-card${groove.id === "pocket-backbeat" ? " is-primary" : ""}`}
                key={groove.id}
              >
                <div className="start-groove-tags">
                  <span className={`start-groove-level level-${groove.difficulty}`}>
                    {DIFFICULTY_LABEL[groove.difficulty] ?? groove.difficulty}
                  </span>
                  <span>{groove.tempo.bpm} BPM</span>
                  <span>
                    {minutes}:{seconds} in Easy mode
                  </span>
                </div>
                <h3>{groove.title}</h3>
                <p>{blurb}</p>
                <div className="start-groove-actions">
                  <Link
                    href={`/play?easy=1&groove=${groove.id}`}
                    className={`btn ${groove.id === "pocket-backbeat" ? "btn-primary" : "btn-chip"}`}
                    data-testid={`start-groove-${groove.id}`}
                  >
                    Play easy
                  </Link>
                  <Link href={`/play?groove=${groove.id}`} className="btn btn-chip btn-ghost">
                    Normal speed
                  </Link>
                </div>
              </article>
            );
          })}
        </div>
      </section>

      <section className="start-choice-grid" aria-label="Choose what to do next">
        <article className="start-card">
          <span className="eyebrow">{isDesktop ? "Windows app" : "Windows app · optional"}</span>
          <h2>Turn a YouTube link into a chart</h2>
          {isDesktop ? (
            <>
              <p>
                Copy any public YouTube video address, paste it in Studio and press{" "}
                <strong>Paste &amp; chart</strong>. VeloKit fetches the audio on this PC, builds a first
                chart, saves it and caches the audio for Play. Pasting the same link again opens the
                saved chart with no download.
              </p>
              <div className="start-card-actions">
                <Link href="/studio" className="btn btn-primary btn-lg">
                  Import a YouTube link
                </Link>
                <span className="start-card-hint">Videos up to 15 minutes · public only</span>
              </div>
            </>
          ) : (
            <>
              <p>
                YouTube import and the local audio cache live in the free Windows app. In this browser
                tab you can still choose a local audio file in Studio and let auto-chart place hits.
              </p>
              <div className="start-card-actions">
                <a
                  href={SETUP_EXE_URL}
                  className="btn btn-primary btn-lg"
                  target="_blank"
                  rel="noopener"
                >
                  Download for Windows
                </a>
                <Link href="/studio" className="btn btn-chip btn-lg">
                  Use a local audio file
                </Link>
              </div>
            </>
          )}
        </article>

        <article className="start-card">
          <span className="eyebrow">Your keyboard</span>
          <h2>Which key plays which drum?</h2>
          <p>
            Lane labels on the highway always show the key. If you have an electronic drum kit, plug it
            in over USB and VeloKit picks up MIDI automatically.
          </p>
          <ul className="start-pad-grid" aria-label="Default keyboard keys for each drum pad">
            {PAD_DEFINITIONS.map((pad) => (
              <li key={pad.id} className="start-pad">
                <i style={{ background: pad.color }} aria-hidden="true" />
                <span>{pad.label}</span>
                <kbd>{DEFAULT_KEYBINDS[pad.id].map(formatKeyCode).join(" / ")}</kbd>
              </li>
            ))}
          </ul>
        </article>
      </section>

      <section className="start-glossary-section" aria-labelledby="start-glossary-title">
        <div className="start-section-head">
          <h2 id="start-glossary-title">What the words on screen mean</h2>
          <p>Plain-English answers for every label in Play and Studio.</p>
        </div>
        <dl className="start-glossary">
          {GLOSSARY.map((item) => (
            <div key={item.term}>
              <dt>{item.term}</dt>
              <dd>{item.meaning}</dd>
            </div>
          ))}
        </dl>
      </section>

      <section className="start-cta" aria-labelledby="start-cta-title">
        <div>
          <h2 id="start-cta-title">Ready? One click and you are playing.</h2>
          <p>
            Easy mode is pre-set for you: 0.65× speed and metronome on, with four count-in clicks
            before the groove starts.
          </p>
        </div>
        <Link href={EASY_HREF} className="btn btn-primary btn-lg">
          Start easy — Pocket Backbeat
        </Link>
      </section>
    </div>
  );
}
