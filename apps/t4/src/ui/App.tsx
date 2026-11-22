/**
 * The interactive screen, in the Claude Code style: finished work prints into the normal
 * terminal scrollback (Ink's <Static>), and only the live part (streaming reply, spinner,
 * prompt box, footer) is redrawn.
 */
import { basename, relative } from "node:path";

import type { ModelSelection, ProviderInteractionMode, RuntimeMode, ServerProvider } from "@t3tools/contracts";
import { Box, Static, Text, useApp, useInput, useStdout } from "ink";
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";

import type { Engine } from "../engine/engine.ts";
import { Session } from "../engine/session.ts";
import { RUNTIME_MODES, describeModel, modelChoices, providerLabel, resolveModel } from "../models.ts";
import { savePrefs } from "../prefs.ts";
import { listSessions, readSession, sessionsDir, type TurnItem } from "../store/sessionFile.ts";
import { VERSION } from "../version.ts";
import { Input } from "./Input.tsx";
import { ItemView, isSettled } from "./items.tsx";
import { Picker, type PickerOption } from "./Picker.tsx";
import { QuestionFlow } from "./QuestionFlow.tsx";

export interface AppProps {
  readonly engine: Engine;
  readonly home: string;
  readonly session: Session;
  readonly initialPrompt?: string | undefined;
  /** Called with the session on screen whenever it changes, so bin.ts can close it on exit. */
  readonly onSessionChange: (session: Session) => void;
}

interface Entry {
  readonly key: string;
  readonly node: React.ReactNode;
}

type Overlay = { kind: "model" } | { kind: "mode" } | { kind: "sessions"; options: PickerOption<string>[] } | undefined;

const COMMANDS: ReadonlyArray<{ name: string; args?: string; help: string }> = [
  { name: "/model", args: "[name]", help: "Pick a provider and model" },
  { name: "/mode", args: "[mode]", help: "Permissions: approval-required, auto-accept-edits, auto, full-access" },
  { name: "/plan", help: "Toggle plan mode (agent plans before it edits)" },
  { name: "/new", help: "Start a new session (alias /clear)" },
  { name: "/sessions", help: "Resume another session from this folder (alias /resume)" },
  { name: "/stop", help: "Stop the running turn (or press Esc)" },
  { name: "/providers", help: "Check every provider again and show its status" },
  { name: "/status", help: "Show folder, session file and model" },
  { name: "/help", help: "Show this help" },
  { name: "/quit", help: "Exit (alias /exit, or Ctrl+C twice)" },
];

const SPINNER = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
const INITIAL_HISTORY_ITEMS = 40;

