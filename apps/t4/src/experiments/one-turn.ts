// Experiment: run one real turn through a T3 provider adapter, with no T3 server.
//   node src/experiments/one-turn.ts [instanceId] [model substring] [prompt]
import type { ModelSelection, ProjectId, ThreadId } from "@t3tools/contracts";
import * as ProviderInstanceRegistry from "@t3tools/server-providers/provider/ProviderInstanceRegistry.ts";
import * as ProviderRegistry from "@t3tools/server-providers/provider/ProviderRegistry.ts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as ManagedRuntime from "effect/ManagedRuntime";
import * as Stream from "effect/Stream";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";

import * as ProviderLayer from "../engine/providerLayer.ts";

const [instanceArg = "claudeAgent", modelArg = "haiku", prompt = "Reply with exactly: hello from t4"] =
  process.argv.slice(2);
const home = process.env.T4_HOME ?? join(tmpdir(), "t4-experiment-home");
const runtime = ManagedRuntime.make(ProviderLayer.make({ cwd: process.cwd(), home }));

const program = Effect.gen(function* () {
  const providers = yield* (yield* ProviderRegistry.ProviderRegistry).refresh();
  const provider = providers.find((p) => p.instanceId === instanceArg)!;
  const model = provider.models.find((m) => m.slug.includes(modelArg) || m.name.toLowerCase().includes(modelArg))!;
  console.log("using", provider.instanceId, model.slug);
  const instance = (yield* (yield* ProviderInstanceRegistry.ProviderInstanceRegistry).getInstance(provider.instanceId))!;
  const adapter = instance.orchestrationAdapter;

  const id = (prefix: string) => `${prefix}:${randomUUID()}`;
  const threadId = id("thread") as ThreadId;
  const modelSelection = { instanceId: provider.instanceId, model: model.slug } as ModelSelection;
  const runtimePolicy = { runtimeMode: "full-access", interactionMode: "default", cwd: process.cwd() } as const;
  const session = yield* adapter.openSession({
    threadId,
    providerSessionId: id("session") as never,
    modelSelection,
    runtimePolicy,
  });
  const providerThread = yield* session.ensureThread({ threadId, title: "Experiment", modelSelection, runtimePolicy });
  console.log("provider thread", providerThread.id, providerThread.nativeThreadRef);

  const now = yield* DateTime.now;
  const appThread = {
    id: threadId,
    projectId: "project:t4" as ProjectId,
    title: "Experiment",
    providerInstanceId: provider.instanceId,
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: providerThread.id,
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
    forkedFrom: null,
    createdAt: now,
    updatedAt: now,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    createdBy: "user",
    creationSource: "web",
  } as never;

  const events = yield* Stream.runForEach(session.events, (event) =>
    Effect.sync(() => {
      if (event.type === "turn_item.updated") {
        const item = event.turnItem as { type: string; text?: string; status: string; streaming?: boolean };
        console.log(`[item] ${item.type} ${item.status}${item.text ? ` ${JSON.stringify(item.text.slice(0, 80))}` : ""}`);
      } else if (event.type === "turn.terminal") {
        console.log("[terminal]", event.status, event.failure ?? "");
        throw new Error("done");
      } else console.log(`[${event.type}]`);
    }),
  ).pipe(Effect.catchDefect(() => Effect.void), Effect.forkChild);

  yield* session.startTurn({
    appThread,
    threadId,
    runId: id("run") as never,
    runOrdinal: 1,
    providerTurnOrdinal: 1,
    attemptId: id("attempt") as never,
    rootNodeId: id("node") as never,
    providerThread,
    message: { messageId: id("message") as never, text: prompt, attachments: [], createdBy: "user", creationSource: "web" },
    modelSelection,
    runtimePolicy,
  });
  yield* Fiber.join(events);
}).pipe(Effect.scoped);

const started = Date.now();
await runtime.runPromise(program).catch((error) => console.error("FAILED", error));
console.log(`took ${Date.now() - started} ms`);
await runtime.dispose();
