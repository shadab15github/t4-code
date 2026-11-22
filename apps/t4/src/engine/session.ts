/**
 * One chat session: T4's own orchestrator.
 *
 * T3 Code's orchestrator is event-sourced into SQLite. T4 keeps the whole session in memory and
 * writes it to `.t4/sessions/<id>.json` (see store/sessionFile.ts). Talking to the agent goes
 * through the same driver interface T3 uses (`ProviderAdapterV2` from provider-core):
 *
 *   openSession   start or reattach the provider's process for this session
 *   ensureThread  create the native conversation (or resumeThread to reopen a saved one)
 *   startTurn     send a user message; the reply arrives on the session's event stream
 *   steerTurn     add a message to the turn that is running
 *   interruptTurn stop the running turn
 *   respondToRuntimeRequest   answer an approval or a question
 *
 * Switching to another provider mid-session starts a new native conversation there and hands
 * it the earlier transcript as context in front of the next message, as T3 does when a provider
 * cannot import history.
 */
import { randomUUID } from "node:crypto";

import type {
  ModelSelection,
  OrchestrationV2AppThread,
  ProviderApprovalDecision,
  ProviderInteractionMode,
  ProviderUserInputAnswers,
  RuntimeMode,
} from "@t3tools/contracts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import {
  newSessionId,
  writeSession,
  type ProviderThread,
  type RunRecord,
  type RuntimeRequest,
  type SessionData,
  type TurnItem,
} from "../store/sessionFile.ts";
import type { Engine } from "./engine.ts";

type AdapterSession = ProviderAdapter.ProviderAdapterV2SessionRuntime;
type AdapterEvent = ProviderAdapter.ProviderAdapterV2Event;

interface Live {
  readonly instanceId: string;
  readonly scope: Scope.Closeable;
  readonly session: AdapterSession;
  /** Transcript to put in front of the next message: set after a switch to this provider. */
  pendingContext: string;
}

/** Characters of earlier transcript handed to a provider the session switches to. */
const HANDOFF_BUDGET = 40_000;

const id = (prefix: string) => `${prefix}:${randomUUID()}` as never;

export interface NewSessionInput {
  readonly cwd: string;
  readonly model: ModelSelection;
  readonly runtimeMode: RuntimeMode;
  readonly interactionMode: ProviderInteractionMode;
}

export class Session {
  private live: Live | undefined;
  private opening: Promise<Live> | undefined;
  private readonly listeners = new Set<() => void>();
  private saveTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly runIdsByProviderTurn = new Map<string, string>();
  /** The running provider turn, needed to steer or interrupt it. */
  private activeProviderTurnId: string | undefined;
  /** Messages typed while a turn runs on a provider that cannot steer; sent when it ends. */
  private readonly queue: string[] = [];
  private closed = false;
  /** Bumped on every change, so screens can tell a new state from an old one. */
  version = 0;

  private readonly engine: Engine;
  readonly data: SessionData;
  /** False until the first message, so empty sessions leave no file behind. */
  private persisted: boolean;

  private constructor(engine: Engine, data: SessionData, persisted: boolean) {
    this.engine = engine;
    this.data = data;
    this.persisted = persisted;
  }

  static create(engine: Engine, input: NewSessionInput): Session {
    const now = new Date().toISOString();
    return new Session(
      engine,
      {
        id: newSessionId(),
        title: "New session",
        cwd: input.cwd,
        createdAt: now,
        updatedAt: now,
        model: input.model,
        runtimeMode: input.runtimeMode,
        interactionMode: input.interactionMode,
        runs: [],
        items: [],
        requests: [],
        provider: null,
      },
      false,
    );
  }

  static load(engine: Engine, data: SessionData): Session {
    // A run still marked running was cut off when T4 last exited.
    for (const run of data.runs) {
      if (run.status === "running") {
        run.status = "interrupted";
        run.completedAt ??= data.updatedAt;
        run.failure ??= "T4 exited while this turn was running.";
      }
    }
    // So were its questions: the agent that asked them is gone.
    const now = DateTime.nowUnsafe();
    data.requests = data.requests.map((request) =>
      request.status === "pending" ? { ...request, status: "cancelled", resolvedAt: now } : request,
    );
    data.items = data.items.map((item) =>
      (item.type === "approval_request" || item.type === "user_input_request") &&
      (item.status === "pending" || item.status === "waiting")
        ? { ...item, status: "cancelled", completedAt: now, updatedAt: now }
        : item,
    );
    return new Session(engine, data, true);
  }

