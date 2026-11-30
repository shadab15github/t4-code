/** Keyboard-operated terminal workspace. */
import { existsSync } from "node:fs";
import { basename, relative } from "node:path";

import type { ModelSelection, ProviderInteractionMode, RuntimeMode, SelectProviderOptionDescriptor, ServerProvider } from "@t3tools/contracts";
import { getProviderOptionCurrentLabel, getProviderOptionCurrentValue, getProviderOptionDescriptors } from "@t3tools/shared/model";
import { Box, useApp, useInput, useStdout, type DOMElement } from "ink";
import { Text, ThemeContext, palettes, type Theme } from "./theme.tsx";
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import stringWidth from "string-width";

import { matchCopilotChat, openCopilotChat, syncCopilotSession, type CopilotLink } from "../copilot/link.ts";
import type { Engine } from "../engine/engine.ts";
import { COPILOT_RUN_MODEL, Session } from "../engine/session.ts";
import { RUNTIME_MODES, describeModel, modelChoices, providerLabel, resolveModel } from "../models.ts";
import { loadPrefs, savePrefs } from "../prefs.ts";
import { ensureAttachmentFolder } from "../store/attachments.ts";
import { listSessions, readSession, sessionPath, sessionsDir, type TurnItem } from "../store/sessionFile.ts";
import { AttachmentLink, showAttachment } from "./AttachmentLink.tsx";
import { containsPoint, WithWidth } from "./layout.tsx";
import { attachmentClick, mouseReporting } from "./mouse.ts";
import { ClipboardContext, copyText } from "./clipboard.ts";
import { VERSION } from "../version.ts";
import { Input, type SlashCommand } from "./Input.tsx";
import { sections, Workspace, type Entry, type Section } from "./Workspace.tsx";
import { Picker, type PickerOption } from "./Picker.tsx";
import { PulseText } from "./PulseText.tsx";
import { QuestionFlow } from "./QuestionFlow.tsx";

export interface AppProps {
  readonly engine: Engine;
  readonly home: string;
  readonly session: Session;
  readonly initialPrompt?: string | undefined;
  /** Called with the session on screen whenever it changes, so bin.ts can close it on exit. */
  readonly onSessionChange: (session: Session) => void;
  readonly copilot: CopilotLink;
  /** Printed under the starting session's history. */
  readonly startNote?: string | undefined;
}

type Overlay =
  | { kind: "theme" }
  | { kind: "effort" }
  | { kind: "model" }
  | { kind: "mode" }
  | { kind: "sessions"; options: PickerOption<string>[] }
  | { kind: "copilot"; options: PickerOption<string>[] }
  | undefined;

const COMMANDS: ReadonlyArray<SlashCommand> = [
  { name: "/model", args: "[name]", help: "Pick a provider and model" },
  { name: "/effort", args: "[level]", help: "Set the active model’s reasoning effort" },
  { name: "/chat", help: "Return to the conversation" },
  { name: "/sync", help: "Inspect the Copilot link and last refresh" },
  { name: "/theme", args: "[light|dark]", help: "Choose the terminal palette" },
  { name: "/readme", args: "[heading number]", help: "Read the current folder's README.md" },
  { name: "/activity", help: "Inspect tools and progress" },
  { name: "/attach", args: "<path>", help: "Save a file for the next provider turn" },
  { name: "/sendcopilot", args: "<message>", help: "Send a message to the linked Microsoft Copilot chat" },
  { name: "/files", help: "Show session attachments" },
  { name: "/select", help: "Toggle mouse text selection for terminal Copy" },
  { name: "/refresh", help: "Pull the linked Copilot chat now (Ctrl+R)" },
  { name: "/mode", args: "[mode]", help: "Permissions: approval-required, auto-accept-edits, auto, full-access" },
  { name: "/plan", help: "Toggle plan mode (agent plans before it edits)" },
  { name: "/new", help: "Start a new session (alias /clear)" },
  { name: "/sessions", help: "Resume another session from this folder (alias /resume)" },
  { name: "/copilot", args: "[chat]", help: "Continue a Microsoft Copilot chat here" },
  { name: "/stop", help: "Stop the running turn (or press Esc)" },
  { name: "/providers", help: "Check every provider again and show its status" },
  { name: "/status", help: "Show folder, session file and model" },
  { name: "/help", help: "Show this help" },
  { name: "/quit", help: "Exit (alias /exit, or Ctrl+C twice)" },
];

const pathGraphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

function abbreviatedPath(path: string, width: number): string {
  if (stringWidth(path) <= width) return path;
  let suffix = "";
  let used = 1; // The leading ellipsis.
  for (const { segment } of Array.from(pathGraphemes.segment(path)).reverse()) {
    used += stringWidth(segment);
    if (used > width) break;
    suffix = segment + suffix;
  }
  return "…" + suffix;
}

