/**
 * Builds a release folder and tarball:
 *
 *   bun scripts/release.ts
 *
 *   release/t4-code-v<version>-<platform>-<arch>/
 *     t4                 launcher: runs lib/t4.mjs with Node
 *     lib/t4.mjs         the bundle (scripts/build.ts)
 *     lib/node_modules/  the SDKs kept out of the bundle, with T3's patches applied
 *   release/t4-code-v<version>-<platform>-<arch>.tar.gz
 *
 * Needs Node 24 or newer on PATH at run time.
 */
import { execFileSync } from "node:child_process";
import { chmodSync, cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const app = join(import.meta.dir, "..");
const repo = join(app, "../..");
const manifest = JSON.parse(readFileSync(join(app, "package.json"), "utf8"));
const name = `t4-code-v${manifest.version}-${process.platform}-${process.arch}`;
const releaseDir = join(repo, "release");
const out = join(releaseDir, name);
const lib = join(out, "lib");

execFileSync("bun", [join(app, "scripts/build.ts")], { stdio: "inherit" });

rmSync(out, { recursive: true, force: true });
mkdirSync(lib, { recursive: true });
cpSync(join(app, "dist/t4.mjs"), join(lib, "t4.mjs"));

// The external SDKs, at the versions the app pins, installed flat beside the bundle.
const externals = ["@anthropic-ai/claude-agent-sdk", "@cursor/sdk"];
writeFileSync(
  join(lib, "package.json"),
  `${JSON.stringify(
    {
      name: "t4-code-runtime",
      private: true,
      type: "module",
      dependencies: Object.fromEntries(externals.map((dep) => [dep, manifest.dependencies[dep]])),
    },
    null,
    2,
  )}\n`,
);
const workspace = readFileSync(join(repo, "pnpm-workspace.yaml"), "utf8");
const patches = [...workspace.matchAll(/^ {2}"?([^"\n]+?)"?: (patches\/\S+)$/gm)].filter(([, spec]) =>
  externals.some((dep) => spec!.startsWith(`${dep}@`)),
);
mkdirSync(join(lib, "patches"), { recursive: true });
for (const [, , file] of patches) cpSync(join(repo, file!), join(lib, file!));
writeFileSync(
  join(lib, "pnpm-workspace.yaml"),
  [
    "nodeLinker: hoisted",
    ...(patches.length > 0 ? ["patchedDependencies:", ...patches.map(([, spec, file]) => `  "${spec}": ${file}`)] : []),
    "",
  ].join("\n"),
);
execFileSync("pnpm", ["install", "--prod"], { cwd: lib, stdio: "inherit" });
for (const file of ["pnpm-workspace.yaml", "pnpm-lock.yaml", "patches"]) rmSync(join(lib, file), { recursive: true, force: true });

writeFileSync(
  join(out, "t4"),
  `#!/bin/sh
# T4 Code launcher. Needs Node 24 or newer.
set -e
here="$(cd "$(dirname "$(readlink -f "$0")")" && pwd)"
exec node "$here/lib/t4.mjs" "$@"
`,
);
chmodSync(join(out, "t4"), 0o755);
cpSync(join(app, "README.md"), join(out, "README.md"));
cpSync(join(repo, "vendor/t3code/LICENSE"), join(out, "LICENSE-T3CODE"));

execFileSync("tar", ["-czf", `${name}.tar.gz`, name], { cwd: releaseDir });
const size = execFileSync("du", ["-sh", out], { encoding: "utf8" }).split("\t")[0];
console.log(`release: ${out} (${size}) and ${name}.tar.gz`);
