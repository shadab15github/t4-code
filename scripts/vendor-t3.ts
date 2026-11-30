/**
 * Copies the parts of T3 Code that T4 Code reuses into vendor/t3code.
 *
 *   bun scripts/vendor-t3.ts [path to a T3 Code checkout]
 *
 * T4 reuses T3's provider drivers (Codex, Claude, Cursor, OpenCode, Grok, Antigravity, Kiro, Pi,
 * Muse, fx, ACP). They live in T3's packages/ plus a slice of apps/server. This script follows
 * imports from the entry files below, copies every server file they reach into
 * vendor/t3code/server/src (same relative paths, so imports keep working), then copies every
 * workspace package those files need. Files in vendor/t3code/overrides replace their T3
 * originals; they cut T3's database, sync and update machinery out of the import graph.
 *
 * Vendored code is not edited by hand. Change an override, or T4's own code, and re-run this.
 */
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { execFileSync } from "node:child_process";
import { builtinModules } from "node:module";

const t4Root = resolve(import.meta.dir, "..");
const t3Root = resolve(process.argv[2] ?? join(t4Root, "../t3-cli/t3code"));
const t3Server = join(t3Root, "apps/server/src");
const vendorRoot = join(t4Root, "vendor/t3code");
const overridesRoot = join(vendorRoot, "overrides/server");
const outServer = join(vendorRoot, "server");
const outPackages = join(vendorRoot, "packages");

/** Server modules T4 imports directly. Everything they import comes along. */
const ENTRIES = [
  "provider/builtInDrivers.ts",
  "provider/ProviderRegistry.ts",
  "provider/ProviderHostLive.ts",
  "provider/ProviderInstanceRegistry.ts",
  "provider/ProviderInstanceRegistryHydration.ts",
  "provider/ProviderInstanceRegistryMutator.ts",
  "provider/ProviderInstallationGate.ts",
  "provider/ModelManifest.ts",
  "provider/resetCreditCoordinator.ts",
  "provider/CodexInstallation.ts",
  "provider/CodexManagedTokenBroker.ts",
  "provider/AntigravityInstallation.ts",
  "provider/EventNdjsonLogger.ts",
  "auth/ServerSecretStore.ts",
  "background/BackgroundPolicy.ts",
  "preview/PortScanner.ts",
  "config.ts",
  "serverSettings.ts",
  "secrets/SecretResolver.ts",
];

/**
 * Every module specifier in a file, including type-only imports (the typechecker needs those
 * files too) and SDKs loaded through `createRequire(...)("name")`.
 */
const IMPORT_PATTERN = /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+|\brequire\w*\(\s*)["']((?:@[\w.-]+\/)?[\w.#:][\w./:-]*)["']/g;
function scanImports(source: string): string[] {
  return [...source.matchAll(IMPORT_PATTERN)].map((match) => match[1]!);
}

function resolveRelative(from: string, spec: string): string {
  let target = resolve(dirname(from), spec);
  if (existsSync(target) && statSync(target).isFile()) return target;
  for (const ext of [".ts", ".tsx", "/index.ts"]) if (existsSync(target + ext)) return target + ext;
  return target;
}

function packageNameOf(spec: string): string {
  return spec.startsWith("@") ? spec.split("/").slice(0, 2).join("/") : spec.split("/")[0]!;
}

// 1. Server closure.
const serverFiles = new Set<string>();
const externalImports = new Set<string>();
const stack = ENTRIES.map((entry) => join(t3Server, entry));
while (stack.length > 0) {
  const file = stack.pop()!;
  const rel = relative(t3Server, file);
  if (serverFiles.has(rel)) continue;
  const override = join(overridesRoot, rel);
  const source = existsSync(override) ? override : file;
  if (!existsSync(source)) throw new Error(`Missing ${rel}`);
  serverFiles.add(rel);
  if (!/\.tsx?$/.test(source)) continue;
  for (const spec of scanImports(readFileSync(source, "utf8"))) {
    if (spec.startsWith(".")) stack.push(resolveRelative(file, spec));
    else externalImports.add(packageNameOf(spec));
  }
}

// 2. Workspace packages: imported ones plus whatever their own source imports. T3 bundles its
// server, so a package's manifest can leave an import under devDependencies; scan instead.
const workspacePackages = new Map<string, string>();
for (const dir of readdirSync(join(t3Root, "packages"))) {
  const manifest = join(t3Root, "packages", dir, "package.json");
  if (existsSync(manifest)) workspacePackages.set(JSON.parse(readFileSync(manifest, "utf8")).name, dir);
}
const isTestPath = (path: string) =>
  /\.(test|browser\.test|logic\.test)\.tsx?$/.test(path) ||
  /(^|\/)(__tests__|__fixtures__|fixtures|test|testUtils|testing)(\/|$)/.test(path) ||
  /\.testkit\.ts$|\.testFixtures\.ts$/.test(path);
const sourceFiles = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === "node_modules" ? [] : sourceFiles(path);
    return /\.tsx?$/.test(entry.name) && !isTestPath(path) ? [path] : [];
  });
