/**
 * Exercises the Copilot import without a provider: fake messages through Session.importMessages
 * and the session file, then (with --live) a real chat through T4's Copilot window.
 *
 *   bun src/experiments/copilot-import.ts <empty folder> <T4 home> [--live]
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { indexCitations, parseConversation } from "../copilot/conversation.ts";
import { CopilotLink, openCopilotChat, syncCopilotSession } from "../copilot/link.ts";
import type { Engine } from "../engine/engine.ts";
import { Session } from "../engine/session.ts";
import { readSession, sessionPath } from "../store/sessionFile.ts";

const [cwd, home, live] = process.argv.slice(2);
if (!cwd || !home) throw new Error("usage: copilot-import.ts <folder> <home> [--live]");
// Importing never touches the engine; only turns do.
const engine = {} as Engine;
const model = { instanceId: "claudeAgent", model: "claude-sonnet-5-5" } as never;
const check = (ok: boolean, what: string) => {
  if (!ok) throw new Error(what);
  console.log("ok   " + what);
};

const session = Session.create(engine, {
  cwd, model, runtimeMode: "full-access", interactionMode: "default", title: "Fake chat",
  origin: { kind: "copilot", chatId: "00000000-fake", messageIds: [], syncedAt: "" },
});
const t = (m: number) => new Date(Date.UTC(2026, 10, 25, 10, m)).toISOString();
const added = session.importMessages([
  { id: "m1", role: "user", text: "What is a monad?", createdAt: t(0) },
  { id: "m2", role: "assistant", text: "A **monad** is…", createdAt: t(1) },
  { id: "m3", role: "user", text: "Show one in TypeScript", createdAt: t(2) },
  { id: "m4", role: "assistant", text: "```ts\nconst x = 1\n```", createdAt: t(3) },
]);
check(added === 4, `imported 4 fake messages (got ${added})`);
check(session.data.runs.length === 2 && session.data.runs.every((r) => r.status === "completed"), "two completed runs");
const again = session.importMessages([{ id: "m1", role: "user", text: "What is a monad?", createdAt: t(0) }]);
check(again === 0, "a repeated message is skipped");
session.flush();
const reread = readSession(sessionPath(cwd, session.id));
check(reread.items.length === 4, `session file decodes all 4 items (got ${reread.items.length})`);
check(reread.origin?.chatId === "00000000-fake" && reread.origin.messageIds.length === 4, "origin survives the file");
check(reread.title === "Fake chat", "title is the Copilot chat name");

// The first T4 turn hands the whole transcript to the provider.
(session as any).data.items.push({ ...(reread.items[0] as object), id: "item:now", text: "Now in Rust", messageId: "now" });
const handoff: string = (session as any).handoffContext();
check(handoff.startsWith("This conversation started in Microsoft Copilot"), "handoff names Copilot");
check(handoff.includes("Copilot: A **monad**") && handoff.includes("User: Show one") && !handoff.includes("Now in Rust"), "handoff has the transcript, not the new message");
(session as any).data.items.pop();

// Once a provider has its own conversation, later Copilot messages wait in unsentContext.
(session as any).data.provider = { instanceId: "claudeAgent", session: null, thread: null, turnCount: 1 };
session.importMessages([{ id: "m5", role: "user", text: "And in Go?", createdAt: t(9) }]);
check(session.data.unsentContext?.includes("User: And in Go?") === true, "new Copilot messages wait for the provider");
session.flush();
check(readSession(sessionPath(cwd, session.id)).unsentContext !== null, "unsent context survives the file");

// A repeat pull can add attachment information to an already imported turn.
const remote = parseConversation("00000000-fake", JSON.stringify({ messages: [
  { author: "user", messageId: "m1", text: "What is a monad?", files: [{ fileName: "spec.docx", fileId: "doc-1" }] },
  { author: "bot", messageId: "step", messageType: "Progress", text: "Read the document" },
  { author: "user", messageId: "photo", attachments: [{ name: "photo.png", contentUrl: "data:image/png;base64,YQ==" }] },
] }));
session.importMessages(remote.messages);
check(session.importMessages(remote.messages) === 0, "repeated refresh is idempotent");
const source = join(cwd, "local.txt");
writeFileSync(source, "attachment test");
session.attach(source);
const restored = readSession(sessionPath(cwd, session.id));
check(restored.assets.length === 3, "document, photo and local file records survive a reload");
check(restored.assets.some(a => a.reference === "data:image/png;base64,YQ=="), "embedded image data survives a reload");
const local = restored.assets.find(a => a.source === "local")!;
check(readFileSync(join(cwd, local.reference), "utf8") === "attachment test", "saved local attachment contains the original bytes");
check(restored.items.some(item => item.type === "dynamic_tool" && item.output === "Read the document"), "reported progress survives schema encoding");

const cardChat = parseConversation("card-chat", [
  JSON.stringify({ __shell: {} }),
  JSON.stringify({ conversationId: "card-chat", messages: [
    { author: "user", messageId: "question", text: "Show the result" },
    { author: "bot", messageId: "answer", adaptiveCards: [{ type: "AdaptiveCard", body: [
      { type: "TextBlock", text: "Here is the **result**." },
    ] }] },
  ] }),
  JSON.stringify({ isLastPage: false }),
].join("\n"));
check(cardChat.messages[1]?.text === "Here is the **result**." && !cardChat.messages[1]?.step,
  "a card-only answer imports as an assistant reply");
check(!cardChat.complete, "a partial history retains its pagination marker");

const report = parseConversation("00000000-fake", JSON.stringify({ messages: [
  { author: "bot", messageId: "file-answer", text: "See <File>paper.pdf</File>. \uE200cite\uE202turn3search8\uE201",
    references: { "1": { url: "https://files.microsoftpersonalcontent.com/paper.pdf" } } },
] })).messages[0]!;
const file = report.assets?.[0];
check(file?.name === "paper.pdf" && file.reference.endsWith("/paper.pdf"), "inline file mention is attached to the reply");
check(indexCitations(report.text, report.sources ?? []).get("turn3search8")?.url === file?.reference,
  "the inline marker uses the reference for that file");
const pdf = Buffer.from("%PDF-1.4\nT4 test");
session.importMessages([{ ...report, assets: [{ ...file!, embeddedData: `data:application/pdf;base64,${pdf.toString("base64")}` }] }]);
const persistedReport = readSession(sessionPath(cwd, session.id));
const savedPdf = persistedReport.assets.find(asset => asset.name === "paper.pdf");
check(Boolean(savedPdf?.localPath) && readFileSync(join(cwd, savedPdf!.localPath!)).equals(pdf), "the imported PDF is saved on disk");
check(persistedReport.copilotSources?.["item:copilot:file-answer"]?.[0]?.citationIds?.includes("1") === true,
  "citation identifiers survive session encoding");
persistedReport.assets = persistedReport.assets.filter(asset => asset.name !== "paper.pdf");
const olderSession = Session.load(engine, persistedReport);
check(olderSession.data.assets.some(asset => asset.name === "paper.pdf" && asset.reference === file?.reference),
  "a saved Copilot reply recovers its document reference without a refresh");

if (live === "--live") {
  const link = new CopilotLink(home);
  try {
    const chats = await link.listChats();
    check(chats.length > 0, `listed ${chats.length} Copilot chats`);
    const opened = await openCopilotChat(engine, link, { cwd, chatId: chats[1]!.id, model, runtimeMode: "full-access", interactionMode: "default" });
    check(opened.created && opened.added === opened.chat?.messages.length, `new session with ${opened.added} messages`);
    const file = readSession(sessionPath(cwd, opened.session.id));
    check(file.items.length === opened.added, `file decodes all ${file.items.length} items`);
    check(await syncCopilotSession(link, opened.session) === 0, "a second sync adds nothing");
    const reopened = await openCopilotChat(engine, link, { cwd, chatId: chats[1]!.id, model, runtimeMode: "full-access", interactionMode: "default" });
    check(!reopened.created && reopened.session.id === opened.session.id, "opening it again finds the same session");
  } finally {
    await link.close();
  }
}
