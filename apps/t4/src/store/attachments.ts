import { createHash } from "node:crypto";
import { constants, copyFileSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { basename, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { ensureT4Dir, sessionsDir, type SessionData, type SessionFileAsset } from "./sessionFile.ts";

const hash = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");

export function attachmentFolder(data: Pick<SessionData, "cwd" | "id">): string {
  const id = /^[a-z\d][a-z\d_-]*$/i.test(data.id) ? data.id : hash(data.id);
  return join(sessionsDir(data.cwd), "assets", id);
}

export function ensureAttachmentFolder(data: Pick<SessionData, "cwd" | "id">): string {
  ensureT4Dir(data.cwd);
  const folder = attachmentFolder(data);
  mkdirSync(folder, { recursive: true });
  return folder;
}

function safeName(name: string): string {
  const leaf = name.split(/[\\/]/).at(-1)!.replace(/[<>:"|?*\x00-\x1f]/g, "_").trim().replace(/\.+$/, "");
  const safe = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(leaf) ? "_" + leaf : leaf;
  const ext = extname(safe).slice(0, 20);
  return (safe.slice(0, safe.length - extname(safe).length).slice(0, 95) || "attachment") + ext;
}

export function copyAttachment(data: SessionData, source: string, name: string, migrating = false): string {
  const folder = ensureAttachmentFolder(data);
  const safe = safeName(name);
  const ext = extname(safe);
  const stem = basename(safe, ext);
  for (let count = 1; ; count++) {
    const file = migrating ? `${stem}-${hash(source).slice(0, 12)}${ext}` :
      count === 1 ? safe : `${stem} (${count})${ext}`;
    const path = join(folder, file);
    try {
      copyFileSync(source, path, constants.COPYFILE_EXCL);
      return relative(data.cwd, path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      if (migrating) return relative(data.cwd, path);
    }
  }
}

const extensions: Record<string, string> = {
  "image/png": ".png", "image/jpeg": ".jpg", "image/gif": ".gif", "image/webp": ".webp",
  "application/pdf": ".pdf", "text/plain": ".txt", "audio/wav": ".wav", "audio/mpeg": ".mp3",
};

export function saveEmbeddedAttachment(data: SessionData, asset: SessionFileAsset, dataUrl = asset.reference): string | undefined {
  const match = /^data:([^;,]*);base64,([a-z0-9+/=\r\n]+)$/i.exec(dataUrl);
  if (!match) return;
  const bytes = Buffer.from(match[2]!, "base64");
  if (!bytes.length) return;
  const safe = safeName(asset.name);
  const ext = extname(safe);
  const file = `${basename(safe, ext)}-${hash(bytes).slice(0, 8)}${ext || extensions[match[1]!.toLowerCase()] || ""}`;
  const path = join(ensureAttachmentFolder(data), file);
  try {
    writeFileSync(path, bytes, { flag: "wx", mode: 0o600 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  return relative(data.cwd, path);
}

export function savedAttachmentPath(data: SessionData, asset: SessionFileAsset): string | undefined {
  for (const name of [asset.localPath, asset.source === "local" ? asset.reference : undefined]) {
    if (typeof name !== "string" || !name) continue;
    const path = resolve(data.cwd, name);
    const within = relative(join(sessionsDir(data.cwd), "assets"), path);
    if (!within || isAbsolute(within) || within === ".." || within.startsWith(".." + sep)) continue;
    try {
      if (statSync(path, { throwIfNoEntry: false })?.isFile()) return path;
    } catch {
      // The session metadata remains visible if a copy is unavailable.
    }
  }
}
