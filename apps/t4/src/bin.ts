#!/usr/bin/env node
/**
 * T4 Code: a coding agent CLI for every provider.
 *
 * T4 runs the agents itself, using T3 Code's provider drivers (Codex, Claude, Cursor, OpenCode,
 * Grok, Antigravity, Kiro, Pi, Muse, fx, ACP). No T3 Code server or app is needed, and chats
 * never appear in T3 Code: each one is a JSON file in `.t4/sessions/` of the folder T4 was
 * opened in.
 */
import { appendFileSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

import type { ProviderInteractionMode, RuntimeMode } from "@t3tools/contracts";
import { render } from "ink";
import React from "react";

import { openCopilotWindow } from "./copilot/bridge.ts";
import { CopilotLink, matchCopilotChat, openCopilotChat } from "./copilot/link.ts";
import { Engine } from "./engine/engine.ts";
import { COPILOT_RUN_MODEL, Session } from "./engine/session.ts";
import { RUNTIME_MODES, defaultModel, describeModel, modelChoices, providerLabel, resolveModel } from "./models.ts";
import { loadPrefs } from "./prefs.ts";
import { runPrint } from "./print.ts";
import { findSession, listSessions, readSession, sessionsDir } from "./store/sessionFile.ts";
import { App } from "./ui/App.tsx";
import { mouseReporting } from "./ui/mouse.ts";
import { withTerminalPulse } from "./ui/pulse.ts";
import { VERSION } from "./version.ts";

const HELP = `t4 ${VERSION} — T4 Code, a coding agent CLI for every provider

Usage
  t4 [prompt]                     Start a session here (optionally with a first message)
  t4 -p "prompt"                  Print mode: run one turn, print the answer, exit
  t4 models                       List every provider and model
  t4 sessions                     List the sessions saved in this folder
  t4 copilot                      List your Microsoft Copilot chats (Windows)
  t4 copilot <chat> [prompt]      Continue a Copilot chat here: its number, id or title words
  t4 copilot login                Open T4's Copilot window to sign in, if it ever asks

Options
  -m, --model <name>              Model: "provider/model", a model slug, or a provider
                                  (e.g. claude-sonnet-5-5, codex/gpt-6-luna, opencode)
      --mode <mode>               Permission mode: ${RUNTIME_MODES.join(" | ")}
      --plan                      Start in plan mode
  -c, --continue                  Continue the most recent session in this folder
  -r, --resume <id>               Continue a session (its id, or the start of it)
  -p, --print                     Non-interactive; prompt from args or stdin
      --json                      With -p: print a JSON result
  -v, --verbose                   With -p: also log tool activity to stderr
      --cwd <dir>                 Folder to work in (default: current directory)
      --home <dir>                T4 home for settings and logs (default: $T4_HOME or ~/.t4)
  -h, --help                      Show help
      --version                   Show version

Chats are saved as JSON in <folder>/.t4/sessions/.
`;

interface Args {
  positional: string[];
  model?: string;
  mode?: string;
  plan: boolean;
  continue: boolean;
  resume?: string;
  print: boolean;
  json: boolean;
  verbose: boolean;
  cwd: string;
  home: string;
}

function parseArgs(argv: string[]): Args {
  const args: Args = {
    positional: [],
    plan: false,
    continue: false,
    print: false,
    json: false,
    verbose: false,
    cwd: process.cwd(),
    home: process.env.T4_HOME ?? join(homedir(), ".t4"),
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    const value = () => {
      const next = argv[++i];
      if (next === undefined) fail(`${arg} needs a value`);
      return next!;
    };
    switch (arg) {
      case "-h":
      case "--help":
        process.stdout.write(HELP);
        process.exit(0);
      case "--version":
        process.stdout.write(`${VERSION}\n`);
        process.exit(0);
      case "-m":
      case "--model":
        args.model = value();
        break;
      case "--mode":
        args.mode = value();
        break;
      case "--plan":
        args.plan = true;
        break;
      case "-c":
      case "--continue":
        args.continue = true;
        break;
      case "-r":
      case "--resume":
        args.resume = value();
        break;
      case "-p":
      case "--print":
        args.print = true;
        break;
      case "--json":
        args.json = true;
        break;
      case "-v":
      case "--verbose":
        args.verbose = true;
        break;
      case "--cwd":
        args.cwd = resolve(value());
        break;
      case "--home":
        args.home = resolve(value());
        break;
      default:
        if (arg.startsWith("-") && arg !== "-") fail(`Unknown option ${arg}. See t4 --help.`);
        args.positional.push(arg);
    }
  }
  return args;
}

function fail(message: string): never {
  process.stderr.write(`t4: ${message}\n`);
  process.exit(1);
}

async function readStdin(): Promise<string> {
  if (process.stdin.isTTY) return "";
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

/**
 * Some provider SDKs write warnings straight to stderr. On the interactive screen that text
 * would land in the middle of the drawing, so it goes to the log file instead.
 */
function quietStderr(home: string) {
  const logFile = join(home, "logs", "stderr.log");
  mkdirSync(join(home, "logs"), { recursive: true });
  process.stderr.write = ((chunk: string | Uint8Array) => {
    try {
      appendFileSync(logFile, chunk);
    } catch {
      // Nowhere left to report it.
    }
    return true;
  }) as typeof process.stderr.write;
}

/** `t4 copilot`: the user's Copilot chats, numbered for `t4 copilot <number>`. */
async function listCopilotChats(copilot: CopilotLink, cwd: string) {
  try {
    const chats = await withTerminalPulse("Reading your Copilot chats…", () => copilot.listChats());
    if (chats.length === 0) process.stdout.write("Copilot has no chats yet.\n");
    const continued = new Map(listSessions(cwd).flatMap((s) => (s.origin?.kind === "copilot" ? [[s.origin.chatId, s.id]] : [])));
    chats.forEach((chat, i) => {
      const here = continued.get(chat.id);
      process.stdout.write(`${String(i + 1).padStart(3)}  ${chat.id.slice(0, 8)}  ${chat.title}${here ? `  [continued here: ${here}]` : ""}\n`);
    });
    if (chats.length > 0) process.stdout.write(`\nContinue one here with \`t4 copilot <number>\`, or /copilot inside T4.\n`);
  } catch (error) {
    process.stderr.write(`t4: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  } finally {
    await copilot.close();
  }
}

/** `t4 copilot login`: shows T4's Copilot window so the user can sign in to it. */
async function copilotLogin(home: string) {
  if (!process.stdout.isTTY) process.stdout.write("Opening T4's Copilot window…\n");
  let copilotWindow: Awaited<ReturnType<typeof openCopilotWindow>>;
  try {
    copilotWindow = await withTerminalPulse("Opening T4's Copilot window…", () => openCopilotWindow(home));
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error));
  }
  process.stdout.write(
    "Sign in there with the Microsoft account you use in Copilot (Windows usually does this by itself).\n" +
      "Press Enter here when your chats show in that window.\n",
  );
  await new Promise<void>((resolve) => {
    process.stdin.resume();
    process.stdin.once("data", () => resolve());
    process.stdin.once("end", () => resolve());
  });
  process.stdin.pause();
  await copilotWindow!.close();
  process.stdout.write("Done. `t4 copilot` lists your chats.\n");
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const command = args.positional[0];

  if (command === "sessions") {
    const sessions = listSessions(args.cwd);
    if (sessions.length === 0) process.stdout.write(`No sessions in ${sessionsDir(args.cwd)} yet.\n`);
    for (const s of sessions) {
      process.stdout.write(
        `${s.id}  ${new Date(s.updatedAt).toLocaleString()}  ${s.runCount} turns  ${s.model?.instanceId}/${s.model?.model}  ${s.title}${s.origin?.kind === "copilot" ? "  [from Copilot]" : ""}\n`,
      );
    }
    return;
  }

  const copilot = new CopilotLink(args.home);
  const copilotChat = command === "copilot" ? args.positional[1] : undefined;
  if (command === "copilot" && (copilotChat === undefined || copilotChat === "login")) {
    if (args.print) fail("t4 copilot lists chats; use `t4 copilot <chat>` to continue one.");
    if (copilotChat === "login") return copilotLogin(args.home);
    return listCopilotChats(copilot, args.cwd);
  }

  const interactive = !args.print && command !== "models";
  if (interactive && !process.stdin.isTTY) fail("The interactive screen needs a terminal. Use -p for scripts.");
  const startEngine = () => Engine.start({ cwd: args.cwd, home: args.home });
  const engine = await (interactive ? withTerminalPulse("Starting T4 Code · checking providers…", startEngine) : startEngine());
  const shutdown = async (code: number) => {
    await copilot.close();
    await engine.dispose().catch(() => undefined);
    process.exit(code);
  };

  if (command === "models") {
    const usable = new Set(modelChoices(engine.providers).map((c) => c.provider.instanceId));
    for (const provider of engine.providers) {
      const ok = usable.has(provider.instanceId);
      const why = !provider.installed ? "not installed" : provider.auth.status === "unauthenticated" ? "not signed in" : provider.status;
      process.stdout.write(`${ok ? "●" : "○"} ${providerLabel(provider, provider.instanceId)} [${provider.instanceId}] — ${why}\n`);
      if (!ok) continue;
      for (const model of provider.models.filter((m) => m.isLegacy !== true)) {
        process.stdout.write(`    ${provider.instanceId}/${model.slug}${model.isDefault ? "  (default)" : ""}  ${model.name}\n`);
      }
    }
    return shutdown(0);
  }

  const prefs = loadPrefs(args.home);
  const providers = engine.providers;
  if (args.mode && !RUNTIME_MODES.includes(args.mode as RuntimeMode)) {
    fail(`--mode must be one of: ${RUNTIME_MODES.join(", ")}`);
  }
  if (args.model && resolveModel(providers, args.model) === undefined) {
    fail(`No ready model matches "${args.model}". Run \`t4 models\` to see them.`);
  }

  // Resume, or start fresh with the chosen (or remembered) settings.
  let session: Session;
  let startNote: string | undefined;
  const resumeQuery = args.resume ?? (args.continue ? "" : undefined);
  if (copilotChat !== undefined) {
    // Continue a Copilot chat: its session in this folder, brought up to date, or a new one.
    if (args.print) fail("Copilot chats continue on the interactive screen; drop -p.");
    const model = args.model ? resolveModel(providers, args.model)! : defaultModel(providers, prefs.model) ?? COPILOT_RUN_MODEL;
    try {
      const chats = await withTerminalPulse("Reading your Copilot chats…", () => copilot.listChats());
      const match = matchCopilotChat(chats, copilotChat);
      if (match === undefined) throw new Error(`No Copilot chat matches "${copilotChat}". Run \`t4 copilot\` to list them.`);
      const runtimeMode = (RUNTIME_MODES.find((m) => m === (args.mode ?? prefs.runtimeMode)) ?? "full-access") as RuntimeMode;
      const opened = await withTerminalPulse("Loading the chat from Copilot…", () => openCopilotChat(engine, copilot, {
        cwd: args.cwd,
        chatId: match.id,
        model,
        runtimeMode,
        interactionMode: args.plan ? "plan" : "default",
      }));
      session = opened.session;
      if (args.model) session.setModel(model);
      if (!opened.created && args.mode) session.setRuntimeMode(args.mode as RuntimeMode);
      if (args.plan) session.setInteractionMode("plan");
      startNote =
        `${opened.created ? `Copied ${opened.added} messages from Copilot` : `Continuing your earlier session${opened.added > 0 ? `, with ${opened.added} new messages from Copilot` : ""}`}. ` +
        `Replies use ${session.usesLinkedCopilot ? "Microsoft Copilot" : describeModel(providers, session.data.model)}.` +
        (opened.refreshError ? ` Opened the saved transcript. ${opened.refreshError} Press Ctrl+R to try again.` :
          opened.chat?.complete === false ? " Copilot provided a partial transcript." : "");
    } catch (error) {
      await copilot.close();
      fail(error instanceof Error ? error.message : String(error));
    }
    args.positional.splice(0, 2);
  } else if (resumeQuery !== undefined) {
    const summary = findSession(args.cwd, resumeQuery === "" ? undefined : resumeQuery);
    if (summary === undefined) fail(resumeQuery === "" ? "No session to continue in this folder." : `No session matches "${resumeQuery}".`);
    session = Session.load(engine, readSession(summary!.path));
    if (args.model) session.setModel(resolveModel(providers, args.model)!);
    if (args.mode) session.setRuntimeMode(args.mode as RuntimeMode);
    if (args.plan) session.setInteractionMode("plan");
  } else {
    const model = args.model ? resolveModel(providers, args.model) : defaultModel(providers, prefs.model);
    if (model === undefined) {
      fail("No provider is ready. Install and sign in to one (for example `claude login`), then run `t4 models`.");
    }
    const runtimeMode = (RUNTIME_MODES.find((m) => m === (args.mode ?? prefs.runtimeMode)) ?? "full-access") as RuntimeMode;
    const interactionMode: ProviderInteractionMode = args.plan ? "plan" : "default";
    session = Session.create(engine, { cwd: args.cwd, model: model!, runtimeMode, interactionMode });
  }

  let prompt = args.positional.join(" ").trim();
  if (args.print) {
    if (session.usesLinkedCopilot) fail("Microsoft Copilot replies use the interactive screen. Use --model to select a local provider for print mode.");
    // Read stdin only when there is no prompt, or when "-" asks for it: an open but idle
    // stdin (cron, some IDEs) would otherwise wait forever.
    if (prompt.length === 0 || args.positional.includes("-")) {
      prompt = prompt.replace(/(^|\s)-(\s|$)/g, " ").trim();
      const piped = (await readStdin()).trim();
      prompt = [prompt, piped].filter(Boolean).join("\n\n");
    }
    if (prompt.length === 0) fail('Print mode needs a prompt: t4 -p "..." or pipe text in.');
    if (args.verbose) process.stderr.write(`model: ${describeModel(providers, session.data.model)}\n`);
    const code = await runPrint({ session, prompt, json: args.json, verbose: args.verbose });
    await session.close();
    return shutdown(code);
  }

  quietStderr(args.home);
  let current = session;
  for (const signal of ["SIGTERM", "SIGHUP"] as const) {
    process.once(signal, () => {
      current.flush();
      void shutdown(130);
    });
  }
  const restoreTerminal = () => process.stdout.write(mouseReporting(false) + "\x1b[?1049l\x1b[0 q\x1b[?25h");
  process.stdout.write("\x1b[?1049h\x1b[2J\x1b[H\x1b[5 q");
  process.once("exit", restoreTerminal);
  const app = render(
    React.createElement(App, {
      engine,
      home: args.home,
      session,
      initialPrompt: prompt.length > 0 ? prompt : undefined,
      onSessionChange: (next: Session) => {
        current = next;
      },
      copilot,
      startNote,
    }),
    { exitOnCtrlC: false, incrementalRendering: true },
  );
  try {
    await app.waitUntilExit();
  } finally {
    process.off("exit", restoreTerminal);
    restoreTerminal();
  }
  await current.close();
  process.stdout.write("\n");
  return shutdown(0);
}

main().catch((error) => {
  process.stderr.write(`t4: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
});