/** Bare imports of each needed package, keyed by package name. */
const packageImports = new Map<string, Set<string>>();
const pending = [...externalImports].filter((name) => workspacePackages.has(name));
while (pending.length > 0) {
  const name = pending.pop()!;
  if (packageImports.has(name)) continue;
  const imports = new Set<string>();
  packageImports.set(name, imports);
  const src = join(t3Root, "packages", workspacePackages.get(name)!, "src");
  for (const file of existsSync(src) ? sourceFiles(src) : []) {
    for (const spec of scanImports(readFileSync(file, "utf8"))) {
      if (spec.startsWith(".") || spec.startsWith("node:") || spec.startsWith("#")) continue;
      const dep = packageNameOf(spec);
      if (dep === name) continue;
      imports.add(dep);
      if (workspacePackages.has(dep)) pending.push(dep);
    }
  }
}
const neededPackages = new Set(packageImports.keys());

// 3. Write the copies.
rmSync(outServer, { recursive: true, force: true });
rmSync(outPackages, { recursive: true, force: true });
for (const rel of [...serverFiles].sort()) {
  const override = join(overridesRoot, rel);
  const target = join(outServer, "src", rel);
  mkdirSync(dirname(target), { recursive: true });
  cpSync(existsSync(override) ? override : join(t3Server, rel), target);
}

const catalog = readCatalog(join(t3Root, "pnpm-workspace.yaml"));
const usedCatalog = new Map<string, string>();
const t3Lockfile = readFileSync(join(t3Root, "pnpm-lock.yaml"), "utf8");
/** The exact version T3's lockfile resolved, so T4 runs the SDK builds T3 was tested with. */
const lockedVersion = (name: string, range: string) => {
  if (!/^[\^~]/.test(range)) return range;
  const escaped = name.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
  const match = new RegExp(`\\n  '?${escaped}@(\\d[^'(:]*)'?:`).exec(t3Lockfile);
  return match?.[1] ?? range;
};
const pinVersion = (name: string, version: string) => {
  if (version !== "catalog:") return lockedVersion(name, version);
  const pinned = catalog.get(name);
  if (pinned === undefined) throw new Error(`No catalog version for ${name}`);
  usedCatalog.set(name, pinned);
  return "catalog:";
};

const serverManifestDeps: Record<string, string> = (() => {
  const server = JSON.parse(readFileSync(join(t3Root, "apps/server/package.json"), "utf8"));
  return { ...server.devDependencies, ...server.dependencies };
})();
const BUILTIN_MODULES = new Set(["bun", ...builtinModules]);