export function App(props: AppProps) {
  const { engine, home } = props;
  const cwd = engine.options.cwd;
  const { exit } = useApp();
  const { stdout } = useStdout();
  const rows = stdout.rows ?? 30;

  const [providers, setProviders] = useState<ReadonlyArray<ServerProvider>>(engine.providers);
  const [session, setSession] = useState<Session>(props.session);
  const [, setVersion] = useState(0);
  const [entries, setEntries] = useState<Entry[]>(() => [
    { key: "header", node: <Header cwd={cwd} providers={engine.providers} model={props.session.data.model} /> },
  ]);
  const [overlay, setOverlay] = useState<Overlay>(undefined);
  const [draft, setDraft] = useState("");
  const [history, setHistory] = useState<string[]>([]);
  const [sending, setSending] = useState(false);
  const [frame, setFrame] = useState(0);
  const [exitArmed, setExitArmed] = useState(false);
  const committed = useRef(new Set<string>());
  const historyShownFor = useRef<string | undefined>(undefined);
  const answered = useRef(new Set<string>());
  const entryCounter = useRef(0);

  const print = useCallback((node: React.ReactNode) => {
    entryCounter.current += 1;
    const key = `note-${entryCounter.current}`;
    setEntries((current) => [...current, { key, node }]);
  }, []);
  const printError = useCallback(
    (error: unknown) => print(<Text color="red">✗ {error instanceof Error ? error.message : String(error)}</Text>),
    [print],
  );

  useEffect(() => engine.onProvidersChange(setProviders), [engine]);
  useEffect(() => {
    props.onSessionChange(session);
    return session.onChange(() => setVersion((v) => v + 1));
  }, [session, props.onSessionChange]);

  const data = session.data;
  const model = data.model;
  const runtimeMode = data.runtimeMode;
  const interactionMode = data.interactionMode;
  const run = session.activeRun;
  const running = run !== undefined;
  const items = session.items;
  const prompts = session.pendingPrompts.filter((item) => !answered.current.has(item.id));
  const prompt = prompts[0];

  /* ---- move settled items into scrollback, in order ---- */
  useEffect(() => {
    const fresh: Entry[] = [];
    let candidates: ReadonlyArray<TurnItem> = items;
    if (historyShownFor.current !== session.id) {
      // First view of a resumed session: show only its recent history.
      historyShownFor.current = session.id;
      if (items.length > INITIAL_HISTORY_ITEMS) {
        const skipped = items.slice(0, items.length - INITIAL_HISTORY_ITEMS);
        for (const item of skipped) committed.current.add(item.id);
        candidates = items.slice(-INITIAL_HISTORY_ITEMS);
        fresh.push({
          key: `skip-${session.id}`,
          node: <Text dimColor>… {skipped.length} earlier items (all of them are in the session file)</Text>,
        });
      }
    }
    for (const item of candidates) {
      if (committed.current.has(item.id)) continue;
      const request = "requestId" in item ? session.request(item.requestId as string) : undefined;
      if (!isSettled(item, request) && running) break;
      if (!isSettled(item, request) && (item.type === "approval_request" || item.type === "user_input_request")) break;
      committed.current.add(item.id);
      fresh.push({ key: item.id, node: <ItemView item={item} request={request} /> });
    }
    const failure = !running ? session.latestRun : undefined;
    if (failure && failure.status !== "completed" && !committed.current.has(`failure-${failure.id}`)) {
      committed.current.add(`failure-${failure.id}`);
      fresh.push({
        key: `failure-${failure.id}`,
        node:
          failure.status === "failed" ? (
            <Text color="red">✗ {failure.failure ?? "The turn failed."}</Text>
          ) : (
            <Text color="yellow">■ Stopped{failure.failure ? `: ${failure.failure}` : ""}</Text>
          ),
      });
    }
    if (fresh.length > 0) setEntries((current) => [...current, ...fresh]);
  });

  /* ---- spinner ---- */
  useEffect(() => {
    if (!running && !sending) return;
    const timer = setInterval(() => setFrame((f) => f + 1), 100);
    return () => clearInterval(timer);
  }, [running, sending]);

  /* ---- actions ---- */
  const stopRun = useCallback(() => {
    session.stop().catch(printError);
  }, [session, printError]);

  const switchSession = useCallback(
    (next: Session, label: string) => {
      const previous = session;
      void previous.close();
      setSession(next);
      print(<Text dimColor>── {label} ──</Text>);
    },
    [session, print],
  );

  const chooseModel = useCallback(
    (selection: ModelSelection) => {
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
        hint: `${relativeTime(Date.parse(s.updatedAt))} · ${s.runCount} turn${s.runCount === 1 ? "" : "s"} · ${s.model?.model ?? ""}`,
        value: s.path,
      })),
    });
  }, [cwd, session.id, print]);

  const showProviders = useCallback(async () => {
    print(<Text dimColor>Checking providers…</Text>);
    try {
      const fresh = await engine.refreshProviders();
      print(<ProviderTable providers={fresh} home={home} />);
    } catch (error) {
      printError(error);
    }
  }, [engine, home, print, printError]);

  const handleCommand = useCallback(
    (text: string): boolean => {
      const [name = "", ...rest] = text.trim().split(/\s+/);
      const arg = rest.join(" ");
      switch (name.toLowerCase()) {
        case "/help":
        case "/?":
          print(<Help />);
          return true;
        case "/model":
        case "/models": {
          if (arg) {
            const selection = resolveModel(providers, arg);
            if (selection) chooseModel(selection);
            else print(<Text color="red">No model matches “{arg}”. Try /model to browse.</Text>);
          } else setOverlay({ kind: "model" });
          return true;
        }
        case "/mode":
        case "/permissions": {
          if (arg) {
            const mode = RUNTIME_MODES.find((m) => m === arg || m.startsWith(arg));
            if (mode) chooseMode(mode);
            else print(<Text color="red">Modes: {RUNTIME_MODES.join(", ")}</Text>);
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
    [providers, chooseModel, chooseMode, interactionMode, session, newSession, openSessions, stopRun, showProviders, print, cwd, data, model, runtimeMode, home, exit],
  );

  const submit = useCallback(
    async (raw: string) => {
      const text = raw.trim();
      if (text.length === 0) return;
      setHistory((h) => (h.at(-1) === text ? h : [...h, text]));
      if (text.startsWith("/") && handleCommand(text)) return;
      setSending(true);
      try {
        await session.send(text);
      } catch (error) {
        printError(error);
      } finally {
        setSending(false);
      }
    },
    [handleCommand, session, printError],
  );

  /* ---- send an initial prompt from the command line ---- */
  const sentInitial = useRef(false);
  useEffect(() => {
    if (props.initialPrompt && !sentInitial.current) {
      sentInitial.current = true;
      void submit(props.initialPrompt);
    }
  }, [props.initialPrompt, submit]);

  /* ---- global keys ---- */
  useInput((input, key) => {
    if (key.ctrl && input === "c") {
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
    if (key.escape && overlay === undefined && prompt === undefined && running) stopRun();
    if (key.tab && key.shift && overlay === undefined) {
      const next = RUNTIME_MODES[(RUNTIME_MODES.indexOf(runtimeMode) + 1) % RUNTIME_MODES.length]!;
      chooseMode(next);
    }
  });

  /* ---- live area ---- */
  const liveBudget = Math.max(6, rows - 12);
  const liveItems = items.filter(
    (item) => !committed.current.has(item.id) && item.type !== "approval_request" && item.type !== "user_input_request",
  );
  const hints =
    draft.startsWith("/") && !draft.includes(" ")
      ? COMMANDS.filter((c) => c.name.startsWith(draft.toLowerCase())).slice(0, 6)
      : [];
  const elapsed = run ? Math.max(0, Math.floor((Date.now() - Date.parse(run.startedAt)) / 1000)) : 0;
  const pickerChoices = useMemo(() => modelChoices(providers), [providers]);

  return (
    <>
      <Static items={entries}>
        {(entry) => (
          <Box key={entry.key} flexDirection="column">
            {entry.node}
          </Box>
        )}
      </Static>
      <Box flexDirection="column">
        {liveItems.map((item) => (
          <ItemView key={item.id} item={item} live maxLines={liveBudget} />
        ))}
        {running || sending ? (
          <Box marginTop={1}>
            <Text color="magenta">
              {SPINNER[frame % SPINNER.length]} {prompt !== undefined ? "Waiting for you…" : sending && !running ? "Starting…" : "Working…"}
            </Text>
            <Text dimColor>
              {" "}
              {elapsed > 0 ? `${elapsed}s · ` : ""}esc to interrupt
            </Text>
          </Box>
        ) : null}
        <Box marginTop={1} flexDirection="column">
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
          ) : overlay?.kind === "model" ? (
            <ModelPicker
              providers={providers}
              choices={pickerChoices}
              current={model}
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
              filterable={false}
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
                  switchSession(Session.load(engine, readSession(path)), "resumed session");
                } catch (error) {
                  printError(error);
                }
              }}
              onCancel={() => setOverlay(undefined)}
            />
          ) : (
            <Input
              active={overlay === undefined && prompt === undefined}
              placeholder={data.runs.length > 0 ? "Reply…  (/help for commands)" : "Ask anything…  (/help for commands)"}
              history={history}
              onSubmit={(t) => void submit(t)}
              onChange={setDraft}
              onTab={(text) => {
                if (!text.startsWith("/")) return undefined;
                const match = COMMANDS.find((c) => c.name.startsWith(text.toLowerCase()));
                return match ? `${match.name} ` : undefined;
              }}
            />
          )}
          {hints.length > 0 && overlay === undefined ? (
            <Box flexDirection="column" paddingLeft={2}>
              {hints.map((c) => (
                <Text key={c.name}>
                  <Text color="cyan">{c.name}</Text>
                  {c.args ? <Text dimColor> {c.args}</Text> : null}
                  <Text dimColor> — {c.help}</Text>
                </Text>
              ))}
            </Box>
          ) : null}
          <Footer
            providers={providers}
            model={model}
            runtimeMode={runtimeMode}
            interactionMode={interactionMode}
            folder={basename(cwd) || cwd}
            title={data.runs.length > 0 ? data.title : undefined}
            exitArmed={exitArmed}
          />
        </Box>
      </Box>
    </>
  );
}

