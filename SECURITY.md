# Security Policy

VeloKit is a client-side application: it has no backend, no accounts, no analytics and no telemetry
upload. Its attack surface is the browser tab that runs it, the files a user explicitly opens, and
the static server that delivers the app. We still take security reports seriously.

## Supported versions

| Version | Supported |
| --- | --- |
| 1.x (current `main`) | Yes |
| Pre-1.0 prototypes | No |

## Reporting a vulnerability

Please do not file public issues for security problems. Use GitHub's private vulnerability
reporting on the repository (Security → Report a vulnerability) and include:

- a description of the issue and its impact,
- minimal reproduction steps or a proof-of-concept file (`.velokit.json`, `.mid`, audio or HTML),
- affected browser/OS and commit or version,
- any suggested fix or mitigation.

We aim to acknowledge reports within 3 business days and to ship a fix or documented mitigation
within 30 days for confirmed issues. Credit is given in the release notes unless you prefer to stay
anonymous.

## Scope

In scope:

- Cross-site scripting or HTML injection through chart fields, MIDI metadata, file names or URLs
  rendered by the app.
- Validation bypasses in `@velokit/chart-schema`, `crates/velokit-dsp` or `Storage.ts` that could
  corrupt persisted state, crash the tab or smuggle unexpected fields.
- Denial-of-service issues reachable from a crafted `.velokit.json`, `.mid` or audio file (unbounded
  loops, memory blowups, prototype pollution).
- Worker or WASM boundary issues in the auto-chart pipeline (unexpected messages, envelope parsing).
- Dependency vulnerabilities with a realistic exploit path in the shipped bundle.
- Misconfiguration in `next.config.ts` (headers, permissions policy, COOP/COEP) or the CI workflow.

Out of scope:

- Issues that require a compromised browser, extension or operating system.
- Self-XSS or pasting untrusted code into DevTools.
- Limitations of browser APIs explicitly documented in [docs/troubleshooting.md](docs/troubleshooting.md)
  (for example lack of Web MIDI in Firefox).
- Content of audio files a user chooses to open locally.
- Missing hardening headers on third-party static hosts that do not apply the app's `headers()` config
  (report that to the host).

## Security design notes

- **No remote code or data fetching at rest.** The app fetches only its own static assets. Chart
  `audio.url` mode is opt-in per chart you open; the URL is fetched with `fetch` and decoded locally.
  `next.config.ts` does not enable remote image optimization.
- **Static rendering only.** There are no API routes or server actions. `next start` serves static
  pages, assets and headers.
- **Strict validation at boundaries.** Every `localStorage` read is Zod-validated and migrated;
  malformed payloads fall back to defaults instead of executing. Imported charts must pass
  `ChartSchema` (`.strict()` objects, bounded strings/arrays, finite numbers, normalized ids).
  `normalizeChart` re-sorts and re-validates before export.
- **Safe rendering.** React escapes all chart text. No `dangerouslySetInnerHTML` is used anywhere.
  MIDI names and file names are rendered as text, not HTML.
- **Bounded parsing.** MIDI parsing bounds track counts, events, notes and durations. The auto-chart
  worker caps analysis at 180 seconds and validates request fields. Audio decode rejects files above
  200 MB and recordings above 10 minutes before building peak arrays.
- **Response headers.** `next.config.ts` always sends `X-Content-Type-Options: nosniff`,
  `Referrer-Policy: strict-origin-when-cross-origin`, `X-Frame-Options: SAMEORIGIN` and
  `Permissions-Policy: microphone=(), camera=(), geolocation=(), midi=(self)`. Setting
  `VELOKIT_ENABLE_SAB=1` adds `Cross-Origin-Opener-Policy: same-origin`,
  `Cross-Origin-Embedder-Policy: require-corp` and `Cross-Origin-Resource-Policy: same-origin`.
- **No secrets.** The project has no API keys, tokens or server credentials. Never commit `.env`
  files; they are git-ignored.

## Dependency and CI hygiene

- Lockfiles (`pnpm-lock.yaml`, `Cargo.lock`) are committed. CI installs with a frozen lockfile.
- GitHub Actions run with least privilege (`contents: read`); no secrets are exposed to pull
  requests.
- Dependabot or manual dependency bumps should pass the full CI matrix (typecheck, Vitest,
  Playwright, `cargo fmt`, `cargo clippy -D warnings`, `cargo test`, WASM build) before merge.

## Privacy

Practice history, calibration samples, custom charts, settings and MIDI mappings live only in the
browser's `localStorage` under `velokit.state.v1`. Clearing site data removes them. VeloKit never
transmits them anywhere.