export function App(props: AppProps) {
  const { engine, home } = props;
  const cwd = engine.options.cwd;
  const { exit } = useApp();
  const { stdout } = useStdout();
  const [, resized] = useState(0);
  useEffect(() => {
    const resize = () => resized(n => n + 1);
    stdout.on("resize", resize);
    return () => { stdout.off("resize", resize); };
  }, [stdout]);
  const rows = stdout.rows || 30;
  const columns = stdout.columns || 80;
  const showLogo = columns >= 58;
  const headerWidth = Math.max(1, columns - (showLogo ? 16 : 2));
  const [prefs] = useState(() => loadPrefs(home));
  const [theme, setTheme] = useState<Theme>(prefs.theme === "light" ? "light" : "dark");
  const [readmeChapter, setReadmeChapter] = useState(0);
  const [section, setSection] = useState<Section>("Chat");
  const [selecting, setSelecting] = useState(false);
  const selection = useRef("");
  useEffect(() => {
    if (stdout.isTTY) stdout.write(mouseReporting(!selecting));
  }, [stdout, selecting]);

  const [providers, setProviders] = useState<ReadonlyArray<ServerProvider>>(engine.providers);
  const [session, setSession] = useState<Session>(props.session);
  const [, setVersion] = useState(0);
  const [entries, setEntries] = useState<Entry[]>(props.startNote ? [{ key: "start", node: <Text dimColor>{props.startNote}</Text>, after: props.session.data.items.length }] : []);
  const [overlay, setOverlay] = useState<Overlay>(undefined);
  const [stepsExpanded, setStepsExpanded] = useState(false);
  const [draft, setDraft] = useState("");
  const [history, setHistory] = useState<string[]>([]);
  const [sending, setSending] = useState(false);
  const [checkingProviders, setCheckingProviders] = useState(false);
  const [exitArmed, setExitArmed] = useState(false);
  /** Status shown while a Copilot request is in flight. */
  const [copilotBusy, setCopilotBusy] = useState<string | undefined>(undefined);
  const syncing = useRef(false);
  const sessionLink = useRef<DOMElement | null>(null);
  const answered = useRef(new Set<string>());
  const entryCounter = useRef(0);
  const print = useCallback((node: React.ReactNode, showInChat = true) => {
    entryCounter.current += 1;
    const key = `note-${entryCounter.current}`;
    const after = session.data.items.length;
    setEntries((current) => [...current, { key, node, after }]);
    if (showInChat) setSection("Chat");
  }, [session]);
  const printError = useCallback(
    (error: unknown) => print(<Text tone="error">✗ {error instanceof Error ? error.message : String(error)}</Text>),
    [print],
  );
  const clipboard = useMemo(() => ({ selection, onError: printError }), [printError]);

  useEffect(() => engine.onProvidersChange(setProviders), [engine]);
  useEffect(() => {
    props.onSessionChange(session);
    return session.onChange(() => setVersion((v) => v + 1));
  }, [session, props.onSessionChange]);

  const data = session.data;
  const replyLabel = session.usesLinkedCopilot ? "Microsoft Copilot" : describeModel(providers, data.model);
  const savedSession = /^[\w-]+$/.test(session.id) ? sessionPath(data.cwd, session.id) : undefined;
  const sessionWidth = Math.min(session.id.length, headerWidth);
  const pathWidth = headerWidth - sessionWidth - 3;
  const pathSuffix = pathWidth > 0 ? " · " + abbreviatedPath(cwd, pathWidth) : "";
  const model = data.model;
  const modelInfo = providers.find(p => p.instanceId === model.instanceId)?.models.find(m => m.slug === model.model);
  const capabilities = modelInfo?.capabilities;
  const effort = useMemo(() => {
    if (!capabilities) return undefined;
    const descriptors = getProviderOptionDescriptors({ caps: capabilities, selections: model.options });
    return descriptors.find((option): option is SelectProviderOptionDescriptor =>
      option.type === "select" && option.options.length > 0 &&
      (option.role === "reasoning" || option.id === "effort" || option.id === "reasoningEffort")
    );
  }, [capabilities, model.options]);
  const effortLabel = getProviderOptionCurrentLabel(effort, model) ?? "Provider default";
  const runtimeMode = data.runtimeMode;
  const interactionMode = data.interactionMode;
  const run = session.activeRun;
  const running = run !== undefined;

  const prompts = session.pendingPrompts.filter((item) => !answered.current.has(item.id));
  const prompt = prompts[0];

  const lastFailure = !running ? session.latestRun : undefined;
  useEffect(() => {
    if (lastFailure && lastFailure.status !== "completed") print(<Text tone="warning">{lastFailure.failure ?? lastFailure.status}</Text>);
  }, [lastFailure?.id, lastFailure?.status, print]);

  /* ---- actions ---- */
  const stopRun = useCallback(() => {
    session.stop().catch(printError);
  }, [session, printError]);

  const switchSession = useCallback(
    (next: Session, label: string) => {
      const previous = session;
      void previous.close();
      setSession(next);
      setStepsExpanded(false);
      setEntries([{ key: "session", after: next.data.items.length, node: <Text dimColor>{label}</Text> }]);
      answered.current.clear();
      setSection("Chat");
      setReadmeChapter(0);
    },
    [session, print],
  );

  const chooseModel = useCallback(
    (selection: ModelSelection) => {
      if (selection === COPILOT_RUN_MODEL) {
        session.useLinkedCopilot();
        print(<Text dimColor>Replies use Microsoft Copilot.</Text>);
        return;
      }
      session.setModel(selection);
      savePrefs(home, { model: `${selection.instanceId}/${selection.model}` });
      const note =
        session.data.provider !== null && session.data.provider.instanceId !== selection.instanceId
          ? " (a new conversation starts there, with this session's transcript as context)"
          : "";
      print(
        <Text dimColor>
          Model set to {describeModel(providers, selection)}
          {note}
        </Text>,
      );
    },
    [session, home, providers, print],
  );

  const chooseMode = useCallback(
    (mode: RuntimeMode) => {
      session.setRuntimeMode(mode);
      savePrefs(home, { runtimeMode: mode });
      print(<Text dimColor>Permission mode: {mode}</Text>);
    },
    [session, home, print],
  );

  const newSession = useCallback(() => {
    switchSession(
      Session.create(engine, { cwd, model: session.data.model, runtimeMode, interactionMode }),
      "new session",
    );
  }, [engine, cwd, session, runtimeMode, interactionMode, switchSession]);

  const openSessions = useCallback(() => {
    const sessions = listSessions(cwd).filter((s) => s.id !== session.id);
    if (sessions.length === 0) return print(<Text dimColor>No other sessions in {relative(cwd, sessionsDir(cwd))} yet.</Text>);
    setOverlay({
      kind: "sessions",
      options: sessions.map((s) => ({
        label: s.title || "(untitled)",
        hint: `${relativeTime(Date.parse(s.updatedAt))} · ${s.runCount} turn${s.runCount === 1 ? "" : "s"} · ${s.model?.model ?? ""}${s.origin?.kind === "copilot" ? " · from Copilot" : ""}`,
        value: s.path,
      })),
    });
  }, [cwd, session.id, print]);

  /* ---- Microsoft Copilot ---- */
  const copilotError = useCallback(
    (what: string, error: unknown) =>
      print(
        <Text tone="warning">
          ⚠ {what}: {error instanceof Error ? error.message : String(error)}
        </Text>,
      ),
    [print],
  );

  /** Copies anything said in Copilot since into a session that continues a Copilot chat. */
  const syncCopilot = useCallback(
    async (target: Session) => {
      if (target.data.origin?.kind !== "copilot") return;
      if (syncing.current || copilotBusy) return;
      syncing.current = true;
      setCopilotBusy("Checking Copilot for new messages…");
      try {
        const added = await syncCopilotSession(props.copilot, target);
        if (target.activeRun) print(<Text dimColor>Refresh received. New Copilot messages will appear after this turn.</Text>, false);
        else print(<Text dimColor>{added ? `Updated ${added} Copilot item${added === 1 ? "" : "s"}.` : "Copilot is up to date."}</Text>, false);
      } catch (error) {
        copilotError("Could not check Copilot for new messages", error);
      } finally {
        syncing.current = false;
        setCopilotBusy(undefined);
      }
    },
    [props.copilot, copilotBusy, copilotError, print],
  );

  const sendCopilot = useCallback(async (message: string) => {
    const origin = session.data.origin;
    if (!origin || !message) {
      print(<Text>In a linked chat, use /sendcopilot followed by your message.</Text>);
      return;
    }
    if (syncing.current || copilotBusy || session.activeRun) {
      print(<Text>Wait for the current operation to finish before sending to Copilot.</Text>);
      return;
    }
    syncing.current = true;
    setCopilotBusy("Sending to Microsoft Copilot…");
    try {
      await (await props.copilot.bridge()).sendMessage(origin.chatId, message);
      print(<Text dimColor>Sent to Microsoft Copilot. Press Ctrl+R to pull the reply.</Text>);
    } catch (error) {
      printError(error);
    } finally {
      syncing.current = false;
      setCopilotBusy(undefined);
    }
  }, [session, props.copilot, copilotBusy, print, printError]);

  const continueCopilotChat = useCallback(
    async (chatId: string) => {
      if (session.data.origin?.kind === "copilot" && session.data.origin.chatId === chatId) {
        await syncCopilot(session);
        return;
      }
      setCopilotBusy("Loading the chat from Copilot…");
      try {
        const opened = await openCopilotChat(engine, props.copilot, {
          cwd,
          chatId,
          model: session.data.model,
          runtimeMode,
          interactionMode,
        });
        if (opened.session.data.runs.length === 0) {
          print(<Text dimColor>That Copilot chat has no messages yet.</Text>);
          return;
        }
        switchSession(opened.session, `Copilot · ${opened.chat?.title || opened.session.data.title}`);
        if (opened.refreshError) {
          setEntries(current => [...current, { key: "offline", after: opened.session.data.items.length,
            node: <Text tone="warning">Opened the saved transcript. {opened.refreshError} Press Ctrl+R to try again.</Text> }]);
          return;
        }
        const what = opened.created
          ? `Copied ${opened.added} message${opened.added === 1 ? "" : "s"} from Copilot`
          : opened.added > 0
            ? `Continuing your earlier session, with ${opened.added} new message${opened.added === 1 ? "" : "s"} from Copilot`
            : "Continuing your earlier session; nothing new in Copilot";
        setEntries(current => [...current, { key: "opened", after: opened.session.data.items.length, node: (
          <Text dimColor>
            {what}. Replies use {opened.session.usesLinkedCopilot ? "Microsoft Copilot" : describeModel(providers, opened.session.data.model)}.
            {opened.chat?.complete === false ? " Copilot provided a partial transcript." : ""}
          </Text>
        ) }]);
      } catch (error) {
        copilotError("Could not open that Copilot chat", error);
      } finally {
        setCopilotBusy(undefined);
      }
    },
    [session, syncCopilot, engine, props.copilot, cwd, runtimeMode, interactionMode, switchSession, print, providers, copilotError],
  );

  const openCopilot = useCallback(
    async (query: string) => {
      const picker = query === "" ? { kind: "copilot" as const, options: [] } : undefined;
      if (picker) setOverlay(picker);
      else setCopilotBusy("Reading your Copilot chats…");
      try {
        const chats = await props.copilot.listChats();
        if (chats.length === 0) return print(<Text dimColor>Copilot has no chats yet.</Text>);
        if (query !== "") {
          const match = matchCopilotChat(chats, query);
          if (match === undefined) return print(<Text tone="error">No Copilot chat matches “{query}”. Try /copilot to browse.</Text>);
          return void continueCopilotChat(match.id);
        }
        const continued = new Set(
          listSessions(cwd).flatMap((s) => (s.origin?.kind === "copilot" ? [s.origin.chatId] : [])),
        );
        const options = chats.map((chat) => ({
          label: chat.title,
          hint: continued.has(chat.id) ? "· continued here" : undefined,
          value: chat.id,
        }));
        setOverlay(current => current === picker ? { kind: "copilot", options } : current);
      } catch (error) {
        copilotError("Could not read your Copilot chats", error);
      } finally {
        if (picker) setOverlay(current => current === picker ? undefined : current);
        else setCopilotBusy((busy) => (busy === "Reading your Copilot chats…" ? undefined : busy));
      }
    },
    [props.copilot, cwd, print, continueCopilotChat, copilotError],
  );

  const chooseEffort = useCallback((value: string) => {
    if (!effort) return;
    const otherOptions = model.options?.filter(option => option.id !== effort.id) ?? [];
    session.setModel({ ...model, options: [...otherOptions, { id: effort.id, value }] });
    setOverlay(undefined);
  }, [session, model, effort]);
  const pickTheme = (next: Theme) => { setTheme(next); savePrefs(home, { theme: next }); setOverlay(undefined); };
  const showProviders = useCallback(async () => {
    if (checkingProviders) return;
    setSection("Chat");
    setCheckingProviders(true);
    try {
      const fresh = await engine.refreshProviders();
      print(<ProviderTable providers={fresh} home={home} />);
    } catch (error) {
      printError(error);
    } finally {
      setCheckingProviders(false);
    }
  }, [checkingProviders, engine, home, print, printError]);

  const handleCommand = useCallback(
    (text: string): boolean => {
      const [name = "", ...rest] = text.trim().split(/\s+/);
      const arg = rest.join(" ");
      switch (name.toLowerCase()) {
        case "/attach":
          try {
            const path = text.replace(/^\S+\s*/, "").trim().replace(/^"(.*)"$/, "$1");
            if (!path) throw new Error("Use /attach <file path>.");
            session.attach(path); setSection("Files");
          } catch (error) { printError(error); }
          return true;
        case "/sendcopilot": {
          void sendCopilot(text.slice(name.length).trim());
          return true;
        }
        case "/layout": // Earlier launchers may pass this as the startup command.
          print(<Help />);
          return true;
        case "/effort": {
          if (!effort) print(<Text dimColor>This model does not offer an effort setting. Use /model to choose a model.</Text>);
          else if (!arg) setOverlay({ kind: "effort" });
          else {
            const choice = effort.options.find(o => [o.id.toLowerCase(), o.label.toLowerCase()].includes(arg.toLowerCase()));
            if (choice) chooseEffort(choice.id);
            else print(<Text>Available effort levels: {effort.options.map(o => o.id).join(", ")}</Text>);
          }
          return true;
        }
        case "/theme":
          if (arg === "light" || arg === "dark") pickTheme(arg);
          else setOverlay({ kind: "theme" });
          return true;
        case "/readme":
          if (arg && !/^[1-9]\d*$/.test(arg)) {
            print(<Text>Use /readme or /readme followed by a heading number.</Text>);
          } else {
            setReadmeChapter(Math.max(0, Number(arg) - 1));
            setSection("README");
          }
          return true;
        case "/files":
          try {
            ensureAttachmentFolder(session.data);
            setSection("Files");
          } catch (error) {
            printError(error);
          }
          return true;
        case "/select":
          setSelecting(value => !value);
          return true;
        case "/activity": case "/sync": case "/chat":
          setSection(sections.find(s => "/" + s.toLowerCase() === name.toLowerCase())!);
          return true;
        case "/refresh":
          if (session.data.origin) void syncCopilot(session);
          else print(<Text dimColor>Open a linked chat with /copilot first.</Text>);
          return true;
        case "/help":
        case "/?":
          print(<Help />);
          return true;
        case "/model":
        case "/models": {
          if (arg.toLowerCase() === "copilot" && session.data.origin) {
            chooseModel(COPILOT_RUN_MODEL);
          } else if (arg) {
            const selection = resolveModel(providers, arg);
            if (selection) chooseModel(selection);
            else print(<Text tone="error">No model matches “{arg}”. Try /model to browse.</Text>);
          } else setOverlay({ kind: "model" });
          return true;
        }
        case "/mode":
        case "/permissions": {
          if (arg) {
            const mode = RUNTIME_MODES.find((m) => m === arg || m.startsWith(arg));
            if (mode) chooseMode(mode);
            else print(<Text tone="error">Modes: {RUNTIME_MODES.join(", ")}</Text>);
          } else setOverlay({ kind: "mode" });
          return true;
        }
        case "/plan": {
          const next: ProviderInteractionMode = interactionMode === "plan" ? "default" : "plan";
          session.setInteractionMode(next);
          print(<Text dimColor>Plan mode {next === "plan" ? "on" : "off"}</Text>);
          return true;
        }
        case "/new":
        case "/clear":
          newSession();
          return true;
        case "/sessions":
        case "/resume":
        case "/threads":
          openSessions();
          return true;
        case "/copilot":
          void openCopilot(arg);
          return true;
        case "/stop":
          stopRun();
          return true;
        case "/providers":
          void showProviders();
          return true;
        case "/status":
          print(
            <Box flexDirection="column" marginTop={1}>
              <Text>
                <Text dimColor>folder </Text>
                {cwd}
              </Text>
              <Text>
                <Text dimColor>session </Text>
                {data.runs.length === 0 ? "not saved yet (saved on the first message)" : `${data.title}`}
              </Text>
              <Text>
                <Text dimColor>file </Text>
                {relative(cwd, sessionsDir(cwd))}/{data.id}.json
              </Text>
              <Text>
                <Text dimColor>model </Text>
                {describeModel(providers, model)}
              </Text>
              <Text>
                <Text dimColor>mode </Text>
                {runtimeMode}
                {interactionMode === "plan" ? " · plan" : ""}
              </Text>
              <Text>
                <Text dimColor>T4 home </Text>
                {home} <Text dimColor>(provider settings, secrets, logs)</Text>
              </Text>
            </Box>,
          );
          return true;
        case "/quit":
        case "/exit":
          exit();
          return true;
        default:
          return false;
      }
    },
    [chooseEffort, effort, sendCopilot, printError, syncCopilot, providers, chooseModel, chooseMode, interactionMode, session, newSession, openSessions, openCopilot, stopRun, showProviders, print, cwd, data, model, runtimeMode, home, exit],
  );

  const submit = useCallback(
    async (raw: string) => {
      const text = raw.trim();
      if (text.length === 0) return;
      setHistory((h) => (h.at(-1) === text ? h : [...h, text]));
      if (text.startsWith("/") && handleCommand(text)) return;
      setSection("Chat");
      if (session.usesLinkedCopilot) {
        if (session.data.assets.some(asset => asset.source === "local" && !asset.messageId)) {
          print(<Text tone="warning">Local uploads are ready for a T4 model. Choose one with /model, or use /sendcopilot to send text only.</Text>);
          return;
        }
        await sendCopilot(text);
        return;
      }
      setSending(true);
      try {
        await session.send(text);
      } catch (error) {
        printError(error);
      } finally {
        setSending(false);
      }
    },
    [handleCommand, session, sendCopilot, printError],
  );

  /* ---- send an initial prompt from the command line ---- */
  const sentInitial = useRef(false);
  useEffect(() => {
    if (props.initialPrompt && props.initialPrompt !== "/" && !sentInitial.current) {
      sentInitial.current = true;
      void submit(props.initialPrompt);
    }
  }, [props.initialPrompt, submit]);

  /* ---- global keys ---- */
  useInput((input, key) => {
    if (key.ctrl && input.toLowerCase() === "c") {
      if (selection.current) {
        void copyText(selection.current).catch(printError);
        return;
      }
      if (key.shift) return;
      if (running) {
        stopRun();
        return;
      }
      if (exitArmed) exit();
      else {
        setExitArmed(true);
        setTimeout(() => setExitArmed(false), 2000);
      }
      return;
    }
    if (selecting && key.escape) {
      setSelecting(false);
      return;
    }
    if (overlay || prompt) return;
    if (key.ctrl && input === "r" && data.origin) {
      void syncCopilot(session);
      return;
    }
    const click = attachmentClick(input);
    if (click && sessionLink.current && savedSession && containsPoint(sessionLink.current, click, sessionWidth)) {
      showAttachment({ path: savedSession, file: true }, printError);
      return;
    }
    if (key.ctrl && input === "o" && (section === "Chat" || section === "Activity")) {
      setStepsExpanded(expanded => !expanded);
      return;
    }
    if (key.escape && draft.startsWith("/")) return;
    if (key.escape && running) stopRun();
    if (key.tab && key.shift) {
      const next = RUNTIME_MODES[(RUNTIME_MODES.indexOf(runtimeMode) + 1) % RUNTIME_MODES.length]!;
      chooseMode(next);
    }
  });

  /* ---- live area ---- */
  const elapsed = run ? Math.max(0, Math.floor((Date.now() - Date.parse(run.startedAt)) / 1000)) : 0;
  const pickerChoices = useMemo(() => modelChoices(providers), [providers]);

  return (
    <ClipboardContext.Provider value={clipboard}>
    <ThemeContext.Provider value={theme}>
      <Box flexDirection="column" width={columns} height={rows} overflow="hidden" backgroundColor={palettes[theme].background}>
        <Box paddingX={1} height={3} flexShrink={0} columnGap={2}>
          {showLogo && <Box width={12} paddingX={1} flexShrink={0} backgroundColor={palettes[theme].accent}>
            <Text color={palettes[theme].background} bold>{"▀▀█▀▀ █  █\n  █   ▀▀▀█\n  ▀      ▀"}</Text>
          </Box>}
          <Box width={headerWidth} flexDirection="column">
            <Text wrap="truncate-end">
              <Text bold>T4 Code</Text><Text dimColor> v{VERSION} · </Text>
              <Text bold>{data.title.replace(/\s+/g, " ")}</Text>
            </Text>
            <Text wrap="truncate-end"><Text tone="info">{replyLabel}</Text>
              {data.origin && <Text tone="success"> · Ctrl+R refresh</Text>}
            </Text>
            <WithWidth width={headerWidth}>
              {savedSession && existsSync(savedSession) ? <AttachmentLink label={session.id} suffix={pathSuffix}
                target={{ path: savedSession, file: true }} nativeFile
                register={node => { sessionLink.current = node; return () => { sessionLink.current = null; }; }} /> :
                <Text dimColor wrap="truncate-end">{session.id}{pathSuffix}</Text>}
            </WithWidth>
          </Box>
        </Box>
        <Workspace session={session} section={section} columns={columns} entries={entries}
          readmeChapter={readmeChapter} onChapter={setReadmeChapter} blocked={Boolean(overlay || prompt)}
          stepsExpanded={stepsExpanded} onAttachmentError={printError} />
        {running || sending ? (
          <Box marginTop={1}>
            <PulseText>{prompt !== undefined ? "Waiting for you…" : sending && !running ? "Starting…" : "Working…"}</PulseText>
            <Text dimColor>
              {" "}
              {elapsed > 0 ? `${elapsed}s · ` : ""}esc to interrupt
            </Text>
          </Box>
        ) : null}
        {copilotBusy !== undefined && (
          <Box marginTop={1}>
            <PulseText tone="info">{copilotBusy}</PulseText>
          </Box>
        )}
        {checkingProviders && <Box marginTop={1}><PulseText>Checking providers…</PulseText></Box>}
        <Box flexShrink={0} overflow="hidden" flexDirection="column">
          {prompt !== undefined ? (
            <PromptCard
              key={prompt.id}
              item={prompt}
              onApprove={(decision) => {
                answered.current.add(prompt.id);
                session.approve((prompt as { requestId: string }).requestId, decision).catch(printError);
                setVersion((v) => v + 1);
              }}
              onAnswer={(answers) => {
                answered.current.add(prompt.id);
                session.answer((prompt as { requestId: string }).requestId, answers as never).catch(printError);
                setVersion((v) => v + 1);
              }}
            />
          ) : overlay?.kind === "effort" && effort ? (
            <Picker title="Reasoning effort" options={effort.options.map(option => ({
              label: option.label, hint: option.description, value: option.id
            }))} numbered
              initialIndex={Math.max(0, effort.options.findIndex(option => option.id === getProviderOptionCurrentValue(effort, model)))}
              onPick={chooseEffort} onCancel={() => setOverlay(undefined)} />
          ) : overlay?.kind === "theme" ? (
            <Picker title="Terminal theme" numbered initialIndex={theme === "dark" ? 0 : 1}
              options={([{value:"dark",label:"Dark amber"},{value:"light",label:"Light amber"}] as const)}
              onPick={pickTheme} onCancel={() => setOverlay(undefined)} />
          ) : overlay?.kind === "model" ? (
            <ModelPicker
              providers={providers}
              choices={pickerChoices}
              current={session.usesLinkedCopilot ? COPILOT_RUN_MODEL : model}
              linkedCopilot={Boolean(data.origin)}
              onPick={(selection) => {
                setOverlay(undefined);
                chooseModel(selection);
              }}
              onCancel={() => setOverlay(undefined)}
            />
          ) : overlay?.kind === "mode" ? (
            <Picker
              title="Permission mode"
              subtitle="How much the agent may do without asking"
              numbered
              initialIndex={RUNTIME_MODES.indexOf(runtimeMode)}
              options={RUNTIME_MODES.map((m) => ({ label: m, hint: MODE_HELP[m], value: m }))}
              onPick={(m) => {
                setOverlay(undefined);
                chooseMode(m);
              }}
              onCancel={() => setOverlay(undefined)}
            />
          ) : overlay?.kind === "sessions" ? (
            <Picker
              title={`Sessions in ${basename(cwd) || cwd}`}
              options={overlay.options}
              onPick={(path) => {
                setOverlay(undefined);
                try {
                  const next = Session.load(engine, readSession(path));
                  switchSession(next, "resumed session");
                } catch (error) {
                  printError(error);
                }
              }}
              onCancel={() => setOverlay(undefined)}
            />
          ) : overlay?.kind === "copilot" ? (
            <Picker
              title="Microsoft Copilot chats"
              emptyLabel="Loading chats…"
              loading={overlay.options.length === 0}
              options={overlay.options}
              onPick={(chatId) => {
                setOverlay(undefined);
                void continueCopilotChat(chatId);
              }}
              onCancel={() => setOverlay(undefined)}
            />
          ) : null}
          {effort && !session.usesLinkedCopilot && !overlay && !prompt && !draft.startsWith("/") && rows >= 16 && (
            <Box justifyContent="flex-end" paddingX={1}><Text dimColor>◎ <Text>{effortLabel}</Text> · /effort</Text></Box>
          )}
          <Input
            commands={COMMANDS}
            initialValue={props.initialPrompt === "/" ? "/" : ""}
            active={overlay === undefined && prompt === undefined}
            placeholder={session.usesLinkedCopilot ? "Reply to Copilot…" : data.runs.length > 0 ? "Reply…" : "Ask about this workspace…"}
            history={history}
            onSubmit={(t) => void submit(t)}
            onChange={setDraft}
          />
          <Box paddingX={1} flexShrink={0}>
            {selecting ? <Text tone="accent" wrap="truncate-end">Drag to select · Ctrl+Shift+C copy · Esc return</Text> :
              exitArmed ? <Text tone="warning">Press Ctrl+C again to exit</Text> :
              <Text wrap="truncate-end">{session.usesLinkedCopilot ?
                <Text tone="muted">Ctrl+R refresh · /model    </Text> : <>
                  <Text bold tone={runtimeMode === "full-access" ? "warning" : "info"}>❯❯ {runtimeMode}</Text>
                  <Text dimColor> · /mode{interactionMode === "plan" ? " · plan on" : ""}    </Text>
                </>}
                <Text tone="accent">/</Text><Text dimColor> commands</Text>
                {!overlay && !prompt && columns >= 60 && <Text dimColor>    PgUp/PgDn scroll</Text>}
              </Text>}
          </Box>
        </Box>
      </Box>
    </ThemeContext.Provider>
    </ClipboardContext.Provider>
  );
}