  get id() {
    return this.data.id;
  }

  get activeRun(): RunRecord | undefined {
    const last = this.data.runs.at(-1);
    return last?.status === "running" ? last : undefined;
  }

  get latestRun(): RunRecord | undefined {
    return this.data.runs.at(-1);
  }

  /** Top-level items of this session (sub-agent work hangs under its parent item). */
  get items(): ReadonlyArray<TurnItem> {
    return this.data.items.filter((item) => item.threadId === this.data.id && item.parentItemId === null);
  }

  request(requestId: string): RuntimeRequest | undefined {
    return this.data.requests.find((request) => request.id === requestId);
  }

  /** Approval and question cards still waiting for an answer. */
  get pendingPrompts(): TurnItem[] {
    return this.items.filter((item) => {
      if (item.type !== "approval_request" && item.type !== "user_input_request") return false;
      const request = this.request(item.requestId);
      return request === undefined ? item.status === "pending" || item.status === "waiting" : request.status === "pending";
    });
  }

  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /* ---------------------------------------------------------------- */
  /* Commands                                                         */
  /* ---------------------------------------------------------------- */

  /** Sends a message: starts a turn, or steers the running one. */
  async send(text: string): Promise<void> {
    if (this.activeRun !== undefined) return this.steer(text);
    await this.startRun(text);
  }

  async stop(): Promise<void> {
    this.queue.length = 0;
    const run = this.activeRun;
    if (run === undefined) return;
    const live = this.live;
    const thread = this.data.provider?.thread;
    if (live === undefined || thread == null || this.activeProviderTurnId === undefined) {
      this.finishRun(run, "interrupted", "Stopped before the provider started.");
      return;
    }
    await this.engine
      .run(
        live.session.interruptTurn({
          providerThread: thread,
          providerTurnId: this.activeProviderTurnId as never,
        }),
      )
      .catch((error) => {
        this.finishRun(run, "interrupted", `Stop failed: ${describeError(error)}`);
      });
  }

  async approve(requestId: string, decision: ProviderApprovalDecision): Promise<void> {
    const live = this.requireLive();
    await this.engine.run(live.session.respondToRuntimeRequest({ requestId: requestId as never, decision }));
    await this.settleRequest(requestId, "resolved", { decision });
  }

  async answer(requestId: string, answers: ProviderUserInputAnswers): Promise<void> {
    const live = this.requireLive();
    await this.engine.run(live.session.respondToRuntimeRequest({ requestId: requestId as never, answers }));
    await this.settleRequest(requestId, "resolved", { answers });
  }

  /**
   * Records the outcome of an approval or question. Drivers only pass the answer on to the
   * agent; recording it is the orchestrator's job (T3 does it in its event store).
   */
  private async settleRequest(
    requestId: string,
    status: "resolved" | "cancelled",
    outcome: { decision?: ProviderApprovalDecision; answers?: ProviderUserInputAnswers } = {},
  ) {
    const now = await this.engine.run(DateTime.now);
    const index = this.data.requests.findIndex((request) => request.id === requestId);
    if (index !== -1) {
      this.data.requests[index] = { ...this.data.requests[index]!, status, resolvedAt: now, ...outcome };
    }
    for (const [i, item] of this.data.items.entries()) {
      if ((item.type === "approval_request" || item.type === "user_input_request") && item.requestId === requestId) {
        this.data.items[i] = { ...item, status: status === "resolved" ? "completed" : "cancelled", completedAt: now, updatedAt: now };
      }
    }
    this.touch(true);
  }

  /** Takes effect from the next turn; a switch to another provider happens then too. */
  setModel(model: ModelSelection) {
    this.data.model = model;
    this.touch();
  }

  setRuntimeMode(mode: RuntimeMode) {
    this.data.runtimeMode = mode;
    this.touch();
  }

  setInteractionMode(mode: ProviderInteractionMode) {
    this.data.interactionMode = mode;
    this.touch();
  }

  async close(): Promise<void> {
    this.closed = true;
    this.flush();
    await this.closeLive();
  }

