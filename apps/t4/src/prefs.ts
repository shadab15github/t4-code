/** Small per-user preferences: the last model and permission mode you picked. */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export interface Prefs {
  theme?: "light" | "dark";
  model?: string;
  runtimeMode?: string;
}

const file = (home: string) => join(home, "prefs.json");

export function loadPrefs(home: string): Prefs {
  try {
    return JSON.parse(readFileSync(file(home), "utf8")) as Prefs;
  } catch {
    return {};
  }
}

export function savePrefs(home: string, patch: Prefs): void {
  try {
    mkdirSync(dirname(file(home)), { recursive: true });
    writeFileSync(file(home), JSON.stringify({ ...loadPrefs(home), ...patch }, null, 2) + "\n");
  } catch {
    // Preferences are a convenience; never fail a session over them.
  }
}