const MODE_HELP: Record<RuntimeMode, string> = {
  "approval-required": "ask before edits and commands",
  "auto-accept-edits": "edit files freely, ask before commands",
  auto: "the provider decides what is safe",
  "full-access": "never ask",
};

function ProviderTable({ providers, home }: { providers: ReadonlyArray<ServerProvider>; home: string }) {
  const usable = new Set(modelChoices(providers).map((c) => c.provider.instanceId));
  return (
    <Box flexDirection="column" marginTop={1}>
      <Text bold>Providers</Text>
      {providers.map((p) => {
        const ok = usable.has(p.instanceId);
        const why = !p.installed
          ? "not installed"
          : p.auth.status === "unauthenticated"
            ? "not signed in"
            : p.status !== "ready"
              ? p.status
              : "ready";
        return (
          <Box key={p.instanceId} flexDirection="column">
            <Text>
              <Text tone={ok ? "success" : p.installed ? "warning" : "muted"}>{ok ? "●" : "○"}</Text>{" "}
              {providerLabel(p, p.instanceId).padEnd(16)}
              <Text dimColor>
                {why} · {p.models.length} models{p.version ? ` · v${p.version}` : ""}
              </Text>
            </Text>
            {!ok && p.installed && p.message ? (
              <Text dimColor wrap="truncate-end">
                {"   "}
                {p.message}
              </Text>
            ) : null}
          </Box>
        );
      })}
      <Text dimColor>
        Sign in with each provider's own CLI (for example `claude login`, `codex login`). Settings: {home}/settings.json
      </Text>
    </Box>
  );
}