  /* ---------------------------------------------------------------- */
  /* Turns                                                            */
  /* ---------------------------------------------------------------- */

  private async startRun(text: string) {
    const model = this.data.model;
    const now = new Date().toISOString();
    const run: RunRecord = {
      id: id("run"),
      ordinal: this.data.runs.length + 1,
      status: "running",
      model,
      startedAt: now,
      completedAt: null,
      failure: null,
    };
    this.data.runs.push(run);
    if (this.data.runs.length === 1) this.data.title = titleFrom(text);
    const messageId = id("message");
    this.upsertItem(await this.userMessageItem(run, messageId, text));
    this.persisted = true;
    this.touch(true);

    try {
      const live = await this.ensureLive(model);
      const link = this.data.provider!;
      const thread = link.thread!;
      link.turnCount += 1;
      const context = live.pendingContext;
      live.pendingContext = "";
      const messageText = context === "" ? text : `${context}\n\nUser message:\n${text}`;
      await this.engine.run(
        live.session.startTurn({
          appThread: await this.appThread(thread),
          threadId: this.data.id as never,
          runId: run.id as never,
          runOrdinal: run.ordinal,
          providerTurnOrdinal: link.turnCount,
          nativeThreadHasTurns: link.turnCount > 1,
          attemptId: id("attempt"),
          rootNodeId: id("node"),
          providerThread: thread,
          message: { messageId, text: messageText, attachments: [], createdBy: "user", creationSource: "web" },
          ...(context === "" ? {} : { inlineContextLength: messageText.length - text.length }),
          modelSelection: model,
          runtimePolicy: this.runtimePolicy(),
        }),
      );
    } catch (error) {
      this.finishRun(run, "failed", describeError(error));
    }
  }

  private async steer(text: string) {
    const live = this.live;
    const run = this.activeRun;
    const thread = this.data.provider?.thread;
    if (live === undefined || run === undefined || thread == null || this.activeProviderTurnId === undefined) {
      this.queue.push(text);
      return;
    }
    const messageId = id("message");
    this.upsertItem(await this.userMessageItem(run, messageId, text, "steer"));
    this.touch(true);
    await this.engine
      .run(
        live.session.steerTurn({
          threadId: this.data.id as never,
          runId: run.id as never,
          providerThread: thread,
          providerTurnId: this.activeProviderTurnId as never,
          message: { messageId, text, attachments: [], createdBy: "user", creationSource: "web" },
        }),
      )
      .catch(() => {
        // This provider cannot add to a running turn; send it as the next turn instead.
        this.data.items = this.data.items.filter((item) => !(item.type === "user_message" && item.messageId === messageId));
        this.queue.push(text);
        this.touch();
      });
  }

  private finishRun(run: RunRecord, status: RunRecord["status"], failure: string | null) {
    if (run.status !== "running") return;
    // Work a provider left marked as running when its turn ended is over too.
    const settledAs = status === "completed" ? "completed" : status === "failed" ? "failed" : "interrupted";
    this.data.items = this.data.items.map((item) => {
      if (item.runId !== run.id || item.type === "approval_request" || item.type === "user_input_request") return item;
      const streaming = "streaming" in item && item.streaming === true;
      if (!streaming && item.status !== "running" && item.status !== "pending") return item;
      return { ...item, status: settledAs, ...(streaming ? { streaming: false } : {}) } as TurnItem;
    });
    // Questions left open when a turn ends can no longer be answered.
    for (const item of this.data.items) {
      if ((item.type === "approval_request" || item.type === "user_input_request") && item.runId === run.id) {
        if (this.request(item.requestId)?.status === "pending" || item.status === "pending" || item.status === "waiting") {
          void this.settleRequest(item.requestId, "cancelled");
        }
      }
    }
    run.status = status;
    run.completedAt = new Date().toISOString();
    run.failure = failure;
    this.activeProviderTurnId = undefined;
    this.touch(true);
    const next = this.queue.shift();
    if (next !== undefined && !this.closed) void this.startRun(next);
  }

  /* ---------------------------------------------------------------- */
  /* The provider process                                             */
  /* ---------------------------------------------------------------- */

  private requireLive(): Live {
    if (this.live === undefined) throw new Error("The agent is not running.");
    return this.live;
  }

