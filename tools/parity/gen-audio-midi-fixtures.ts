// Generates count-in and Web MIDI bridge parity fixtures from the live TypeScript sources.
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildCountInPlan } from "@/audio/countIn";
import { MidiBridge } from "@/engine/MidiBridge";
import type { DrumPadId } from "@velokit/chart-schema";

const here = path.dirname(fileURLToPath(import.meta.url));
const outDir = path.resolve(here, "..", "fixtures");
mkdirSync(outDir, { recursive: true });

const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

// ---------------------------------------------------------------------------
// Count-in plans
// ---------------------------------------------------------------------------
function tagNumber(value: unknown): unknown {
  if (value === undefined) return "undefined";
  if (value === null) return "null";
  if (typeof value !== "number") return value;
  if (Number.isNaN(value)) return "NaN";
  if (value === Infinity) return "Infinity";
  if (value === -Infinity) return "-Infinity";
  return value;
}

const countInCases: any[] = [];
function addCountIn(
  name: string,
  bpm: number,
  origin: number | undefined | null,
  beats: number,
  rate: number,
) {
  const tempo = origin === undefined ? { bpm } : { bpm, originSec: origin };
  countInCases.push({
    name,
    bpm: tagNumber(bpm),
    origin: tagNumber(origin),
    beats: tagNumber(beats),
    rate: tagNumber(rate),
    result: buildCountInPlan(tempo as any, beats, rate),
  });
}

const bpms = [20, 60, 100, 120, 137.5, 400, 10, 500, NaN, Infinity, -Infinity];
const origins: Array<number | undefined | null> = [
  undefined,
  null,
  0,
  0.25,
  0.5,
  1.37,
  10,
  -3,
  NaN,
  Infinity,
];
const beatsList = [-4, -0.5, 0, 0.4, 0.5, 1, 3.5, 4, 4.4, 8, 65, NaN, Infinity];
const rates = [1, 0.65, 0.5, 1.25, 0, -1, NaN, Infinity];
let countInIndex = 0;
for (const bpm of bpms) {
  for (const origin of origins) {
    for (const beats of beatsList) {
      const rate = rates[countInIndex % rates.length]!;
      addCountIn(`case-${countInIndex}`, bpm, origin, beats, rate);
      countInIndex += 1;
    }
  }
}
// Exhaustive rate coverage on stable tempo/origin pairs.
for (const bpm of [20, 120, 240.75, 400]) {
  for (const origin of [undefined, 0, 0.37, 1.99, 5.5]) {
    for (const beats of [0, 1, 4, 4.5]) {
      for (const rate of rates) {
        addCountIn(`rate-${countInIndex}`, bpm, origin, beats, rate);
        countInIndex += 1;
      }
    }
  }
}

writeFileSync(path.join(outDir, "count_in.json"), JSON.stringify({ cases: countInCases }));

// ---------------------------------------------------------------------------
// MidiBridge scenarios
// ---------------------------------------------------------------------------
type FakeInput = {
  id: string;
  name?: string;
  manufacturer?: string;
  state?: string;
  onmidimessage: ((event: { data: Uint8Array; timeStamp: number }) => void) | null;
};

interface BridgeScenario {
  name: string;
  supported: boolean;
  initialInputs: Array<{
    id: string;
    name?: string | null;
    manufacturer?: string | null;
    state?: string | null;
  }>;
  enableMode: "ok" | "denied" | "error" | "none";
  enableError?: string;
  ops: any[];
}

const bridgeScenarios: BridgeScenario[] = [];
const bop = (op: string, ...args: any[]) => ({ op, args });
const bopHidden = (op: string, ...args: any[]) => ({ op, args, hideResult: true });

