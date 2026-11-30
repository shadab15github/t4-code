/**
 * Copilot's chat format.
 *
 * Opening a chat in the Copilot app fetches `/chat/conversation/<id>` (older builds use
 * `/hwav2/chat/conversation/<id>`). The response is newline-delimited JSON with a conversation
 * record and an optional `{"isLastPage": …}` marker. The record has `chatName`, `createTimeUtc`, `updateTimeUtc`
 * (epoch milliseconds) and `messages`, each with `author` ("user" or "bot"), `text` (Markdown),
 * `messageId` and `createdAt`. Bot messages that carry a `messageType` are Copilot's own steps
 * (search queries and progress notes), recorded separately from its answers.
 */
import { createHash } from "node:crypto";

export interface CopilotAsset {
  name: string;
  reference: string;
  mediaType?: string;
  sizeBytes?: number;
  embeddedData?: string;
}

export interface CopilotSource {
  url: string;
  title?: string;
  snippet?: string;
  citationIds?: string[];
}

export const fileMarker = /<File>\s*([^<>\r\n]+?)\s*<\/File>/gi;
export const citationMarker = /\uE200cite\uE202([\w\uE202]+)\uE201|�cite�([\w�]+)�|\[\^(\d+)\^\]/g;
const citationId = /^turn\d+(?:search|view|news|file|image)\d+$/i;

export function citationKeys(marker: RegExpMatchArray): string[] {
  return (marker[1] ?? marker[2] ?? marker[3] ?? "").split(/[\uE202�]/);
}

/** Older saved sessions have numbered references and the same inline markers as the live chat. */
export function indexCitations(text: string, sources: ReadonlyArray<CopilotSource>): Map<string, CopilotSource> {
  const index = new Map<string, CopilotSource>();
  for (const source of sources) {
    for (const id of source.citationIds ?? []) index.set(id, source);
    if (/^\d+$/.test(source.title ?? "")) index.set(source.title!, source);
  }
  const keys = [...new Set([...text.matchAll(citationMarker)].flatMap(citationKeys).filter(key => citationId.test(key)))];
  const numbered = [...index].filter(([key]) => /^\d+$/.test(key)).sort(([a], [b]) => Number(a) - Number(b));
  // Copilot numbers these in first-appearance order. Leave incomplete or ambiguous sets unlinked.
  if (keys.length === numbered.length && numbered.every(([key], i) => Number(key) === i + 1) &&
      keys.every((key, i) => !index.has(key) || index.get(key)?.url === numbered[i]?.[1].url)) {
    keys.forEach((key, i) => index.set(key, numbered[i]![1]));
  }
  return index;
}

export function copilotFileName(reference: string): string | undefined {
  if (!/^(https?:|sandbox:)/i.test(reference)) return;
  try {
    const name = decodeURIComponent(new URL(reference).pathname.split("/").at(-1)!);
    return /\.[a-z0-9]{2,8}$/i.test(name) ? name : undefined;
  } catch { return undefined; }
}

export function fileMentions(text: string, sources: ReadonlyArray<CopilotSource>): CopilotAsset[] {
  return [...text.matchAll(fileMarker)].map(match => {
    const name = match[1]!.trim();
    const source = sources.find(source => copilotFileName(source.url)?.toLowerCase() === name.toLowerCase());
    return { name, reference: source?.url ?? "" };
  });
}

export function isCopilotFileHost(url: URL): boolean {
  return url.protocol === "https:" && !url.username && !url.password && !url.port &&
    (/(^|\.)(microsoftpersonalcontent\.com|sharepoint\.com|1drv\.com)$/i.test(url.hostname) ||
      /^(onedrive\.live\.com|api\.asm\.skype\.com)$/i.test(url.hostname));
}

