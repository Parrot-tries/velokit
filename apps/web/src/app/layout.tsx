import type { Metadata, Viewport } from "next";
import Link from "next/link";
import type { ReactNode } from "react";
import "./globals.css";

export const metadata: Metadata = {
  title: {
    default: "VeloKit — Drum practice studio & rhythm game",
    template: "%s · VeloKit",
  },
  description:
    "VeloKit is an open-source drum-learning rhythm game and practice studio: single-lane strum view with timestamps, timestamped per-part Song map, recorded acoustic drum kit, SVG kit, Web MIDI, Web Audio worklet clock, calibration wizard, chart editor and local auto-chart.",
  applicationName: "VeloKit",
  keywords: [
    "drum practice",
    "rhythm game",
    "Web MIDI",
    "Web Audio",
    "AudioWorklet",
    "drum notation",
    "chart editor",
  ],
};

export const viewport: Viewport = {
  themeColor: "#06090f",
  colorScheme: "dark",
  width: "device-width",
  initialScale: 1,
};

const NAV_ITEMS = [
  { href: "/", label: "Home" },
  { href: "/start", label: "Start here" },
  { href: "/play", label: "Play" },
  { href: "/studio", label: "Studio" },
  { href: "/calibrate", label: "Calibrate" },
];

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body>
        <a className="skip-link" href="#main">
          Skip to main content
        </a>
        <header className="site-header">
          <div className="site-header-inner">
            <Link href="/" className="brand" aria-label="VeloKit home">
              <span className="brand-mark" aria-hidden="true">
                <svg viewBox="0 0 32 32" width="26" height="26">
                  <circle cx="16" cy="16" r="14" fill="#121a29" stroke="#f6a13a" strokeWidth="2" />
                  <circle cx="16" cy="16" r="8" fill="none" stroke="#4bd7ff" strokeWidth="2" />
                  <circle cx="16" cy="16" r="2.6" fill="#f6a13a" />
                </svg>
              </span>
              <span className="brand-word">
                Velo<span>Kit</span>
              </span>
            </Link>

            <nav className="site-nav" aria-label="Primary">
              {NAV_ITEMS.map((item) => (
                <Link key={item.href} href={item.href} className="nav-link">
                  {item.label}
                </Link>
              ))}
            </nav>

            <Link href="/play" className="btn btn-primary site-cta">
              Open practice studio
            </Link>
          </div>
        </header>

        <main id="main" className="site-main">
          {children}
        </main>

        <footer className="site-footer">
          <div className="site-footer-inner">
            <p>
              <strong>VeloKit</strong> — open-source drum-learning rhythm game and practice
              studio. Starter grooves are CC0-1.0; the code is MIT licensed.
            </p>
            <p className="site-footer-meta">
              The web app runs locally in your browser: no accounts, no uploads. Bring local audio
              files, Standard MIDI files or <code>.velokit.json</code> charts, or use the Windows
              desktop app to import YouTube audio through yt-dlp and cache it on your machine.
            </p>
          </div>
        </footer>
      </body>
    </html>
  );
}