async function runBridgeScenario(scenario: BridgeScenario) {
  let nowMs = 1000;
  let enableMode: BridgeScenario["enableMode"] = scenario.enableMode;
  const inputs = new Map<string, FakeInput>();
  const addFakeInput = (desc: any) => {
    const input: FakeInput = {
      id: desc.id,
      name: desc.name === null || desc.name === undefined ? undefined : desc.name,
      manufacturer:
        desc.manufacturer === null || desc.manufacturer === undefined
          ? undefined
          : desc.manufacturer,
      state: desc.state === null || desc.state === undefined ? undefined : desc.state,
      onmidimessage: null,
    };
    inputs.set(desc.id, input);
    return input;
  };
  for (const desc of scenario.initialInputs) addFakeInput(desc);
  const access: any = { inputs, onstatechange: null };
  Object.defineProperty(globalThis, "navigator", {
    value: scenario.supported
      ? {
          requestMIDIAccess: async () => {
            if (enableMode === "denied") {
              const error = new Error(scenario.enableError ?? "Permission denied");
              error.name = "SecurityError";
              throw error;
            }
            if (enableMode === "error") throw new Error(scenario.enableError ?? "No MIDI backend");
            return access;
          },
        }
      : {},
    configurable: true,
  });
  Object.defineProperty(globalThis, "performance", {
    value: { now: () => nowMs, timeOrigin: 0 },
    configurable: true,
  });

  const bridge = new MidiBridge();
  const logs: { state: any[]; pad: any[]; learn: any[] } = { state: [], pad: [], learn: [] };
  const unsubs: Array<() => void> = [
    bridge.subscribeState((state) => logs.state.push(clone(state))),
    bridge.subscribePad((event) => logs.pad.push(clone(event))),
    bridge.subscribeLearn((event) => logs.learn.push(clone(event))),
  ];

  const decodeNumber = (value: any): number => {
    if (value === "NaN") return Number.NaN;
    if (value === "Infinity") return Infinity;
    if (value === "-Infinity") return -Infinity;
    return value;
  };

  const steps: any[] = [];
  for (const action of scenario.ops) {
    const method = action.op as string;
    const args = action.args ?? [];
    const before = {
      state: logs.state.length,
      pad: logs.pad.length,
      learn: logs.learn.length,
    };
    let result: unknown;
    try {
      switch (method) {
        case "enable":
          result = await bridge.enable();
          break;
        case "setNow":
          nowMs = args[0];
          break;
        case "addInput": {
          const existing = inputs.get(args[0].id);
          if (existing) {
            Object.assign(existing, {
              name: args[0].name === null ? undefined : args[0].name,
              manufacturer: args[0].manufacturer === null ? undefined : args[0].manufacturer,
              state: args[0].state === null ? undefined : args[0].state,
            });
          } else {
            addFakeInput(args[0]);
          }
          access.onstatechange?.();
          break;
        }
        case "updateInput": {
          const input = inputs.get(args[0].id);
          if (input) {
            const patch = args[0];
            for (const key of ["name", "manufacturer", "state"] as const) {
              if (key in patch) (input as any)[key] = patch[key] === null ? undefined : patch[key];
            }
          }
          access.onstatechange?.();
          break;
        }
        case "removeInput":
          inputs.delete(args[0]);
          access.onstatechange?.();
          break;
        case "selectDevice":
          bridge.selectDevice(args[0]);
          break;
        case "setMapping":
          bridge.setMapping(args[0]);
          break;
        case "setVelocityScale":
          bridge.setVelocityScale(decodeNumber(args[0]));
          break;
        case "setClock":
          if (args[0] === null) bridge.setClockProvider(null);
          else if (args[0] === "none") bridge.setClockProvider(() => null);
          else {
            const clock = args[0];
            bridge.setClockProvider(() => ({
              ctxTimeSec: clock.ctxTimeSec,
              performanceNowMs: clock.performanceNowMs,
            }));
          }
          break;
        case "setClockDynamic": {
          // Provider reads mutable closure values updated by setClockValue ops.
          const stateClock = { value: args[0] as any };
          clockStates.push(stateClock);
          bridge.setClockProvider(() => {
            const current = stateClock.value;
            return current === null ? null : current;
          });
          break;
        }
        case "updateClockValue": {
          const last = clockStates[clockStates.length - 1];
          if (last) last.value = args[0];
          break;
        }
        case "armLearn":
          bridge.armLearn(args[0] as DrumPadId);
          break;
        case "cancelLearn":
          bridge.cancelLearn();
          break;
        case "midiEvent": {
          const spec = args[0];
          if (spec.now !== undefined) nowMs = decodeNumber(spec.now);
          const input = inputs.get(spec.deviceId);
          const timeStamp = decodeNumber(spec.timeStamp);
          if (input?.onmidimessage) {
            input.onmidimessage({ data: new Uint8Array(spec.data), timeStamp });
          }
          break;
        }
        case "unsubscribe": {
          const index = args[0];
          if (unsubs[index]) unsubs[index]!();
          break;
        }
        case "snapshot":
          result = {
            state: bridge.getState(),
            bound: [...((bridge as any).boundInputs as Map<string, unknown>).keys()],
          };
          break;
        case "dispose":
          bridge.dispose();
          break;
        case "state":
          result = bridge.getState();
          break;
        default:
          throw new Error(`Unknown bridge op ${method}`);
      }
      const recorded = !action.hideResult;
      steps.push({
        op: method,
        args,
        ok: true,
        recorded,
        result: recorded
          ? result === undefined
            ? null
            : JSON.parse(JSON.stringify(result))
          : null,
        events: {
          state: logs.state.slice(before.state),
          pad: logs.pad.slice(before.pad),
          learn: logs.learn.slice(before.learn),
        },
      });
    } catch (error) {
      const err = error as Error;
      steps.push({
        op: method,
        args,
        ok: false,
        recorded: true,
        error: { name: err.name, message: err.message },
        events: {
          state: logs.state.slice(before.state),
          pad: logs.pad.slice(before.pad),
          learn: logs.learn.slice(before.learn),
        },
      });
    }
  }
  return {
    name: scenario.name,
    supported: scenario.supported,
    initialInputs: scenario.initialInputs,
    enableMode: scenario.enableMode,
    enableError: scenario.enableError ?? null,
    steps,
  };
}

