import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  formatChartIssues,
  parseChart,
  safeParseChart,
  validateChart,
} from "@velokit/chart-schema";
import { describe, expect, it } from "vitest";
import { MidiImportError, parseMidiFile } from "@/engine/midiFile";
import {
  importMidiWithWasm,
  parseChartWithWasm,
  validateChartWithWasm,
  type VelokitWasmModule,
} from "@/wasm/velokitCore";

const here = path.dirname(fileURLToPath(import.meta.url));
const publicDir = path.resolve(here, "../../public/wasm");
const fixtureDir = path.resolve(here, "../../../../tools/parity/fixtures");
const modulePath = path.join(publicDir, "velokit_dsp.js");
const wasmPath = path.join(publicDir, "velokit_dsp_bg.wasm");
const hasWasm = existsSync(modulePath) && existsSync(wasmPath);

let cached: Promise<VelokitWasmModule> | null = null;
function loadWasm(): Promise<VelokitWasmModule> {
  cached ??= (async () => {
    const loaded = (await import(
      /* @vite-ignore */ pathToFileURL(modulePath).href
    )) as VelokitWasmModule & {
      initSync: (input: { module: Buffer }) => unknown;
    };
    loaded.initSync({ module: readFileSync(wasmPath) });
    return loaded;
  })();
  return cached;
}

/** JSON round-trip so -0/undefined and property order match the fixture files. */
function plain<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function hexToBytes(hex: string): Uint8Array {
  const bytes = new Uint8Array(hex.length / 2);
  for (let index = 0; index < bytes.length; index += 1) {
    bytes[index] = Number.parseInt(hex.slice(index * 2, index * 2 + 2), 16);
  }
  return bytes;
}

const maybe = hasWasm ? describe : describe.skip;

maybe("velokit-core WASM validation and MIDI exports", () => {
  it("matches validateChart across every generated validation fixture case", async () => {
    const wasm = await loadWasm();
    const fixture = JSON.parse(readFileSync(path.join(fixtureDir, "validation.json"), "utf8"));
    for (const testCase of fixture.cases) {
      const expected = validateChart(testCase.input);
      const actual = validateChartWithWasm(wasm, testCase.input);
      expect(plain(actual), testCase.name).toEqual(plain(expected));
      expect(plain(actual), `${testCase.name} (oracle)`).toEqual(plain(testCase.expected));
    }
  });

  it("matches parseChart and its Zod-ordered issue formatting", async () => {
    const wasm = await loadWasm();
    const fixture = JSON.parse(readFileSync(path.join(fixtureDir, "validation.json"), "utf8"));
    for (const testCase of fixture.cases) {
      const parsed = parseChartWithWasm(wasm, testCase.input);
      const tsParsed = safeParseChart(testCase.input);
      if (tsParsed.success) {
        expect(parsed.ok, testCase.name).toBe(true);
        if (parsed.ok)
          expect(plain(parsed.chart), testCase.name).toEqual(plain(parseChart(testCase.input)));
      } else {
        expect(parsed.ok, testCase.name).toBe(false);
        if (!parsed.ok) {
          expect(plain(parsed.errors), testCase.name).toEqual(
            plain(formatChartIssues(tsParsed.error)),
          );
        }
      }
    }
  });

  it("matches parseMidiFile across every generated MIDI import case", async () => {
    const wasm = await loadWasm();
    const fixture = JSON.parse(readFileSync(path.join(fixtureDir, "midi_import.json"), "utf8"));
    for (const testCase of fixture.cases) {
      const bytes = hexToBytes(testCase.hex);
      let tsResult: unknown;
      let tsError: MidiImportError | null = null;
      try {
        tsResult = parseMidiFile(bytes, testCase.title);
      } catch (error) {
        expect(error, `${testCase.name} error class`).toBeInstanceOf(MidiImportError);
        tsError = error as MidiImportError;
      }
      let wasmResult: unknown;
      let wasmError: MidiImportError | null = null;
      try {
        wasmResult = importMidiWithWasm(wasm, bytes, testCase.title);
      } catch (error) {
        expect(error, `${testCase.name} error class`).toBeInstanceOf(MidiImportError);
        wasmError = error as MidiImportError;
      }
      if (tsError) {
        expect(wasmError, `${testCase.name} expected error`).not.toBeNull();
        expect(wasmError!.code, testCase.name).toBe(tsError.code);
        expect(wasmError!.message, testCase.name).toBe(tsError.message);
        expect(wasmError!.name, testCase.name).toBe("MidiImportError");
      } else {
        expect(wasmError, `${testCase.name} unexpected error: ${wasmError?.message}`).toBeNull();
        expect(plain(wasmResult), testCase.name).toEqual(plain(tsResult));
      }
    }
  });
});