  private async ensureLive(model: ModelSelection): Promise<Live> {
    if (this.live?.instanceId === model.instanceId) return this.live;
    if (this.opening !== undefined) {
      const opening = await this.opening;
      if (opening.instanceId === model.instanceId) return opening;
    }
    await this.closeLive();
    this.opening = this.openLive(model).finally(() => {
      this.opening = undefined;
    });
    this.live = await this.opening;
    return this.live;
  }

  private async openLive(model: ModelSelection): Promise<Live> {
    const instance = await this.engine.run(this.engine.instance(model.instanceId));
    if (instance === undefined || !instance.enabled) {
      throw new Error(`Provider ${model.instanceId} is not available. Run /providers to see what is.`);
    }
    const adapter = instance.orchestrationAdapter;
    const previous = this.data.provider;
    const sameProvider = previous?.instanceId === model.instanceId;
    const threadId = this.data.id as never;
    const runtimePolicy = this.runtimePolicy();
    const self = this;

    return this.engine.run(
      Effect.gen(function* () {
        const scope = yield* Scope.make();
        const session = yield* adapter
          .openSession({
            threadId,
            providerSessionId: (sameProvider && previous?.session ? previous.session.id : id("session")) as never,
            modelSelection: model,
            runtimePolicy,
            ...(sameProvider && previous?.session ? { resumeFromSession: previous.session } : {}),
          })
          .pipe(Scope.provide(scope));
        yield* Stream.runForEach(session.events, (event) => Effect.sync(() => self.onEvent(event))).pipe(
          Effect.catchCause((cause) => Effect.sync(() => self.onStreamEnd(cause))),
          Effect.forkIn(scope),
        );

        let thread: ProviderThread | undefined;
        let resumed = false;
        if (sameProvider && previous?.thread) {
          const exit = yield* Effect.exit(
            session.resumeThread({ providerThread: previous.thread, threadId, modelSelection: model, runtimePolicy }),
          );
          if (Exit.isSuccess(exit)) {
            thread = exit.value;
            resumed = true;
          }
        }
        if (thread === undefined) {
          thread = yield* session.ensureThread({
            threadId,
            title: self.data.title,
            modelSelection: model,
            runtimePolicy,
            providerSessionId: session.providerSessionId,
          });
        }
        self.data.provider = {
          instanceId: model.instanceId,
          session: session.providerSession,
          thread,
          turnCount: resumed ? (previous?.turnCount ?? 0) : 0,
        };
        // A new native conversation knows nothing yet: hand it what was said before.
        const pendingContext = resumed ? "" : self.handoffContext();
        return { instanceId: model.instanceId, scope, session, pendingContext } satisfies Live;
      }),
    );
  }

  private async closeLive() {
    const live = this.live;
    this.live = undefined;
    if (live === undefined) return;
    await this.engine.run(Scope.close(live.scope, Exit.void)).catch(() => undefined);
  }

  private onStreamEnd(cause: unknown) {
    const run = this.activeRun;
    if (run !== undefined) this.finishRun(run, "failed", `The provider stopped: ${describeError(cause)}`);
    // The next message reopens the provider.
    const live = this.live;
    this.live = undefined;
    if (live !== undefined) this.engine.fork(Scope.close(live.scope, Exit.void));
  }

  /* ---------------------------------------------------------------- */
  /* Provider events                                                  */
  /* ---------------------------------------------------------------- */

  private onEvent(event: AdapterEvent) {
    switch (event.type) {
      case "turn_item.updated":
        this.upsertItem(event.turnItem);
        this.touch();
        return;
      case "runtime_request.updated": {
        const index = this.data.requests.findIndex((request) => request.id === event.runtimeRequest.id);
        if (index === -1) this.data.requests.push(event.runtimeRequest);
        else this.data.requests[index] = event.runtimeRequest;
        this.touch(true);
        return;
      }
      case "provider_thread.updated":
        if (this.data.provider && this.data.provider.thread?.id === event.providerThread.id) {
          this.data.provider.thread = event.providerThread;
          this.touch();
        }
        return;
      case "provider_session.updated":
        if (this.data.provider && this.data.provider.instanceId === event.providerSession.providerInstanceId) {
          this.data.provider.session = event.providerSession;
        }
        return;
      case "provider_turn.updated": {
        const turn = event.providerTurn;
        if (turn.status === "running" || turn.status === "pending") this.activeProviderTurnId = turn.id;
        return;
      }
      case "turn.terminal": {
        const run = this.activeRun;
        if (run === undefined) return;
        if (event.status === "failed") {
          this.finishRun(run, "failed", event.failure.message);
        } else {
          this.finishRun(run, event.status, event.reason ?? null);
        }
        return;
      }
      default:
        return;
    }
  }

