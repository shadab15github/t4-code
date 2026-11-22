/**
 * Bundles T4 into dist/t4.mjs for Node.
 *
 *   bun scripts/build.ts
 *
 * T4 runs on Node (T3's provider code uses Node-only modules). Everything, including the
 * vendored T3 packages, goes into one file except the SDKs below, which find files beside
 * themselves at runtime (Claude's native binary, Cursor's computed imports) and so stay in
 * node_modules, the same split T3 Code uses for its own CLI.
 */
import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const EXTERNAL = ["@anthropic-ai/claude-agent-sdk", "@cursor/sdk"];
const root = join(import.meta.dir, "..");

const result = await Bun.build({
  entrypoints: [join(root, "src/bin.ts")],
  target: "node",
  format: "esm",
  outdir: join(root, "dist"),
  naming: "t4.mjs",
  minify: false,
  sourcemap: "none",
  external: EXTERNAL.flatMap((name) => [name, `${name}/*`]),
  plugins: [
    {
      // jsonc-parser's "main" is a UMD build whose require() calls a bundler cannot follow;
      // its ES module build bundles cleanly.
      name: "jsonc-parser-esm",
      setup(build) {
        build.onResolve({ filter: /^jsonc-parser$/ }, (args) => {
          const main = Bun.resolveSync("jsonc-parser", args.resolveDir);
          return { path: main.replace(/lib[\\/]umd[\\/]main\.js$/, "lib/esm/main.js") };
        });
      },
    },
    {
      // Ink uses react-devtools-core only when DEV=true, and it is not installed: stub it.
      name: "stub-devtools",
      setup(build) {
        build.onResolve({ filter: /^react-devtools-core$/ }, () => ({ path: "devtools", namespace: "stub" }));
        build.onLoad({ filter: /.*/, namespace: "stub" }, () => ({
          contents: "export default { initialize() {}, connectToDevTools() {} };",
          loader: "js",
        }));
      },
    },
  ],
  define: { "process.env.NODE_ENV": JSON.stringify("production") },
});
if (!result.success) {
  for (const log of result.logs) console.error(log);
  process.exit(1);
}
const out = join(root, "dist/t4.mjs");
// Bundled CommonJS dependencies call require(); give the ESM bundle one.
const source = readFileSync(out, "utf8").replace(/^#!.*\n/, "");
writeFileSync(
  out,
  `#!/usr/bin/env node\nimport { createRequire as __t4CreateRequire } from "node:module";\nconst require = __t4CreateRequire(import.meta.url);\n${source}`,
);
chmodSync(out, 0o755);
console.log(`wrote ${out} (${(Buffer.byteLength(readFileSync(out)) / 1e6).toFixed(1)} MB)`);
