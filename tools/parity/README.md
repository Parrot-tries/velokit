# TypeScript oracle harness

The Rust domain crate (`crates/velokit-core`) and the WASM boundary (`crates/velokit-dsp`) are
pinned to the live TypeScript implementation by generated JSON fixtures. The harness bundles the
real TypeScript modules with esbuild (so imports resolve against the source tree, including
`@/` and `@velokit/chart-schema`) and writes the fixtures checked into `tools/parity/fixtures/`.
The Rust integration tests and the Vitest WASM suites read those fixtures; regenerate them whenever
the TypeScript behavior changes intentionally.

`tools/parity/dist/` and `tools/parity/velokit_dsp*` copies are ignored build output.

## Regenerate fixtures

Run from the repository root after `pnpm install` (esbuild is already a workspace dependency):

```bash
# Auto-chart fixtures: bundle the live worker with its internals exported first.
node tools/parity/build-auto-chart-oracle.mjs

node tools/parity/build.mjs gen-fixtures.ts dist/gen-fixtures.mjs
node tools/parity/dist/gen-fixtures.mjs              # validation, normalization, starter, timing, beatmaps.json

node tools/parity/build.mjs gen-domain-fixtures.ts dist/gen-domain-fixtures.mjs
node tools/parity/dist/gen-domain-fixtures.mjs       # detector.json, song_parts.json, coach.json

node tools/parity/build.mjs gen-model-fixtures.ts dist/gen-model-fixtures.mjs
node tools/parity/dist/gen-model-fixtures.mjs        # drum_model.json, auto_chart_post.json

node tools/parity/build.mjs gen-midi-fixtures.ts dist/gen-midi-fixtures.mjs
node tools/parity/dist/gen-midi-fixtures.mjs         # midi_import.json

node tools/parity/build.mjs gen-audio-midi-fixtures.ts dist/gen-audio-midi-fixtures.mjs
node tools/parity/dist/gen-audio-midi-fixtures.mjs   # count_in.json, midi_bridge.json

node tools/parity/build.mjs gen-storage-fixtures.ts dist/gen-storage-fixtures.mjs
node tools/parity/dist/gen-storage-fixtures.mjs      # storage.json (~100 s)

node tools/parity/build.mjs gen-auto-chart-fixtures.ts dist/gen-auto-chart-fixtures.mjs
node tools/parity/dist/gen-auto-chart-fixtures.mjs   # auto_chart_*.json
```

Fixture-to-suite mapping:

| Fixture | Consumers |
| --- | --- |
| `validation.json`, `normalization.json`, `starter.json`, `timing.json`, `beatmaps.json` | `crates/velokit-core/tests/parity.rs`; `validation.json` also `apps/web/src/__tests__/wasmCore.test.ts` |
| `detector.json`, `song_parts.json`, `coach.json` | `crates/velokit-core/tests/domain_parity.rs` |
| `drum_model.json`, `auto_chart_post.json` | `crates/velokit-core/tests/model_parity.rs` |
| `midi_import.json` | `crates/velokit-core/tests/midi_parity.rs`, `apps/web/src/__tests__/wasmCore.test.ts` |
| `count_in.json`, `midi_bridge.json` | `crates/velokit-core/tests/count_in_midi_parity.rs` |
| `storage.json` | `crates/velokit-core/tests/storage_parity.rs`, `tools/parity/check-wasm-storage.ts` |
| `auto_chart_*.json` | `crates/velokit-core/tests/auto_chart_parity.rs`, `tools/parity/check-worker-wasm.ts` |

## Check the WASM boundary against the oracle

After rebuilding the package with `pnpm wasm:build`:

```bash
node tools/parity/build-auto-chart-oracle.mjs --wasm-shim  # copies pkg into tools/parity/dist

node tools/parity/build.mjs check-worker-wasm.ts dist/check-worker-wasm.mjs
node tools/parity/dist/check-worker-wasm.mjs

node tools/parity/build.mjs check-wasm-storage.ts dist/check-wasm-storage.mjs
node tools/parity/dist/check-wasm-storage.mjs
```

The same validation, MIDI and storage adapters are also exercised by
`apps/web/src/__tests__/wasmCore.test.ts` and `wasmStorage.test.ts` against
`apps/web/public/wasm/`.