const MODE_HELP: Record<RuntimeMode, string> = {
  "approval-required": "ask before edits and commands",
  "auto-accept-edits": "edit files freely, ask before commands",
  auto: "the provider decides what is safe",
  "full-access": "never ask",
};

function Header({ cwd, providers, model }: { cwd: string; providers: ReadonlyArray<ServerProvider>; model: ModelSelection }) {
  const usable = new Set(modelChoices(providers).map((c) => c.provider.instanceId));
  return (
    <Box flexDirection="column" borderStyle="round" borderColor="magenta" paddingX={1} marginBottom={1}>
      <Text>
        <Text color="magenta" bold>
          ✻ T4 Code
        </Text>
        <Text dimColor> v{VERSION}</Text>
      </Text>
      <Text>
        <Text dimColor>folder </Text>
        {cwd}
      </Text>
      <Text>
        <Text dimColor>model </Text>
        {describeModel(providers, model)}
        <Text dimColor>
          {" "}
          · {modelChoices(providers).length} models from {usable.size} providers
        </Text>
      </Text>
      <Text dimColor>chats are saved in .t4/sessions · /help for commands · esc to interrupt</Text>
    </Box>
  );
}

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
              <Text color={ok ? "green" : p.installed ? "yellow" : "gray"}>{ok ? "●" : "○"}</Text>{" "}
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