const clockStates: Array<{ value: any }> = [];

function addBridge(scenario: BridgeScenario) {
  bridgeScenarios.push(scenario);
}

const baseEvent = (deviceId: string, data: number[], timeStamp: any, now?: number) => ({
  deviceId,
  data,
  timeStamp,
  ...(now === undefined ? {} : { now }),
});

addBridge({
  name: "unsupported",
  supported: false,
  initialInputs: [],
  enableMode: "none",
  ops: [bop("enable"), bop("state"), bop("armLearn", "kick"), bop("cancelLearn"), bop("state")],
});
addBridge({
  name: "enable-denied",
  supported: true,
  initialInputs: [],
  enableMode: "denied",
  enableError: "Nope",
  ops: [bop("enable"), bop("state"), bop("enable"), bop("state")],
});
addBridge({
  name: "enable-error",
  supported: true,
  initialInputs: [],
  enableMode: "error",
  enableError: "No MIDI backend",
  ops: [bop("enable"), bop("state"), bop("enable"), bop("state")],
});

addBridge({
  name: "devices-hotplug-select",
  supported: true,
  initialInputs: [
    { id: "in-1", name: "  Zed Drum  ", manufacturer: "  Acme  ", state: "connected" },
    { id: "in-2", name: "  ", manufacturer: "  Beta Corp ", state: "disconnected" },
    { id: "in-3", name: null, manufacturer: "   ", state: null },
  ],
  enableMode: "ok",
  ops: [
    bop("enable"),
    bop("snapshot"),
    bop("enable"),
    bop("snapshot"),
    bop("selectDevice", "in-2"),
    bop("snapshot"),
    bop("selectDevice", "missing"),
    bop("snapshot"),
    bop("midiEvent", baseEvent("in-1", [0x99, 36, 100], 1000)),
    bop("midiEvent", baseEvent("in-2", [0x99, 36, 100], 1000)),
    bop("addInput", { id: "in-4", name: "Alpha Pad", manufacturer: "", state: "connected" }),
    bop("snapshot"),
    bop("removeInput", "in-2"),
    bop("snapshot"),
    bop("updateInput", { id: "in-1", name: "Aardvark", state: "disconnected" }),
    bop("snapshot"),
    bop("selectDevice", null),
    bop("snapshot"),
    bop("selectDevice", "in-4"),
    bop("snapshot"),
    bop("addInput", { id: "in-4", name: "zebra", manufacturer: null, state: null }),
    bop("snapshot"),
    bop("removeInput", "in-4"),
    bop("snapshot"),
  ],
});

addBridge({
  name: "messages-mapping-clock",
  supported: true,
  initialInputs: [
    { id: "dev-1", name: "  My Drums  ", manufacturer: "  Maker ", state: "connected" },
  ],
  enableMode: "ok",
  ops: [
    bop("enable"),
    bop("setMapping", { "36": "kick", "38": "snare", "51": "ride", "42": "hihat_closed" }),
    bop("setVelocityScale", 1.5),
    bop("setClock", { ctxTimeSec: 12.5, performanceNowMs: 1000 }),
    bop("setNow", 1200),
    bop("midiEvent", baseEvent("dev-1", [0x99, 36, 100], 1195)),
    bop("midiEvent", baseEvent("dev-1", [0x89, 36, 0], 1210, 1220)),
    bop("midiEvent", baseEvent("dev-1", [0x99, 38, 64], 1225, 1230)),
    bop("midiEvent", baseEvent("dev-1", [0xb9, 1, 64], 1240, 1240)),
    bop("midiEvent", baseEvent("dev-1", [0x99, 50, 127], 1250, 1250)),
    bop("midiEvent", baseEvent("dev-1", [0x99, 38, 0], 1260, 1260)),
    bop("midiEvent", baseEvent("dev-1", [0xc9, 36], 1270, 1270)),
    bop("midiEvent", baseEvent("dev-1", [0x99], 1270, 1270)),
    bop("midiEvent", baseEvent("dev-1", [], 1270, 1270)),
    bop("midiEvent", baseEvent("dev-1", [0xb9, 7], 1270, 1270)),
    bop("setNow", 1300),
    bop("midiEvent", baseEvent("dev-1", [0x99, 36, 127], 5000, 1300)),
    bop("midiEvent", baseEvent("dev-1", [0x99, 51, 80], "NaN", 1310)),
    bop("midiEvent", baseEvent("dev-1", [0x99, 51, 80], -100000, 1320)),
    bop("midiEvent", baseEvent("dev-1", [0x99, 42, 127], "Infinity", 1320)),
    bop("setVelocityScale", 0.1),
    bop("setVelocityScale", 5),
    bop("setVelocityScale", "NaN"),
    bop("setClock", null),
    bop("midiEvent", baseEvent("dev-1", [0x99, 51, 80], 1330, 1330)),
    bop("setClock", "none"),
    bop("midiEvent", baseEvent("dev-1", [0x99, 51, 80], 1340, 1340)),
    bop("setVelocityScale", 0),
    bop("setClock", { ctxTimeSec: 0.25, performanceNowMs: 2000 }),
    bop("midiEvent", baseEvent("dev-1", [0x99, 42, 65], 1950, 2000)),
    bop("snapshot"),
  ],
});