export interface CopilotMessage {
  readonly assets?: CopilotAsset[];
  readonly requestId?: string;
  readonly mediaIds?: string[];
  readonly step?: string;
  readonly searchQueries?: string[];
  readonly sources?: CopilotSource[];
  readonly id: string;
  readonly role: "user" | "assistant";
  readonly text: string;
  readonly createdAt: string;
}

export interface CopilotChat {
  readonly id: string;
  readonly title: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly messages: ReadonlyArray<CopilotMessage>;
  /** False when Copilot said older messages exist that it did not send. */
  readonly complete: boolean;
}

export class CopilotFormatError extends Error {}

export function parseConversation(id: string, body: string): CopilotChat {
  let conversation: Record<string, any> | undefined;
  const raw: Array<Record<string, any>> = [];
  let complete = true;
  function collect(value: unknown) {
    if (Array.isArray(value)) { value.forEach(collect); return; }
    if (!value || typeof value !== "object") return;
    const object = value as Record<string, any>;
    if (object.conversationId && object.conversationId !== id) return;
    if (object.isLastPage === false) complete = false;
    if (Array.isArray(object.messages)) {
      conversation ??= object;
      for (const message of object.messages) {
        if (message && typeof message === "object") raw.push(message);
      }
      return;
    }
    for (const key of ["conversation", "data", "result", "payload", "value"]) collect(object[key]);
  }
  try {
    collect(JSON.parse(body));
  } catch {
    for (const line of body.split(/[\n\x1e]/)) {
      const record = line.trim().replace(/^data:\s*/, "");
      if (!record.startsWith("{") && !record.startsWith("[")) continue;
      try { collect(JSON.parse(record)); } catch { /* A stream may contain non-JSON events. */ }
    }
  }
  if (conversation === undefined) {
    throw new CopilotFormatError(
      "Copilot sent this chat in a shape T4 does not recognise (no message list). Copilot may have changed its format.",
    );
  }

  const seen = new Map<string, number>();
  const messages: CopilotMessage[] = [];
  for (const message of raw) {
    const author = message.author?.role ?? message.author ?? message.role;
    const tool = author === "tool" || author === "api_tool";
    const role = author === "user" ? "user" : author === "bot" || author === "assistant" || tool ? "assistant" : undefined;
    if (!role) continue;
    const plainText = typeof message.text === "string" ? message.text.trim() : "";
    // Some saved answers carry their entire Markdown body in an Adaptive Card.
    const bodyText = plainText || (role === "assistant" ? cardText(message.adaptiveCards) : "");
    const sources = messageSources(message);
    const assets = messageAssets(message, bodyText, sources);
    const searchQueries = Array.isArray(message.searchQueries) ? message.searchQueries.flatMap((entry: any) => {
      const query = typeof entry === "string" ? entry : entry?.query ?? entry?.text ?? entry?.searchQuery;
      return typeof query === "string" && query.trim() ? [query.trim()] : [];
    }) : [];
    if (tool && (message.messageType === "Context" || (!bodyText && !assets.length && !sources.length && !searchQueries.length))) continue;
    const search = role === "assistant" && (searchQueries.length > 0 || /^(websearch|searchresults)$/i.test(message.contentType ?? message.messageType ?? ""));
    const step = search ? "Web search" : role === "assistant" && typeof message.messageType === "string" &&
      message.messageType !== "Chat" && message.messageType !== "Context" ? message.messageType :
      tool ? "Tool" : undefined;
    const mediaIds = Array.isArray(message.amsReferences) ? message.amsReferences.filter((ref: unknown) => typeof ref === "string") : [];
    const text = bodyText.trim();
    if (!text && !assets.length && !mediaIds.length && !step && !sources.length) continue;
    const fingerprint = createHash("sha256").update(JSON.stringify([role, step, text, message.createdAt, assets])).digest("hex");
    const messageId = String(message.messageId ?? message.storageMessageId ?? fingerprint);
    const prior = seen.get(messageId);
    const previous = prior === undefined ? undefined : messages[prior];
    const item: CopilotMessage = { id: messageId, role, text: text || previous?.text || "", step: step ?? previous?.step,
      assets: [...(previous?.assets ?? []), ...assets], mediaIds: [...new Set([...(previous?.mediaIds ?? []), ...mediaIds])],
      sources: [...new Map([...(previous?.sources ?? []), ...sources].map(source => [source.url, source])).values()],
      searchQueries: [...new Set([...(previous?.searchQueries ?? []), ...searchQueries])],
      requestId: typeof message.requestId === "string" ? message.requestId : undefined,
      createdAt: isoOr(message.createdAt ?? message.timestamp, previous?.createdAt ?? "") };
    if (prior === undefined) {
      seen.set(messageId, messages.length);
      messages.push(item);
    } else messages[prior] = item;
  }
  messages.sort((a, b) => (a.createdAt && b.createdAt ? a.createdAt.localeCompare(b.createdAt) : 0));
  // The search event provides queries. The answer in that turn provides its citations.
  const searches: number[] = [];
  for (const [index, message] of messages.entries()) {
    if (message.role === "user") searches.length = 0;
    if (message.step === "Web search") searches.push(index);
    if (!message.step && message.sources?.length) {
      const matching = searches.filter(i => message.requestId && messages[i]?.requestId === message.requestId);
      for (const i of matching.length ? matching : searches.slice(-1)) {
        const search = messages[i]!;
        const sources = [...new Map([...(search.sources ?? []), ...message.sources].map(source => [source.url, source])).values()];
        messages[i] = { ...search, sources };
      }
    }
  }
  if (raw.length && !messages.length) throw new CopilotFormatError("The conversation response contained no readable messages.");

  const firstUser = messages.find((m) => m.role === "user")?.text.split("\n")[0]?.trim();
  const createdAt = isoOr(conversation.createTimeUtc, messages[0]?.createdAt || new Date(0).toISOString());
  return {
    id: String(conversation.conversationId ?? id),
    title: String(conversation.chatName ?? "").trim() || firstUser || "Copilot chat",
    createdAt,
    updatedAt: isoOr(conversation.updateTimeUtc, messages.at(-1)?.createdAt || createdAt),
    messages,
    complete,
  };
}