for (const name of [...neededPackages].sort()) {
  const dir = workspacePackages.get(name)!;
  const from = join(t3Root, "packages", dir);
  const to = join(outPackages, dir);
  cpSync(from, to, {
    recursive: true,
    filter: (path) => {
      const rel = relative(from, path);
      if (rel === "") return true;
      if (rel.startsWith("node_modules") || rel.startsWith("dist") || rel === "package.json") return false;
      if (/^(vitest|vite)\.config\./.test(rel) || rel.startsWith("tsconfig")) return false;
      return !isTestPath(rel);
    },
  });
  const manifest = JSON.parse(readFileSync(join(from, "package.json"), "utf8"));
  const declared: Record<string, string> = {
    ...serverManifestDeps,
    ...manifest.peerDependencies,
    ...manifest.devDependencies,
    ...manifest.dependencies,
  };
  const dependencies: Record<string, string> = {};
  for (const dep of [...packageImports.get(name)!].sort()) {
    if (workspacePackages.has(dep)) dependencies[dep] = "workspace:*";
    else if (declared[dep] !== undefined) dependencies[dep] = pinVersion(dep, declared[dep]);
    // The scan is textual, so prose such as `away from "custom"` can match; those declare nothing.
    else if (!BUILTIN_MODULES.has(dep)) console.warn(`skipped undeclared import ${dep} in ${name}`);
  }
  // Drop testing-only subpath exports; their files were not copied.
  const exportsField = Object.fromEntries(
    Object.entries<unknown>(manifest.exports ?? {}).filter(([key]) => !/testing|testkit/.test(key)),
  );
  writeJson(join(to, "package.json"), {
    name: manifest.name,
    version: manifest.version ?? "0.0.0",
    private: true,
    license: "MIT",
    type: "module",
    ...(manifest.imports ? { imports: manifest.imports } : {}),
    exports: exportsField,
    dependencies,
  });
}

// The server slice is one package that exposes its files by path.
const serverManifest = JSON.parse(readFileSync(join(t3Root, "apps/server/package.json"), "utf8"));
const serverDeps: Record<string, string> = {};
for (const name of [...externalImports].sort()) {
  if (name.startsWith("node:") || name === "bun") continue;
  if (workspacePackages.has(name)) {
    serverDeps[name] = "workspace:*";
    continue;
  }
  const version = serverManifest.dependencies?.[name] ?? serverManifest.devDependencies?.[name];
  if (version === undefined) throw new Error(`apps/server does not declare ${name}`);
  serverDeps[name] = pinVersion(name, version);
}
writeJson(join(outServer, "package.json"), {
  name: "@t3tools/server-providers",
  version: serverManifest.version,
  private: true,
  license: "MIT",
  type: "module",
  exports: { "./*": "./src/*" },
  dependencies: serverDeps,
});

writeFileSync(join(vendorRoot, "catalog.json"), JSON.stringify(Object.fromEntries([...usedCatalog].sort()), null, 2) + "\n");
writeWorkspace();
cpSync(join(t3Root, "LICENSE"), join(vendorRoot, "LICENSE"));

// The release tag the checkout is on; local branches on top of it (like t3-cli) add no vendored files.
const describe = execFileSync("git", ["-C", t3Root, "describe", "--tags", "--abbrev=0", "--exclude", "t3-cli-*", "--exclude", "*nightly*"], { encoding: "utf8" }).trim();
const commit = execFileSync("git", ["-C", t3Root, "rev-list", "-n1", describe], { encoding: "utf8" }).trim();
const lines = (dir: string) =>
  execFileSync("sh", ["-c", `find '${dir}' -name '*.ts' | xargs cat | wc -l`], { encoding: "utf8" }).trim();
writeFileSync(
  join(vendorRoot, "VENDORED.md"),
  `# Vendored from T3 Code

Source: https://github.com/pingdotgg/t3code at \`${describe}\` (\`${commit}\`). MIT licence, see LICENSE.

Generated by \`bun scripts/vendor-t3.ts\`. Do not edit files here by hand: change
\`overrides/\` or T4's own code and re-run the script.

- \`server/src\`: ${serverFiles.size} files (${lines(join(outServer, "src"))} lines) from \`apps/server/src\`,
  reached from the provider registry and drivers.
- \`packages/\`: ${neededPackages.size} workspace packages (${lines(outPackages)} lines):
  ${[...neededPackages].sort().map((name) => `\`${name}\``).join(", ")}.
- \`overrides/server\`: T4's replacements for files that would pull in T3's database, sync,
  self-update or source control hosts.
`,
);

console.log(`server files: ${serverFiles.size}, packages: ${neededPackages.size}`);
console.log([...neededPackages].sort().join(" "));

