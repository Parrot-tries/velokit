// Bundles a TypeScript entry against the live VeloKit sources so parity fixtures always
// come from the real TypeScript implementation, not a copy.
import { build } from "esbuild";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..", "..");
const entry = process.argv[2] ?? "src/entry.ts";
const outfile = process.argv[3] ?? "dist/parity.mjs";

function resolveTs(base) {
  const candidates = [
    base,
    `${base}.ts`,
    `${base}.tsx`,
    path.join(base, "index.ts"),
    path.join(base, "index.tsx"),
  ];
  return candidates.find((candidate) => existsSync(candidate)) ?? base;
}

const aliasPlugin = {
  name: "velokit-alias",
  setup(build) {
    build.onResolve({ filter: /^@\// }, (args) => ({
      path: resolveTs(path.join(root, "apps", "web", "src", args.path.slice(2))),
    }));
    build.onResolve({ filter: /^@velokit\/chart-schema$/ }, () => ({
      path: path.join(root, "packages", "chart-schema", "src", "index.ts"),
    }));
  },
};

await build({
  entryPoints: [path.resolve(here, entry)],
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  outfile: path.resolve(here, outfile),
  plugins: [aliasPlugin],
  logLevel: "warning",
});