function Help() {
  return (
    <Box flexDirection="column" marginTop={1}>
      <Text bold>Commands</Text>
      {COMMANDS.map((c) => (
        <Text key={c.name}>
          {"  "}
          <Text tone="accent">{c.name}</Text>
          {c.args ? <Text dimColor> {c.args}</Text> : null}
          <Text dimColor> — {c.help}</Text>
        </Text>
      ))}
      <Text dimColor>  Other /commands (like /compact) go to the agent as typed.</Text>
      <Text bold>Keys</Text>
      <Text dimColor>  Enter send · \ + Enter or Alt+Enter new line · ↑↓ history · Tab complete</Text>
      <Text dimColor>  In the input, Shift+←/→ select · Ctrl+A select all · Ctrl+C copy · Ctrl+V paste</Text>
      <Text dimColor>  /select for mouse selection · Ctrl+Shift+C/V terminal copy/paste</Text>
      <Text dimColor>  Esc interrupt · Shift+Tab cycle permission mode · Ctrl+C twice exit</Text>
    </Box>
  );
}

function ModelPicker({
  providers,
  choices,
  current,
  linkedCopilot,
  onPick,
  onCancel,
}: {
  providers: ReadonlyArray<ServerProvider>;
  choices: ReturnType<typeof modelChoices>;
  current: ModelSelection | undefined;
  linkedCopilot: boolean;
  onPick: (selection: ModelSelection) => void;
  onCancel: () => void;
}) {
  const options = choices.map((choice) => ({
    group: providerLabel(choice.provider, choice.provider.instanceId),
    label: choice.name,
    hint: `${choice.slug}${choice.isDefault ? " · default" : ""}${current?.instanceId === choice.provider.instanceId && current.model === choice.slug ? " · current" : ""}`,
    value: { instanceId: choice.provider.instanceId, model: choice.slug } as ModelSelection,
  }));
  if (linkedCopilot) options.unshift({
    group: "Linked chat", label: "Microsoft Copilot", hint: current === COPILOT_RUN_MODEL ? "current" : "", value: COPILOT_RUN_MODEL,
  });
  const index = Math.max(
    0,
    options.findIndex((o) => o.value.instanceId === current?.instanceId && o.value.model === current?.model),
  );
  const ready = new Set(choices.map((c) => c.provider.instanceId)).size;
  return (
    <Picker
      title="Choose a model"
      subtitle={`${ready} of ${providers.length} providers ready · /providers shows why the rest are not`}
      options={options}
      initialIndex={index}
      onPick={onPick}
      onCancel={onCancel}
      height={14}
    />
  );
}