function Footer({
  providers,
  model,
  runtimeMode,
  interactionMode,
  folder,
  title,
  exitArmed,
}: {
  providers: ReadonlyArray<ServerProvider>;
  model: ModelSelection;
  runtimeMode: RuntimeMode;
  interactionMode: ProviderInteractionMode;
  folder: string;
  title: string | undefined;
  exitArmed: boolean;
}) {
  if (exitArmed) return <Text color="yellow"> Press Ctrl+C again to exit</Text>;
  return (
    <Box paddingX={1} justifyContent="space-between">
      <Text dimColor wrap="truncate-end">
        <Text color="cyan">{describeModel(providers, model)}</Text>
        {" · "}
        <Text color={runtimeMode === "full-access" ? "red" : runtimeMode === "approval-required" ? "green" : "yellow"}>
          {runtimeMode}
        </Text>
        {interactionMode === "plan" ? <Text color="magenta"> · plan mode</Text> : null}
        <Text dimColor> (shift+tab)</Text>
      </Text>
      <Text dimColor wrap="truncate-start">
        {folder}
        {title ? ` › ${title.length > 40 ? `${title.slice(0, 39)}…` : title}` : ""}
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
          <Text color="cyan">{c.name}</Text>
          {c.args ? <Text dimColor> {c.args}</Text> : null}
          <Text dimColor> — {c.help}</Text>
        </Text>
      ))}
      <Text dimColor>  Other /commands (like /compact) go to the agent as typed.</Text>
      <Text bold>Keys</Text>
      <Text dimColor>  Enter send · \ + Enter or Alt+Enter new line · ↑↓ history · Tab complete</Text>
      <Text dimColor>  Esc interrupt · Shift+Tab cycle permission mode · Ctrl+C twice exit</Text>
    </Box>
  );
}

function ModelPicker({
  providers,
  choices,
  current,
  onPick,
  onCancel,
}: {
  providers: ReadonlyArray<ServerProvider>;
  choices: ReturnType<typeof modelChoices>;
  current: ModelSelection | undefined;
  onPick: (selection: ModelSelection) => void;
  onCancel: () => void;
}) {
  const options = choices.map((choice) => ({
    group: providerLabel(choice.provider, choice.provider.instanceId),
    label: choice.name,
    hint: `${choice.slug}${choice.isDefault ? " · default" : ""}${current?.instanceId === choice.provider.instanceId && current.model === choice.slug ? " · current" : ""}`,
    value: { instanceId: choice.provider.instanceId, model: choice.slug } as ModelSelection,
  }));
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
      filterable={false}
      color="yellow"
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
