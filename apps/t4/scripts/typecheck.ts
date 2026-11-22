/**
 * Typechecks T4's own code.
 *
 *   bun scripts/typecheck.ts
 *
 * tsc also reads the vendored T3 sources T4 imports. T3 checks those with TypeScript 7
 * (effect-tsgo), which accepts a few things TypeScript 5.9 does not, so errors inside
 * vendor/ are listed as a count and do not fail the check. Errors in apps/t4 do.
 */
import { spawnSync } from "node:child_process";
import { join } from "node:path";

const root = join(import.meta.dir, "..");
const result = spawnSync(join(root, "node_modules/.bin/tsc"), ["--noEmit", "-p", root], { cwd: root, encoding: "utf8" });
const blocks = result.stdout.split(/\n(?=\S)/).filter((block) => block.includes("error TS"));
const own = blocks.filter((block) => block.startsWith("src/") || block.startsWith("scripts/"));
const vendored = blocks.length - own.length;
for (const block of own) console.log(block);
console.log(`${own.length} errors in T4's code${vendored > 0 ? `, ${vendored} in vendored T3 code (ignored)` : ""}.`);
process.exit(own.length > 0 ? 1 : 0);