  private upsertItem(item: TurnItem) {
    const index = this.data.items.findIndex((existing) => existing.id === item.id);
    if (index === -1) this.data.items.push(item);
    else this.data.items[index] = item;
  }

  /* ---------------------------------------------------------------- */
  /* Helpers                                                          */
  /* ---------------------------------------------------------------- */

  private runtimePolicy() {
    return {
      runtimeMode: this.data.runtimeMode,
      interactionMode: this.data.interactionMode,
      cwd: this.data.cwd,
    };
  }

  private async userMessageItem(run: RunRecord, messageId: string, text: string, intent: "turn_start" | "steer" = "turn_start") {
    const now = await this.engine.run(DateTime.now);
    return {
      type: "user_message",
      id: id("item"),
      threadId: this.data.id,
      runId: run.id,
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: this.data.items.length,
      status: "completed",
      title: null,
      startedAt: now,
      completedAt: now,
      updatedAt: now,
      createdBy: "user",
      creationSource: "web",
      messageId,
      inputIntent: intent,
      text,
      attachments: [],
    } as unknown as TurnItem;
  }

  private async appThread(thread: ProviderThread): Promise<OrchestrationV2AppThread> {
    const created = DateTime.makeUnsafe(this.data.createdAt);
    const updated = DateTime.makeUnsafe(this.data.updatedAt);
    return {
      id: this.data.id,
      projectId: `project:${this.data.cwd}`,
      title: this.data.title,
      providerInstanceId: this.data.model.instanceId,
      modelSelection: this.data.model,
      runtimeMode: this.data.runtimeMode,
      interactionMode: this.data.interactionMode,
      branch: null,
      worktreePath: null,
      activeProviderThreadId: thread.id,
      lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: this.data.id },
      forkedFrom: null,
      createdAt: created,
      updatedAt: updated,
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      createdBy: "user",
      creationSource: "web",
    } as unknown as OrchestrationV2AppThread;
  }

  /** The conversation so far, newest last, within the handoff budget. */
  private handoffContext(): string {
    const lines: string[] = [];
    for (const item of this.items) {
      if (item.type === "user_message") lines.push(`User: ${item.text}`);
      else if (item.type === "assistant_message" && item.text.trim() !== "") lines.push(`Assistant: ${item.text}`);
    }
    // The newest message is the one being sent now; it is not history.
    lines.pop();
    if (lines.length === 0) return "";
    let transcript = lines.join("\n\n");
    if (transcript.length > HANDOFF_BUDGET) transcript = `…${transcript.slice(-HANDOFF_BUDGET)}`;
    return (
      "This conversation started with another model. Here is the transcript so far, for context. " +
      "Continue from it.\n\n<transcript>\n" +
      transcript +
      "\n</transcript>"
    );
  }

  /** Records a change, tells listeners, and schedules a save. `now` saves at once. */
  private touch(now = false) {
    this.version += 1;
    this.data.updatedAt = new Date().toISOString();
    for (const listener of this.listeners) listener();
    if (!this.persisted) return;
    if (now) {
      this.flush();
      return;
    }
    // Streaming changes many times a second; one write per 750 ms is plenty.
    this.saveTimer ??= setTimeout(() => this.flush(), 750);
  }

  flush() {
    if (this.saveTimer !== undefined) clearTimeout(this.saveTimer);
    this.saveTimer = undefined;
    if (!this.persisted) return;
    try {
      writeSession(this.data);
    } catch {
      // A full disk must not crash the chat; the next change retries.
    }
  }
}

function titleFrom(text: string): string {
  const line = text.trim().split("\n")[0]?.trim() ?? "";
  const title = line.length > 72 ? `${line.slice(0, 69)}...` : line;
  return title.length > 0 ? title : "New session";
}

export function describeError(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (error && typeof error === "object" && "message" in error) return String((error as { message: unknown }).message);
  return String(error);
}
