import { execFileSync } from "node:child_process";
import { chmodSync, cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { build } from "esbuild";

// Build the installable package: one self-contained tarball with no runtime
// dependencies, so `npm install <tarball>` needs neither this monorepo nor a
// registry. Layout mirrors packages/cli (dist/ beside assets/), so code that
// finds files relative to itself works the same in both.
//
// Prints the tarball path. Run after `build`.

const cliDir = join(dirname(fileURLToPath(import.meta.url)), "..");
const packages = join(cliDir, "..");
const out = join(cliDir, "release");
const pkg = JSON.parse(readFileSync(join(cliDir, "package.json"), "utf8"));

rmSync(out, { recursive: true, force: true });
mkdirSync(join(out, "dist"), { recursive: true });

await build({
  entryPoints: { cli: join(cliDir, "dist/cli.js"), hook: join(packages, "delivery/pre-tool-use/dist/cli.js") },
  outdir: join(out, "dist"),
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node20",
  mainFields: ["module", "main"],
  // Bundled CommonJS dependencies still call require() for node builtins.
  banner: { js: 'import { createRequire as __createRequire } from "node:module";\nconst require = __createRequire(import.meta.url);\nimport { fileURLToPath as __toPath } from "node:url";\nimport { dirname as __dirOf } from "node:path";\nconst __filename = __toPath(import.meta.url);\nconst __dirname = __dirOf(__filename);' },
  logLevel: "warning",
  legalComments: "linked",
});
for (const entry of ["cli.js", "hook.js"]) chmodSync(join(out, "dist", entry), 0o755);

const stamp = JSON.parse(readFileSync(join(cliDir, "dist/buildInfo.json"), "utf8"));
writeFileSync(join(out, "dist/buildInfo.json"), `${JSON.stringify({ ...stamp, version: pkg.version }, null, 2)}\n`);
cpSync(join(cliDir, "assets"), join(out, "assets"), { recursive: true });
cpSync(join(packages, "fixtures/seeded-violations"), join(out, "assets/seeded-violations"), { recursive: true, filter: (path) => !path.includes("node_modules") });
cpSync(join(packages, "runtime/benchmark/audit-thresholds.json"), join(out, "audit-thresholds.json"));
writeFileSync(
  join(out, "package.json"),
  `${JSON.stringify(
    {
      name: pkg.name,
      version: pkg.version,
      private: true, // installed from the tarball; never published to a registry by accident
      description: "Dusk: author architectural intents, implement them with verified agents",
      type: "module",
      bin: { dusk: "./dist/cli.js" },
      engines: { node: ">=20" },
    },
    null,
    2,
  )}\n`,
);
const packed = JSON.parse(execFileSync("npm", ["pack", "--json"], { cwd: out, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }));
process.stdout.write(`${join(out, packed[0].filename)}\n`);
