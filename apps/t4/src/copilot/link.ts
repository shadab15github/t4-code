/**
 * Continuing Microsoft Copilot chats in T4.
 *
 * A Copilot chat becomes a T4 session in the folder T4 runs in: its messages are copied in as
 * turn items and `origin` records which chat it continues. The TUI posts replies through the
 * linked Copilot composer unless the user chooses a T4 model. Opening the same chat or requesting
 * a refresh copies new Copilot messages. Resuming a saved session reads its local transcript.
 */
import type { ModelSelection, ProviderInteractionMode, RuntimeMode } from "@t3tools/contracts";

import type { Engine } from "../engine/engine.ts";
import { Session } from "../engine/session.ts";
import { findCopilotSession, readSession } from "../store/sessionFile.ts";
import { CopilotBridge, type CopilotChatSummary } from "./bridge.ts";
import type { CopilotChat } from "./conversation.ts";

/** The bridge for one run of T4: started the first time it is needed, closed when T4 exits. */
export class CopilotLink {
  private readonly home: string;
  private starting: Promise<CopilotBridge> | undefined;

  constructor(home: string) {
    this.home = home;
  }

  async bridge(): Promise<CopilotBridge> {
    if (this.starting !== undefined) {
      const bridge = await this.starting.catch(() => undefined);
      if (bridge !== undefined && !bridge.closed) return bridge;
    }
    this.starting = CopilotBridge.start({ home: this.home });
    this.starting.catch(() => {
      this.starting = undefined;
    });
    return this.starting;
  }

  async listChats(): Promise<CopilotChatSummary[]> {
    return (await this.bridge()).listChats();
  }

  async getChat(chatId: string): Promise<CopilotChat> {
    return (await this.bridge()).getChat(chatId);
  }

  async close(): Promise<void> {
    const starting = this.starting;
    this.starting = undefined;
    const bridge = await starting?.catch(() => undefined);
    await bridge?.close().catch(() => undefined);
  }
}

export interface OpenCopilotChatInput {
  readonly cwd: string;
  readonly chatId: string;
  readonly model: ModelSelection;
  readonly runtimeMode: RuntimeMode;
  readonly interactionMode: ProviderInteractionMode;
}

export interface OpenedCopilotChat {
  readonly session: Session;
  readonly chat?: CopilotChat;
  readonly refreshError?: string;
  /** Messages copied in now. */
  readonly added: number;
  /** False when the folder already had a session for this chat. */
  readonly created: boolean;
}

/** The session in `cwd` that continues the chat, brought up to date, or a new one. */
export async function openCopilotChat(engine: Engine, link: CopilotLink, input: OpenCopilotChatInput): Promise<OpenedCopilotChat> {
  const existing = findCopilotSession(input.cwd, input.chatId);
  let chat: CopilotChat;
  try {
    chat = await link.getChat(input.chatId);
  } catch (error) {
    if (!existing) throw error;
    const data = readSession(existing.path);
    if (!data.origin?.messageIds.length) throw error;
    return { session: Session.load(engine, data), created: false, added: 0,
      refreshError: error instanceof Error ? error.message : String(error) };
  }
  const session = existing
    ? Session.load(engine, readSession(existing.path))
    : Session.create(engine, {
        cwd: input.cwd,
        model: input.model,
        runtimeMode: input.runtimeMode,
        interactionMode: input.interactionMode,
        title: chat.title,
        origin: { kind: "copilot", chatId: input.chatId, messageIds: [], syncedAt: "" },
      });
  const added = session.importMessages(chat.messages);
  return { session, chat, added, created: existing === undefined };
}

/** Copies over what was said in Copilot since the session last looked. */
export async function syncCopilotSession(link: CopilotLink, session: Session): Promise<number> {
  const origin = session.data.origin;
  if (origin?.kind !== "copilot") return 0;
  const chat = await link.getChat(origin.chatId);
  return session.importMessages(chat.messages);
}

/**
 * A chat named on the command line: its number in `t4 copilot`'s list, its id, the start of
 * its id, or words from its title.
 */
export function matchCopilotChat(chats: ReadonlyArray<CopilotChatSummary>, query: string): CopilotChatSummary | undefined {
  const q = query.trim().toLowerCase();
  if (/^\d{1,3}$/.test(q)) return chats[Number(q) - 1];
  return (
    chats.find((c) => c.id.toLowerCase() === q) ??
    chats.find((c) => c.id.toLowerCase().startsWith(q)) ??
    chats.find((c) => c.title.toLowerCase().includes(q))
  );
}