/** pnpm-workspace.yaml: T4's packages plus the vendored ones, with one shared version catalog. */
function writeWorkspace() {
  const own: Record<string, string> = JSON.parse(readFileSync(join(t4Root, "catalog.t4.json"), "utf8"));
  const merged = new Map([...usedCatalog, ...Object.entries(own)]);
  // T3's patches for dependencies T4 installs (seen in node_modules after a first install).
  const store = join(t4Root, "node_modules/.pnpm");
  const installed = existsSync(store) ? readdirSync(store) : [];
  const t3Workspace = readFileSync(join(t3Root, "pnpm-workspace.yaml"), "utf8");
  const patchSection = /\npatchedDependencies:\n((?:  .+\n)+)/.exec(t3Workspace)?.[1] ?? "";
  const patches: Array<[string, string]> = [];
  rmSync(join(t4Root, "patches"), { recursive: true, force: true });
  for (const line of patchSection.split("\n")) {
    const match = /^\s+"?([^"]+?)"?:\s*(\S+)/.exec(line);
    if (!match) continue;
    const [, spec, file] = match as unknown as [string, string, string];
    if (!installed.some((dir) => dir.startsWith(spec.replace("/", "+")))) continue;
    mkdirSync(join(t4Root, "patches"), { recursive: true });
    cpSync(join(t3Root, file), join(t4Root, file));
    patches.push([spec, file]);
  }
  // T3's version overrides for packages T4 installs. Without them, for example, OpenCode's
  // client libraries bring a second, older copy of effect and fail at runtime.
  const overrides = new Map<string, string>();
  for (const [spec] of patches) {
    const at = spec.lastIndexOf("@");
    overrides.set(spec.slice(0, at), spec.slice(at + 1));
  }
  const overrideSection = /\noverrides:\n((?:(?:  .*|\s*)\n)+)/.exec(t3Workspace)?.[1] ?? "";
  for (const line of overrideSection.split("\n")) {
    const match = /^  "?([^"#][^"]*?)"?:\s*"?([^"#\s]+)"?/.exec(line);
    if (!match) continue;
    const [, name, version] = match as unknown as [string, string, string];
    const target = name.split(">").at(-1)!;
    if (version === "-" || !installed.some((dir) => dir.startsWith(`${target.replace("/", "+")}@`))) continue;
    if (version === "catalog:") {
      const pinned = catalog.get(target);
      if (pinned === undefined) continue;
      merged.set(target, pinned);
    }
    overrides.set(name, version);
  }
  patches.unshift(["ink@6.8.0", "apps/t4/patches/ink@6.8.0.patch"]);
  const quote = (value: string) => (/^[\w.][\w.@/-]*$/.test(value) ? value : JSON.stringify(value));
  writeFileSync(
    join(t4Root, "pnpm-workspace.yaml"),
    [
      "# Generated by scripts/vendor-t3.ts. T4's own versions live in catalog.t4.json.",
      "packages:",
      "  - apps/*",
      "  - vendor/t3code/server",
      "  - vendor/t3code/packages/*",
      "",
      "allowBuilds:",
      "  esbuild: true",
      "",
      ...(patches.length > 0
        ? ["patchedDependencies:", ...patches.map(([spec, file]) => `  ${quote(spec)}: ${file}`), ""]
        : []),
      ...(overrides.size > 0
        ? ["overrides:", ...[...overrides].map(([name, version]) => `  ${quote(name)}: ${quote(version)}`), ""]
        : []),
      "catalog:",
      ...[...merged].sort(([a], [b]) => a.localeCompare(b)).map(([name, version]) => `  ${quote(name)}: ${quote(version)}`),
      "",
    ].join("\n"),
  );
}

function writeJson(path: string, value: unknown) {
  writeFileSync(path, JSON.stringify(value, null, 2) + "\n");
}

function readCatalog(path: string): Map<string, string> {
  const result = new Map<string, string>();
  let inCatalog = false;
  for (const line of readFileSync(path, "utf8").split("\n")) {
    if (/^catalog:\s*$/.test(line)) {
      inCatalog = true;
      continue;
    }
    if (inCatalog && /^\S/.test(line)) break;
    const match = inCatalog ? /^\s+"?([^":#]+(?::[^":#]+)?)"?:\s*(.+?)\s*$/.exec(line) : null;
    if (match && !line.trim().startsWith("#")) result.set(match[1]!.trim(), match[2]!.replace(/^"|"$/g, ""));
  }
  return result;
}
