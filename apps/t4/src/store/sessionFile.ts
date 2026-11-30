/**
 * Chat sessions on disk: one JSON file per session in `<project>/.t4/sessions/`.
 *
 * The folder belongs to the directory T4 was opened in, so a project's history travels with
 * the project and nothing is shared with T3 Code or any database. Each file is complete on its
 * own: it holds the session's settings, every turn item the agent produced (messages, tool
 * calls, edits, plans), approval requests, and what the provider needs to resume the native
 * conversation. Writes go to a temporary file first and are then renamed over the old one, so
 * a crash never leaves half a file.
 *
 * Turn items and requests use T3 Code's schemas (`@t3tools/contracts`), encoded to plain JSON.
 */
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CopilotSource } from "../copilot/conversation.ts";

import {
  ModelSelection,
  OrchestrationV2ProviderSession,
  OrchestrationV2ProviderThread,
  OrchestrationV2RuntimeRequest,
  OrchestrationV2TurnItem,
  ProviderInteractionMode,
  RuntimeMode,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";

export const SESSION_FORMAT = "t4-session";
export const SESSION_VERSION = 1;

export type TurnItem = typeof OrchestrationV2TurnItem.Type;
export type RuntimeRequest = typeof OrchestrationV2RuntimeRequest.Type;
export type ProviderThread = typeof OrchestrationV2ProviderThread.Type;
export type ProviderSession = typeof OrchestrationV2ProviderSession.Type;

/** One user-to-agent cycle. */
export interface RunRecord {
  readonly id: string;
  readonly ordinal: number;
  status: "running" | "completed" | "failed" | "interrupted" | "cancelled";
  readonly model: ModelSelection;
  readonly startedAt: string;
  completedAt: string | null;
  failure: string | null;
}

/** The native conversation a provider keeps for this session, so it can be resumed later. */
export interface ProviderLink {
  readonly instanceId: string;
  session: ProviderSession | null;
  thread: ProviderThread | null;
  /** Turns sent on `thread`; drivers number turns per native thread. */
  turnCount: number;
}

/** A chat that began outside T4 and is kept in step with it: today, a Microsoft Copilot chat. */
export interface SessionOrigin {
  readonly kind: "copilot";
  /** Copilot's conversation id. */
  readonly chatId: string;
  /** Copilot messages already in `items`, so a sync adds only new ones. */
  messageIds: string[];
  syncedAt: string;
  replyProvider?: "copilot" | "local";
}

export interface SessionFileAsset {
  readonly name: string;
  readonly source: "local" | "copilot";
  readonly reference: string;
  localPath?: string;
  mediaType?: string;
  sizeBytes?: number;
  messageId: string | null;
}

export interface SessionData {
  assets: SessionFileAsset[];
  copilotSources?: Record<string, CopilotSource[]>;
  readonly id: string;
  title: string;
  readonly cwd: string;
  readonly createdAt: string;
  updatedAt: string;
  model: ModelSelection;
  runtimeMode: RuntimeMode;
  interactionMode: ProviderInteractionMode;
  runs: RunRecord[];
  /** In the order they first appeared. */
  items: TurnItem[];
  requests: RuntimeRequest[];
  provider: ProviderLink | null;
  origin: SessionOrigin | null;
  /**
   * Messages the provider's own conversation has not seen (added from the origin after its last
   * turn). Sent in front of the next message, then cleared.
   */
  unsentContext: string | null;
}

/** What `t4 sessions` and the resume picker show, read without decoding every item. */
export interface SessionSummary {
  readonly id: string;
  readonly title: string;
  readonly updatedAt: string;
  readonly model: ModelSelection;
  readonly runCount: number;
  readonly path: string;
  readonly origin: { readonly kind: string; readonly chatId: string } | null;
}

export const t4Dir = (cwd: string) => join(cwd, ".t4");
export const sessionsDir = (cwd: string) => join(t4Dir(cwd), "sessions");
export const sessionPath = (cwd: string, id: string) => join(sessionsDir(cwd), `${id}.json`);

/** Sortable and readable: `20261122-093012-4f2a`. */
export function newSessionId(now = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  const stamp =
    `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-` +
    `${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  return `${stamp}-${randomBytes(2).toString("hex")}`;
}

// T3's schemas hold DateTime values; their JSON codecs turn those into ISO strings and back.
const json = <S extends Schema.Top>(schema: S) => Schema.toCodecJson(schema);
const encodeItem = Schema.encodeUnknownSync(json(OrchestrationV2TurnItem));
const decodeItem = Schema.decodeUnknownSync(json(OrchestrationV2TurnItem));
const encodeRequest = Schema.encodeUnknownSync(json(OrchestrationV2RuntimeRequest));
const decodeRequest = Schema.decodeUnknownSync(json(OrchestrationV2RuntimeRequest));
const encodeThread = Schema.encodeUnknownSync(json(OrchestrationV2ProviderThread));
const decodeThread = Schema.decodeUnknownSync(json(OrchestrationV2ProviderThread));
const encodeProviderSession = Schema.encodeUnknownSync(json(OrchestrationV2ProviderSession));
const decodeProviderSession = Schema.decodeUnknownSync(json(OrchestrationV2ProviderSession));
const decodeModel = Schema.decodeUnknownSync(json(ModelSelection));
const decodeRuntimeMode = Schema.decodeUnknownSync(RuntimeMode);
const decodeInteractionMode = Schema.decodeUnknownSync(ProviderInteractionMode);

/** Decodes what it can: an entry an older or newer T4 wrote in another shape is skipped. */
function decodeEach<T>(values: unknown, decode: (value: unknown) => T): T[] {
  if (!Array.isArray(values)) return [];
  return values.flatMap((value) => {
    try {
      return [decode(value)];
    } catch {
      return [];
    }
  });
}

function orNull<T>(value: unknown, decode: (value: unknown) => T): T | null {
  if (value === null || value === undefined) return null;
  try {
    return decode(value);
  } catch {
    return null;
  }
}

export function encodeSession(data: SessionData): unknown {
  return {
    format: SESSION_FORMAT,
    version: SESSION_VERSION,
    id: data.id,
    title: data.title,
    cwd: data.cwd,
    createdAt: data.createdAt,
    updatedAt: data.updatedAt,
    model: data.model,
    runtimeMode: data.runtimeMode,
    interactionMode: data.interactionMode,
    runs: data.runs,
    assets: data.assets,
    copilotSources: data.copilotSources,
    items: data.items.map((item) => encodeItem(item)),
    requests: data.requests.map((request) => encodeRequest(request)),
    provider:
      data.provider === null
        ? null
        : {
            instanceId: data.provider.instanceId,
            turnCount: data.provider.turnCount,
            session: data.provider.session === null ? null : encodeProviderSession(data.provider.session),
            thread: data.provider.thread === null ? null : encodeThread(data.provider.thread),
          },
    origin: data.origin,
    unsentContext: data.unsentContext,
  };
}

function decodeOrigin(value: unknown): SessionOrigin | null {
  const origin = value as Record<string, unknown> | null | undefined;
  if (origin?.kind !== "copilot" || typeof origin.chatId !== "string") return null;
  return {
    kind: "copilot",
    chatId: origin.chatId,
    messageIds: Array.isArray(origin.messageIds) ? origin.messageIds.map(String) : [],
    syncedAt: String(origin.syncedAt ?? ""),
    replyProvider: origin.replyProvider === "local" ? "local" : "copilot",
  };
}

function decodeCopilotSources(raw: unknown): Record<string, CopilotSource[]> | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
  return Object.fromEntries(Object.entries(raw).flatMap(([id, sources]) =>
    Array.isArray(sources) ? [[id, sources.filter(source => source && typeof source.url === "string")
      .map(source => ({ url: source.url, title: typeof source.title === "string" ? source.title : undefined,
        snippet: typeof source.snippet === "string" ? source.snippet : undefined,
        citationIds: Array.isArray(source.citationIds) ? source.citationIds.filter((id: unknown) => typeof id === "string") : undefined }))]] : [],
  ));
}

export function decodeSession(raw: unknown, path: string): SessionData {
  const value = raw as Record<string, any>;
  if (value?.format !== SESSION_FORMAT) throw new Error(`${path} is not a T4 session file.`);
  if (typeof value.version !== "number" || value.version > SESSION_VERSION) {
    throw new Error(`${path} was written by a newer T4 (format version ${value.version}).`);
  }
  const provider = value.provider as Record<string, unknown> | null | undefined;
  return {
    id: String(value.id),
    title: String(value.title ?? "Untitled"),
    cwd: String(value.cwd),
    createdAt: String(value.createdAt),
    updatedAt: String(value.updatedAt),
    model: decodeModel(value.model),
    runtimeMode: decodeRuntimeMode(value.runtimeMode),
    interactionMode: decodeInteractionMode(value.interactionMode ?? "default"),
    runs: Array.isArray(value.runs) ? (value.runs as RunRecord[]) : [],
    assets: Array.isArray(value.assets) ? value.assets.filter((a: any) => a && typeof a.name === "string" && typeof a.reference === "string" && (a.source === "local" || a.source === "copilot")) : [],
    copilotSources: decodeCopilotSources(value.copilotSources),
    items: decodeEach(value.items, decodeItem),
    requests: decodeEach(value.requests, decodeRequest),
    provider:
      provider === null || provider === undefined
        ? null
        : {
            instanceId: String(provider.instanceId),
            turnCount: Number(provider.turnCount ?? 0),
            session: orNull(provider.session, decodeProviderSession),
            thread: orNull(provider.thread, decodeThread),
          },
    origin: decodeOrigin(value.origin),
    unsentContext: typeof value.unsentContext === "string" && value.unsentContext !== "" ? value.unsentContext : null,
  };
}

export function readSession(path: string): SessionData {
  return decodeSession(JSON.parse(readFileSync(path, "utf8")), path);
}

export function writeSession(data: SessionData): string {
  const dir = sessionsDir(data.cwd);
  ensureT4Dir(data.cwd);
  mkdirSync(dir, { recursive: true });
  const path = sessionPath(data.cwd, data.id);
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, `${JSON.stringify(encodeSession(data), null, 2)}\n`, { mode: 0o600 });
  renameSync(temp, path);
  return path;
}

/**
 * Creates `.t4/` with a `.gitignore` that ignores everything in it, so chat logs (which can
 * hold secrets an agent printed) are not committed by accident. Delete that file to commit them.
 */
export function ensureT4Dir(cwd: string) {
  const dir = t4Dir(cwd);
  if (existsSync(dir)) return;
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, ".gitignore"), "# Created by T4 Code. Delete this file to commit your chat sessions.\n*\n");
}

/** Sessions in `cwd`, newest first. */
export function listSessions(cwd: string): SessionSummary[] {
  const dir = sessionsDir(cwd);
  if (!existsSync(dir)) return [];
  const summaries: SessionSummary[] = [];
  for (const name of readdirSync(dir)) {
    if (!name.endsWith(".json")) continue;
    const path = join(dir, name);
    try {
      const value = JSON.parse(readFileSync(path, "utf8"));
      if (value?.format !== SESSION_FORMAT) continue;
      summaries.push({
        id: String(value.id),
        title: String(value.title ?? "Untitled"),
        updatedAt: String(value.updatedAt),
        model: value.model,
        runCount: Array.isArray(value.runs) ? value.runs.length : 0,
        path,
        origin: decodeOrigin(value.origin),
      });
    } catch {
      // Unreadable files are not sessions; leave them alone.
    }
  }
  return summaries.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

/** The session in `cwd` that continues Copilot chat `chatId`, if there is one. */
export function findCopilotSession(cwd: string, chatId: string): SessionSummary | undefined {
  return listSessions(cwd).find((s) => s.origin?.kind === "copilot" && s.origin.chatId === chatId);
}

/** A session by id, id prefix, or the newest when `query` is undefined. */
export function findSession(cwd: string, query?: string): SessionSummary | undefined {
  const sessions = listSessions(cwd);
  if (query === undefined) return sessions[0];
  return sessions.find((s) => s.id === query) ?? sessions.find((s) => s.id.startsWith(query));
}
