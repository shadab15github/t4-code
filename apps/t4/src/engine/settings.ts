/**
 * Provider settings for T4, read from <T4 home>/settings.json.
 *
 * The file uses T3 Code's settings shape, so anything T3 lets you configure for a provider
 * (binary paths, extra instances, custom models, environment variables) works here too.
 * A missing file means defaults: every built-in provider enabled with its standard login. (T3
 * enables only Codex and Claude until you turn others on; T4 turns them all on and simply lists
 * the ones that are installed.) T4 never writes this file; edit it by hand and restart T4.
 */
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import * as ServerSettings from "@t3tools/server-providers/serverSettings.ts";
import * as Effect from "effect/Effect";

export const settingsPath = (home: string) => join(home, "settings.json");

function readOverrides(home: string): Record<string, unknown> {
  const path = settingsPath(home);
  if (!existsSync(path)) return {};
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
    return parsed !== null && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
  } catch (cause) {
    throw new Error(`${path} is not valid JSON: ${String(cause)}`);
  }
}

/** Drivers T3 ships switched off. */
const OFF_BY_DEFAULT_IN_T3 = ["cursor", "grok", "fx", "kiro", "muse", "pi", "opencode", "antigravity"];

export const layer = (home: string) => {
  const overrides = readOverrides(home);
  const instances = { ...(overrides.providerInstances as Record<string, unknown> | undefined) };
  for (const driver of OFF_BY_DEFAULT_IN_T3) {
    if (!(driver in instances)) instances[driver] = { driver, enabled: true };
  }
  return ServerSettings.layerTest({
    ...overrides,
    providerInstances: instances,
  } as Parameters<typeof ServerSettings.layerTest>[0]);
};

/** A stable id for this machine's T4 install; Codex's managed login keys its tokens by it. */
export const machineId = (home: string) =>
  Effect.sync(() => {
    const path = join(home, "machine-id");
    if (existsSync(path)) return readFileSync(path, "utf8").trim();
    mkdirSync(home, { recursive: true });
    const id = randomUUID();
    writeFileSync(path, `${id}\n`, { mode: 0o600 });
    return id;
  });