addBridge({
  name: "message-cap-and-learn",
  supported: true,
  initialInputs: [{ id: "d1", name: null, manufacturer: "Maker", state: "connected" }],
  enableMode: "ok",
  ops: [
    bop("enable"),
    bop("setMapping", { "36": "kick" }),
    bop("armLearn", "snare"),
    bop("midiEvent", baseEvent("d1", [0x99, 60, 99], 1000)),
    bop("snapshot"),
    bop("midiEvent", baseEvent("d1", [0x99, 60, 99], 1000)),
    bop("armLearn", "kick"),
    bop("cancelLearn"),
    bop("midiEvent", baseEvent("d1", [0x99, 36, 100], 1000)),
    bop("armLearn", "ride"),
    bop("midiEvent", baseEvent("d1", [0x89, 51, 0], 1000)),
    bop("midiEvent", baseEvent("d1", [0xb1, 2, 3], 1000)),
    bop("midiEvent", baseEvent("d1", [0x99, 51, 0], 1000)),
    bop("state"),
    bop("midiEvent", baseEvent("d1", [0x99, 51, 120], 1000)),
    bop("snapshot"),
  ],
});

{
  const ops: any[] = [
    bop("enable"),
    bop("setMapping", { "36": "kick" }),
    bop("setClock", { ctxTimeSec: 1, performanceNowMs: 1000 }),
  ];
  for (let i = 0; i < 15; i += 1) {
    ops.push(bop("midiEvent", baseEvent("d1", [0xb0, i, i * 2], 1000 + i, 1000 + i)));
  }
  ops.push(bop("snapshot"));
  addBridge({
    name: "message-cap",
    supported: true,
    initialInputs: [{ id: "d1", name: "Drum", manufacturer: "", state: "connected" }],
    enableMode: "ok",
    ops,
  });
}

addBridge({
  name: "dispose-and-hotplug",
  supported: true,
  initialInputs: [
    { id: "a", name: "Alpha", manufacturer: "M", state: "connected" },
    { id: "b", name: "Beta", manufacturer: "M", state: "connected" },
  ],
  enableMode: "ok",
  ops: [
    bop("enable"),
    bop("snapshot"),
    bop("dispose"),
    bop("snapshot"),
    bop("midiEvent", baseEvent("a", [0x99, 36, 100], 1000)),
    bop("snapshot"),
    bop("selectDevice", "b"),
    bop("snapshot"),
    bop("addInput", { id: "c", name: "Gamma", manufacturer: "M", state: "connected" }),
    bop("snapshot"),
    bop("enable"),
    bop("snapshot"),
  ],
});

addBridge({
  name: "unsubscribe",
  supported: true,
  initialInputs: [{ id: "x", name: "X", manufacturer: "M", state: "connected" }],
  enableMode: "ok",
  ops: [
    bop("enable"),
    bop("unsubscribe", 0),
    bop("selectDevice", "missing"),
    bop("snapshot"),
    bop("unsubscribe", 1),
    bop("midiEvent", baseEvent("x", [0x99, 36, 100], 1000)),
    bop("snapshot"),
    bop("unsubscribe", 2),
    bop("dispose"),
    bop("snapshot"),
  ],
});

const bridgeResults: any[] = [];
for (const scenario of bridgeScenarios) {
  bridgeResults.push(await runBridgeScenario(scenario));
}

writeFileSync(path.join(outDir, "midi_bridge.json"), JSON.stringify({ scenarios: bridgeResults }));
console.log(
  `Wrote ${countInCases.length} count-in cases and ${bridgeResults.length} MIDI bridge scenarios`,
);
