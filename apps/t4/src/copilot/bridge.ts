/**
 * Reads Microsoft Copilot chats through T4's own copy of the Copilot app.
 *
 * Copilot keeps chats in Microsoft's cloud, not on disk, and has no public API for personal
 * accounts. The Windows app is a Chromium browser, so T4 starts a second instance of it with its
 * own profile (`<T4 home>/copilot/profile`) and drives it over a DevTools pipe. Windows signs that
 * profile in with the same Microsoft account as the user's own Copilot, so it sees the same chats.
 * The user's own Copilot window is never touched. Chromium refuses debugging on an app's default
 * profile, which is why T4 needs a profile of its own.
 *
 * T4 never handles the account's tokens. It reads the chat list from the page's sidebar, and a
 * chat by letting the page open it and copying the page's own response (DevTools `Fetch`).
 * Both are Copilot internals that Microsoft can change; the errors here say so.
 */
import { existsSync, mkdirSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";

import { CdpPipe, type CdpEvent } from "./cdp.ts";
import { copilotFileName, isCopilotFileHost, parseConversation, type CopilotAsset, type CopilotChat } from "./conversation.ts";
import { captureForeground, returnForeground } from "./windowFocus.ts";
import { composerExpression } from "./composer.ts";

export interface CopilotChatSummary {
  readonly id: string;
  readonly title: string;
}

export class CopilotError extends Error {}

const APP_PAGE = "/hwav2/";
const HOME_PATH = "/hwav2/home";
const CHAT_PATH = "/hwav2/chat/conversation/";
const CHAT_DATA_PATH = "/chat/conversation/";
const CHAT_LINKS = `a[href*="${CHAT_PATH}"]`;
const MAX_ATTACHMENT_BYTES = 24 * 1024 * 1024;

/** The Copilot app's own executable, or `T4_COPILOT_EXE` when set. */
export function findCopilotApp(): string | undefined {
  const fromEnv = process.env.T4_COPILOT_EXE;
  if (fromEnv) return existsSync(fromEnv) ? fromEnv : undefined;
  if (process.platform !== "win32") return undefined;
  const roots = [process.env["ProgramFiles(x86)"], process.env.ProgramFiles, process.env.LOCALAPPDATA].filter(Boolean) as string[];
  for (const root of roots) {
    const exe = join(root, "Microsoft", "Copilot", "Application", "copilotapp.exe");
    if (existsSync(exe)) return exe;
  }
  return undefined;
}

export const copilotProfileDir = (home: string) => join(home, "copilot", "profile");

export interface StartOptions {
  readonly home: string;
  /** Show the window (to sign in); otherwise it opens off screen and minimized. */
  readonly visible?: boolean;
  readonly timeoutMs?: number;
}

export class CopilotBridge {
  private capture?: { id: string; chat?: CopilotChat; status?: number };
  private appUrl: URL;
  private queue: Promise<unknown> = Promise.resolve();
  private readonly cdp: CdpPipe;
  private readonly sessionId: string;

  private constructor(cdp: CdpPipe, sessionId: string, appUrl: string) {
    this.cdp = cdp;
    this.sessionId = sessionId;
    this.appUrl = new URL(appUrl);
    cdp.on((event) => this.onEvent(event));
  }

  static async start(options: StartOptions): Promise<CopilotBridge> {
    const foreground = options.visible ? undefined : await captureForeground();
    const cdp = launchCopilot(options);
    try {
      const deadline = Date.now() + (options.timeoutMs ?? 30_000);
      const target = await waitFor(deadline, "the Copilot window to open", async () => {
        if (cdp.closed) throw closedOnStart();
        const { targetInfos } = await cdp.send("Target.getTargets");
        return (targetInfos as Array<{ targetId: string; url: string; type: string }>).find(
          (t) => t.url.includes(APP_PAGE) && (t.type === "webview" || t.type === "page"),
        );
      }).catch((error) => {
        if (error instanceof CopilotError && cdp.closed) throw error;
        throw new CopilotError(
          "Copilot did not open its chat page within 30 seconds. If T4's Copilot profile is signed out, run `t4 copilot login` once.",
        );
      });
      if (!options.visible) {
        await returnForeground(foreground, cdp.child.pid);
        await minimize(cdp, target.targetId);
      }
      const { sessionId } = await cdp.send("Target.attachToTarget", { targetId: target.targetId, flatten: true });
      const bridge = new CopilotBridge(cdp, sessionId, target.url);
      await cdp.send(
        "Fetch.enable",
        { patterns: [CHAT_DATA_PATH, CHAT_PATH].map(path => ({
          urlPattern: `${bridge.appUrl.origin}${path}*`, requestStage: "Response",
        })) },
        sessionId,
      );
      return bridge;
    } catch (error) {
      await returnForeground(foreground, cdp.child.pid);
      await cdp.close().catch(() => undefined);
      throw error;
    }
  }

  get closed(): boolean {
    return this.cdp.closed;
  }

  /** Every chat in Copilot's sidebar, newest first. */
  listChats(): Promise<CopilotChatSummary[]> {
    return this.serial(async () => {
      await this.openHome();
      let chats = await this.readSidebar();
      // The sidebar may load older chats as it scrolls.
      for (let i = 0; i < 10; i++) {
        await this.evaluate(
          `(() => { const a = document.querySelectorAll(${JSON.stringify(CHAT_LINKS)}); a[a.length - 1]?.scrollIntoView({ block: "end" }); })()`,
        );
        await sleep(800);
        const more = await this.readSidebar();
        if (more.length <= chats.length) break;
        chats = more;
      }
      return chats;
    });
  }

  /** One chat with all its messages, fresh from Copilot. */
  getChat(id: string): Promise<CopilotChat> {
    if (!/^[0-9a-f-]{8,}$/i.test(id)) return Promise.reject(new CopilotError(`"${id}" is not a Copilot chat id.`));
    return this.serial(async () => {
      const chat = await this.loadChat(id);
      return this.collectChatFiles(chat).catch(() => chat);
    });
  }

  /** Copilot turns generated media into in-page downloads after the transcript arrives. */
  private async collectChatFiles(chat: CopilotChat): Promise<CopilotChat> {
    const path = CHAT_PATH + chat.id;
    const mediaCount = chat.messages.reduce((count, message) => count + (message.mediaIds?.length ?? 0), 0);
    const needsPageFiles = chat.messages.some(message => message.assets?.some(asset => !asset.reference || asset.reference.startsWith("sandbox:")));
    const deadline = Date.now() + (mediaCount || needsPageFiles ? 6500 : 750);
    type Media = { name: string; url: string; messageId?: string; requestId?: string; user: boolean };
    let media: Media[] = [];
    do {
      const visible = await this.evaluate<Media[]>(`(() => {
        if (location.origin !== ${JSON.stringify(this.appUrl.origin)} || location.pathname !== ${JSON.stringify(path)}) return [];
        const question = '[data-testid="chatQuestion"],[data-testid="chatParticipantQuestion"]';
        const response = '[id^="chatMessageResponse-"]';
        const scope = [question, response, '[data-message-id]'].join(',');
        return [...document.querySelectorAll('a[download],a[href^="blob:"],img[src^="data:"],img[src^="blob:"],audio[src^="blob:"],video[src^="blob:"],a[href*=".microsoftpersonalcontent.com/"],a[href*="api.asm.skype.com/"]')].flatMap(el => {
          if (!el.closest(scope)) return [];
          const url = el.href || el.currentSrc || el.src;
          if (!url) return [];
          const turn = el.closest(response) || el.closest('[data-message-index]')?.querySelector(response);
          return [{
            name: el.getAttribute('download') || el.getAttribute('alt') || el.getAttribute('aria-label') ||
              (el.tagName === 'IMG' ? 'Image' : 'Copilot attachment'),
            url, user: !!el.closest(question),
            messageId: el.closest('[data-message-id]')?.getAttribute('data-message-id'),
            requestId: turn?.id.slice('chatMessageResponse-'.length)
          }];
        });
      })()`);
      media = visible ?? [];
      if (media.length >= Math.max(mediaCount, 1) || Date.now() >= deadline) break;
      await sleep(350);
    } while (true);

    const messages = await Promise.all(chat.messages.map(async (message) => {
      const assets = [...(message.assets ?? [])];
      const pool = chat.messages.filter(item => !item.step && item.role === message.role);
      const owners = pool.filter(item => item.mediaIds?.length);
      const visible = media.filter(file => {
        if ((message.role === "user") !== file.user) return false;
        if (file.messageId && pool.some(item => item.id === file.messageId)) return file.messageId === message.id;
        if (file.requestId && pool.some(item => item.requestId === file.requestId)) return file.requestId === message.requestId && !message.step;
        return !message.step && (owners.length === 1 ? owners[0] === message : pool.length === 1 && pool[0] === message);
      });
      const records = new Map(assets.map(asset => [asset.reference || asset.name, asset]));
      for (const file of visible) {
        if (!records.has(file.url)) records.set(file.url, { name: copilotFileName(file.url) ?? file.name, reference: file.url });
      }
      const saved = await Promise.all([...records.values()].map(async asset => {
        const pageLocal = /^(blob:|data:)/i.test(asset.reference) && !assets.includes(asset);
        const data = /^data:/i.test(asset.reference) && pageLocal ? asset.reference :
          await this.readChatFile(path, asset).catch(() => undefined);
        if (!data) return pageLocal ? undefined : asset;
        return { ...asset, embeddedData: data,
          reference: pageLocal ? "copilot-media:" + createHash("sha256").update(data).digest("hex") : asset.reference };
      }));
      const unique = [...new Map(saved.flatMap(asset => asset ? [[asset.embeddedData || asset.reference || asset.name, asset] as const] : [])).values()];
      if (!unique.length) {
        message.mediaIds?.forEach((id, index) => unique.push({ name: `Copilot media ${index + 1}`, reference: `ams:${id}` }));
      }
      return { ...message, assets: unique };
    }));
    return { ...chat, messages };
  }

  private async readChatFile(path: string, asset: CopilotAsset): Promise<string | undefined> {
    if (/^data:/i.test(asset.reference)) return;
    let url: URL;
    try { url = new URL(asset.reference, this.appUrl); } catch { return; }
    const pageFile = (url.protocol === "https:" || url.protocol === "blob:") && url.origin === this.appUrl.origin &&
      /^(https:\/\/|blob:|\/)/i.test(asset.reference);
    if (!pageFile && !isCopilotFileHost(url)) return;
    const inPage = await this.evaluate<string>(`(async () => {
      if (location.origin !== ${JSON.stringify(this.appUrl.origin)} || location.pathname !== ${JSON.stringify(path)}) return;
      const response = await fetch(${JSON.stringify(url.href)}, { credentials: 'include', signal: AbortSignal.timeout(4500), redirect: 'error' });
      if (!response.ok || !response.body || /(?:text\\/html|application\\/xhtml)/i.test(response.headers.get('content-type') || '')) return;
      const mime = response.headers.get('content-type')?.split(';')[0] || 'application/octet-stream';
      const reader = response.body.getReader();
      const chunks = [];
      let length = 0;
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        length += value.length;
        if (length > ${MAX_ATTACHMENT_BYTES}) { await reader.cancel(); return; }
        chunks.push(value);
      }
      if (!length) return;
      return await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result);
        reader.onerror = reject;
        reader.readAsDataURL(new Blob(chunks, { type: mime }));
      });
    })()`).catch(() => undefined);
    return inPage ?? (isCopilotFileHost(url) ? await this.readBrowserFile(path, url, asset) : undefined);
  }

  /** Cross-origin Copilot files can require the browser's session to download them. */
  private async readBrowserFile(path: string, url: URL, asset: CopilotAsset): Promise<string | undefined> {
    const { frameTree } = await this.cdp.send("Page.getFrameTree", {}, this.sessionId);
    const frame = frameTree?.frame;
    if (!frame?.id || new URL(frame.url).pathname !== path || new URL(frame.url).origin !== this.appUrl.origin) return;
    const { resource } = await this.cdp.send("Network.loadNetworkResource", {
      frameId: frame.id, url: url.href, options: { disableCache: false, includeCredentials: true },
    }, this.sessionId);
    if (!resource?.stream) return;
    const handle = resource.stream;
    try {
      if (!resource.success || resource.httpStatusCode !== 200) return;
      const headers = Object.fromEntries(Object.entries(resource.headers ?? {}).map(([name, value]) => [name.toLowerCase(), String(value)]));
      const mime = (headers["content-type"] ?? asset.mediaType ?? "application/octet-stream").split(";")[0]!.trim();
      if (/^(text\/html|application\/xhtml|application\/(?:problem\+)?json)$/i.test(mime) &&
          !/\.(?:html?|json)$/i.test(asset.name)) return;
      if (Number(headers["content-length"]) > MAX_ATTACHMENT_BYTES) return;
      const buffers: Buffer[] = [];
      let length = 0;
      for (;;) {
        const part = await this.cdp.send("IO.read", { handle, size: 256 * 1024 }, this.sessionId);
        const bytes = Buffer.from(part.data ?? "", part.base64Encoded ? "base64" : "utf8");
        length += bytes.length;
        if (length > MAX_ATTACHMENT_BYTES) return;
        buffers.push(bytes);
        if (part.eof) break;
      }
      // A successful sign-in page or file preview must not be saved in place of the attachment.
      const bytes = Buffer.concat(buffers);
      if (!length || (/\.pdf$/i.test(asset.name) && !bytes.subarray(0, 1024).includes(Buffer.from("%PDF-")))) return;
      return `data:${mime};base64,${bytes.toString("base64")}`;
    } finally {
      await this.cdp.send("IO.close", { handle }, this.sessionId).catch(() => undefined);
    }
  }

  private async loadChat(id: string): Promise<CopilotChat> {
    const path = CHAT_PATH + id;
    const capture: NonNullable<CopilotBridge["capture"]> = { id };
    this.capture = capture;
    try {
      const link = await this.evaluate<{ href: string; clicked: boolean }>(`(() => {
        const a = [...document.querySelectorAll(${JSON.stringify(CHAT_LINKS)})]
          .find(a => a.origin === location.origin && a.pathname === ${JSON.stringify(path)});
        if (!a) return;
        const clicked = location.pathname !== a.pathname;
        if (clicked) a.click();
        return { href: a.href, clicked };
      })()`);
      const url = new URL(path, this.appUrl);
      url.search = this.appUrl.search;
      const href = link && new URL(link.href);
      if (href?.origin === url.origin && href.pathname === path) url.search = href.search;
      // A real document navigation also covers already-open and memory-cached chats.
      const reloadAt = Date.now() + (link?.clicked ? 4500 : 0);
      let reloaded = false;
      return await waitFor(Date.now() + 30_000, "Copilot to return the selected conversation", async () => {
        if (this.cdp.closed) throw new CopilotError("T4’s Copilot window closed while loading the chat.");
        if (capture.chat) return capture.chat;
        if (capture.status === 401 || capture.status === 403) throw new CopilotError("Copilot denied access to this chat. Use `t4 copilot login` to check the signed-in account.");
        if (!reloaded && Date.now() >= reloadAt) {
          const nav = await this.cdp.send("Page.navigate", { url: url.href }, this.sessionId);
          if (nav.errorText) throw new CopilotError(`Copilot could not open the selected chat (${nav.errorText}).`);
          reloaded = true;
        }
      });
    } finally {
      this.capture = undefined;
    }
  }

  /** Post once through the composer of the selected chat. A pull reconciles the remote ID. */
  sendMessage(id: string, text: string): Promise<void> {
    if (!/^[0-9a-f-]{8,}$/i.test(id) || !text.trim()) return Promise.reject(new CopilotError("Choose a linked chat and enter a message."));
    return this.serial(async () => {
      const chat = await this.loadChat(id);
      if (chat.id !== id) throw new CopilotError("Copilot opened a different conversation.");
      const url = new URL(CHAT_PATH + id, this.appUrl);
      await waitFor(Date.now() + 10000, "the linked Copilot composer", async () => {
        const state = await this.evaluate(composerExpression(url, "focus", text));
        if (state === "has-draft") throw new CopilotError("Copilot’s composer already contains a draft. Clear it before sending from T4.");
        return state === true || undefined;
      });
      await this.cdp.send("Input.insertText", { text }, this.sessionId);
      await waitFor(Date.now() + 8000, "Copilot to enable Send for your draft", async () =>
        (await this.evaluate(composerExpression(url, "ready", text))) === true || undefined);
      const clicked = await this.evaluate(composerExpression(url, "send", text));
      if (!clicked) throw new CopilotError("Copilot did not accept the message. Check the linked chat before trying again.");
      await waitFor(Date.now() + 6000, "Copilot to accept the reply", async () =>
        (await this.evaluate(composerExpression(url, "accepted", text))) === true || undefined).catch(() => {
          throw new CopilotError("T4 could not confirm whether Copilot received the reply. Press Ctrl+R to check before sending it again.");
        });
    });
  }

  close(): Promise<void> {
    return this.cdp.close();
  }

  /* ---------------------------------------------------------------- */

  private onEvent(event: CdpEvent) {
    if (event.method === "Target.detachedFromTarget" && event.params.sessionId === this.sessionId) {
      void this.cdp.close();
      return;
    }
    if (event.method !== "Fetch.requestPaused" || event.sessionId !== this.sessionId) return;
    const { requestId, request, responseStatusCode, resourceType } = event.params;
    const capture = this.capture;
    const url = new URL(request.url);
    void (async () => {
      try {
        if (!capture || request.method !== "GET" || url.origin !== this.appUrl.origin ||
            (url.pathname !== CHAT_DATA_PATH + capture.id && url.pathname !== CHAT_PATH + capture.id)) return;
        if (responseStatusCode < 200 || responseStatusCode >= 300) {
          capture.status = responseStatusCode;
          return;
        }
        if (resourceType === "Document") return; // Let the router hydrate its page.
        const result = await this.cdp.send("Fetch.getResponseBody", { requestId }, this.sessionId);
        const body = result.base64Encoded ? Buffer.from(result.body, "base64").toString("utf8") : String(result.body ?? "");
        // A redirect, prefetch or shell can precede the actual transcript on the same URL.
        const chat = parseConversation(capture.id, body);
        if (chat.id === capture.id) capture.chat = chat;
      } catch {
        // The page asked again or went away; nothing to copy.
      } finally {
        await this.cdp.send("Fetch.continueRequest", { requestId }, this.sessionId).catch(() => undefined);
      }
    })();
  }

  /** Loads Copilot's home page from scratch and waits until the sidebar has chats or says why not. */
  private async openHome() {
    const url = new URL(HOME_PATH, this.appUrl);
    url.search = this.appUrl.search;
    await this.cdp.send("Page.navigate", { url: url.toString() }, this.sessionId);
    const deadline = Date.now() + 30_000;
    await sleep(500);
    const state = await waitFor(deadline, "Copilot to load", async () => {
      if (this.cdp.closed) throw new CopilotError("T4's Copilot window closed.");
      const value = await this.evaluate<{ ready: boolean; links: number; signedOut: boolean; path: string }>(
        `({ ready: document.readyState === "complete", links: document.querySelectorAll(${JSON.stringify(CHAT_LINKS)}).length,
            signedOut: /[?&]isSignedOut=true/i.test(location.search) || !!document.querySelector('[data-testid*="sign-in" i], a[href*="login.live.com"]'),
            path: location.pathname })`,
      );
      if (value === undefined || !value.ready) return undefined;
      if (value.links > 0 || value.signedOut) return value;
      return undefined;
    }).catch((error) => {
      // No chats after 30 seconds is an empty sidebar; a closed window is not.
      if (this.cdp.closed) throw error;
      return undefined;
    });
    if (state?.signedOut) {
      throw new CopilotError("T4's Copilot profile is not signed in. Run `t4 copilot login` once and sign in there.");
    }
  }

  private async readSidebar(): Promise<CopilotChatSummary[]> {
    const rows = await this.evaluate<Array<{ href: string; label: string; text: string }>>(
      `[...document.querySelectorAll(${JSON.stringify(CHAT_LINKS)})].map((a) => ({ href: a.getAttribute("href") || "", label: a.getAttribute("aria-label") || "", text: a.innerText || "" }))`,
    );
    const seen = new Set<string>();
    const chats: CopilotChatSummary[] = [];
    for (const row of rows ?? []) {
      const id = row.href.split("?")[0]!.split("/").pop() ?? "";
      if (id === "" || seen.has(id)) continue;
      seen.add(id);
      const title = (row.label.trim() || row.text.split("\n")[0]!.trim() || "Untitled chat").replace(/\s+/g, " ");
      chats.push({ id, title });
    }
    return chats;
  }

  private async evaluate<T = unknown>(expression: string): Promise<T | undefined> {
    const result = await this.cdp.send(
      "Runtime.evaluate",
      { expression, awaitPromise: true, returnByValue: true },
      this.sessionId,
    );
    return result.result?.value as T | undefined;
  }

  /** One page, one thing at a time. */
  private serial<T>(task: () => Promise<T>): Promise<T> {
    const next = this.queue.then(task, task);
    this.queue = next.catch(() => undefined);
    return next;
  }
}

/** Starts T4's copy of the Copilot app on its own profile, with a debugging pipe. */
function launchCopilot(options: StartOptions): CdpPipe {
  const exe = findCopilotApp();
  if (exe === undefined) {
    throw new CopilotError(
      process.platform === "win32"
        ? "The Microsoft Copilot app is not installed (or set T4_COPILOT_EXE to copilotapp.exe)."
        : "Copilot chats can only be read on Windows, through the Microsoft Copilot app.",
    );
  }
  const profile = copilotProfileDir(options.home);
  mkdirSync(profile, { recursive: true });
  return CdpPipe.launch(exe, [
    `--user-data-dir=${profile}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--window-size=1400,900",
    // Keep the page working while its window is minimized or covered.
    "--disable-background-timer-throttling",
    "--disable-renderer-backgrounding",
    "--disable-backgrounding-occluded-windows",
    ...(options.visible ? [] : ["--window-position=-32000,-32000"]),
  ]);
}

/** A second instance on the same profile hands over to the first and exits. */
const closedOnStart = () =>
  new CopilotError(
    "T4's Copilot window closed as it started. If another T4 is reading Copilot chats right now, try again when it is done.",
  );

/**
 * Shows T4's Copilot window, whatever page it opens on, so the user can sign in to it.
 * Resolves once the window is up; `close` ends it.
 */
export async function openCopilotWindow(home: string): Promise<{ close: () => Promise<void> }> {
  const cdp = launchCopilot({ home, visible: true });
  await waitFor(Date.now() + 30_000, "the Copilot window to open", async () => {
    if (cdp.closed) throw closedOnStart();
    return (await cdp.send("Browser.getVersion")).product as string | undefined;
  }).catch(async (error) => {
    await cdp.close().catch(() => undefined);
    throw error;
  });
  return { close: () => cdp.close() };
}

async function minimize(cdp: CdpPipe, targetId: string) {
  try {
    const { windowId } = await cdp.send("Browser.getWindowForTarget", { targetId });
    await cdp.send("Browser.setWindowBounds", { windowId, bounds: { windowState: "minimized" } });
  } catch {
    // Off screen is hidden enough.
  }
}

/** Polls `check` until it returns a value. A CopilotError from it ends the wait; other errors retry. */
async function waitFor<T>(deadline: number, what: string, check: () => Promise<T | undefined>): Promise<T> {
  for (;;) {
    const value = await check().catch((error) => {
      if (error instanceof CopilotError) throw error;
      return undefined;
    });
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new CopilotError(`Timed out waiting for ${what}.`);
    await sleep(400);
  }
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