function messageSources(message: Record<string, any>): CopilotSource[] {
  const found = new Map<string, CopilotSource>();
  function add(value: any, label?: string) {
    const rawUrl = typeof value === "string" ? value : value?.targetLink ?? value?.seeMoreUrl ?? value?.url ?? value?.link;
    if (typeof rawUrl !== "string" || !/^https?:\/\//i.test(rawUrl)) return;
    let url: URL;
    try { url = new URL(rawUrl); } catch { return; }
    if (url.username || url.password) return;
    const previous = found.get(url.href);
    const name = value?.title ?? value?.providerDisplayName ?? value?.displayData?.title ?? previous?.title ?? label;
    const title = typeof name === "string" && name.trim() ? name.trim() : undefined;
    const snippet = typeof value?.snippet === "string" ? value.snippet : previous?.snippet;
    const ids = [label, value?.id, value?.referenceId, value?.citationId, value?.citationIndex, value?.citationNumber]
      .map(id => String(id ?? "")).filter(id => /^\d+$/.test(id) || citationId.test(id));
    const citationIds = [...new Set([...(previous?.citationIds ?? []), ...ids])];
    found.set(url.href, { url: url.href, title, snippet, citationIds: citationIds.length ? citationIds : undefined });
  }
  for (const [label, value] of Object.entries(message.references ?? {})) add(value, label.replace(/-[a-f\d]{6,}$/i, ""));
  for (const entry of Array.isArray(message.sourceAttributions) ? message.sourceAttributions : []) add(entry);
  for (const entry of Array.isArray(message.searchResults) ? message.searchResults : []) add(entry);
  return [...found.values()];
}

function cardText(value: unknown): string {
  if (Array.isArray(value)) return value.map(cardText).filter(Boolean).join("\n\n");
  if (!value || typeof value !== "object") return "";
  const node = value as Record<string, unknown>;
  if (node.type === "TextBlock" || node.type === "TextRun") {
    return typeof node.text === "string" ? node.text.trim() : "";
  }
  if (node.type === "RichTextBlock" && Array.isArray(node.inlines)) {
    return node.inlines.map(inline =>
      inline?.type === "TextRun" && typeof inline.text === "string" ? inline.text : "",
    ).join("").trim();
  }
  return cardText(node.body ?? node.items ?? node.columns);
}

function messageAssets(message: Record<string, any>, text: string, sources: ReadonlyArray<CopilotSource>): CopilotAsset[] {
  const found = new Map<string, CopilotAsset>();
  const string = (...values: unknown[]) => values.find((value): value is string => typeof value === "string" && value.trim() !== "");
  function collect(value: unknown, depth = 0) {
    if (!value || depth > 5) return;
    if (Array.isArray(value)) { value.forEach(item => collect(item, depth + 1)); return; }
    if (typeof value === "string") {
      if (/^(https?:|data:|sandbox:)/i.test(value)) collect({ url: value }, depth + 1);
      return;
    }
    if (typeof value !== "object") return;
    const file = value as Record<string, any>;
    const mediaType = string(file.contentType, file.mimeType, file.mediaType);
    const base64 = string(file.base64, file.contentBase64);
    const embedded = base64 && (/^data:/i.test(base64) ? base64 : `data:${mediaType || "application/octet-stream"};base64,${base64}`);
    const reference = string(file.dataUrl, embedded, file.downloadUrl, file.contentUrl, file.imageUrl, file.src, file.url, file.fileId, file.id);
    const name = string(file.fileName, file.filename, file.name, file.displayName, file.altText, reference && copilotFileName(reference));
    for (const key of ["file", "image", "attachment", "files", "images", "attachments", "items", "fileInfo"]) {
      collect(file[key], depth + 1);
    }
    if (!name && !reference) return;
    found.set(JSON.stringify([name, reference]), {
      name: name || (file.type === "Image" ? "Image" : "Copilot attachment"),
      reference: reference ?? "", mediaType,
      sizeBytes: typeof file.sizeBytes === "number" ? file.sizeBytes : typeof file.size === "number" ? file.size : undefined,
    });
  }
  function card(node: any) {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) { node.forEach(card); return; }
    if (node.type === "Image" || node.type === "File") collect(node);
    for (const key of ["body", "items", "columns", "images"]) card(node[key]);
  }
  for (const key of ["attachments", "files", "uploadedFiles", "uploadedDocuments", "images", "imagesData",
    "imageAttachments", "fileAttachments", "attachedFiles", "messageAttachments"]) collect(message[key]);
  card(message.adaptiveCards);
  if (typeof message.imageUrl === "string") collect({ type: "Image", url: message.imageUrl });
  for (const link of text.matchAll(/\[([^\]\r\n]+)\]\(<?(sandbox:\/[^\s)>]+)>?\)/gi)) {
    collect({ name: copilotFileName(link[2]!) ?? link[1], url: link[2] });
  }
  for (const { name, reference } of fileMentions(text, sources)) {
    // A file mentioned inline can have its descriptor in the answer's references rather than in attachments.
    const existing = [...found].find(([, asset]) => asset.name.toLowerCase() === name.toLowerCase());
    if (!existing || (!existing[1].reference && reference)) {
      if (existing) found.delete(existing[0]);
      collect({ name, url: reference });
    }
  }
  return [...found.values()];
}

function isoOr(value: unknown, fallback: string): string {
  if (typeof value === "number" && Number.isFinite(value)) return new Date(value).toISOString();
  if (typeof value === "string" && !Number.isNaN(Date.parse(value))) return new Date(value).toISOString();
  return fallback;
}