function PromptCard({
  item,
  onApprove,
  onAnswer,
}: {
  item: TurnItem;
  onApprove: (decision: "accept" | "acceptForSession" | "acceptAlways" | "decline" | "cancel") => void;
  onAnswer: (answers: Record<string, unknown>) => void;
}) {
  if (item.type === "user_input_request") {
    return <QuestionFlow questions={item.questions} onDone={onAnswer} />;
  }
  if (item.type !== "approval_request") return null;
  const options =
    item.options && item.options.length > 0
      ? item.options.map((o) => ({ label: o.label, hint: o.warning, value: o.decision }))
      : [
          { label: "Yes", value: "accept" as const },
          { label: "Yes, and don't ask again this session", value: "acceptForSession" as const },
          { label: "No, tell the agent what to do differently", value: "decline" as const },
        ];
  const kind: Record<string, string> = {
    command: "Run a command",
    "file-read": "Read a file",
    "file-change": "Change files",
    "mcp-elicitation": "MCP request",
    permission: "Permission",
  };
  return (
    <Picker
      title={`⚠ ${kind[item.requestKind] ?? "Permission"}${item.appName ? ` · ${item.appName}` : ""}`}
      subtitle={[item.prompt ?? item.title ?? "", item.reason ?? ""].filter(Boolean).join("\n")}
      options={options}
      numbered
      tone="warning"
      onPick={onApprove}
    />
  );
}

function relativeTime(ms: number): string {
  if (!Number.isFinite(ms) || ms === 0) return "";
  const seconds = Math.floor((Date.now() - ms) / 1000);
  if (seconds < 60) return "just now";
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ago`;
  if (seconds < 86_400) return `${Math.floor(seconds / 3600)}h ago`;
  return `${Math.floor(seconds / 86_400)}d ago`;
}
