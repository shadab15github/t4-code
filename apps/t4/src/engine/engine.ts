/**
 * The T4 engine: one per T4 process.
 *
 * It owns the provider runtime (T3's drivers, built by providerLayer.ts), keeps the latest list
 * of providers and models, and creates sessions. Everything Effect-shaped stays behind `run`,
 * so the rest of T4 (the screen, print mode) works with plain promises and callbacks.
 */
import { mkdirSync } from "node:fs";
import { join } from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import type { ServerProvider } from "@t3tools/contracts";
import * as ProviderInstanceRegistry from "@t3tools/server-providers/provider/ProviderInstanceRegistry.ts";
import * as ProviderRegistry from "@t3tools/server-providers/provider/ProviderRegistry.ts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as ManagedRuntime from "effect/ManagedRuntime";
import * as Stream from "effect/Stream";

import * as ProviderLayer from "./providerLayer.ts";

export interface EngineOptions {
  readonly cwd: string;
  readonly home: string;
}

const makeLayer = (options: EngineOptions) => {
  const logsDir = join(options.home, "logs");
  mkdirSync(logsDir, { recursive: true });
  // Provider logs go to a file: anything printed would tear the terminal screen.
  const logger = Logger.layer([Logger.toFile(Logger.formatLogFmt, join(logsDir, "t4.log"))], {
    mergeWithExisting: false,
  }).pipe(Layer.provide(NodeServices.layer));
  return ProviderLayer.make(options).pipe(Layer.provideMerge(logger));
};

type EngineLayer = ReturnType<typeof makeLayer>;
export type EngineServices = Layer.Success<EngineLayer>;

export class Engine {
  private providerList: ReadonlyArray<ServerProvider> = [];
  private readonly providerListeners = new Set<(providers: ReadonlyArray<ServerProvider>) => void>();

  readonly options: EngineOptions;
  private readonly runtime: ManagedRuntime.ManagedRuntime<EngineServices, unknown>;

  private constructor(options: EngineOptions, runtime: ManagedRuntime.ManagedRuntime<EngineServices, unknown>) {
    this.options = options;
    this.runtime = runtime;
  }

  /** Builds the provider runtime and probes every provider once. */
  static async start(options: EngineOptions): Promise<Engine> {
    const engine = new Engine(options, ManagedRuntime.make(makeLayer(options)));
    await engine.refreshProviders();
    engine.followProviderChanges();
    return engine;
  }

  run<A, E>(effect: Effect.Effect<A, E, EngineServices>): Promise<A> {
    return this.runtime.runPromise(effect);
  }

  /** Runs `effect` in the background; failures are logged, never thrown. */
  fork(effect: Effect.Effect<unknown, unknown, EngineServices>): void {
    this.runtime.runFork(effect.pipe(Effect.catchCause((cause) => Effect.logError("t4 background task failed", cause))));
  }

  get providers(): ReadonlyArray<ServerProvider> {
    return this.providerList;
  }

  onProvidersChange(listener: (providers: ReadonlyArray<ServerProvider>) => void): () => void {
    this.providerListeners.add(listener);
    return () => this.providerListeners.delete(listener);
  }

  async refreshProviders(): Promise<ReadonlyArray<ServerProvider>> {
    const providers = await this.run(
      Effect.gen(function* () {
        const registry = yield* ProviderRegistry.ProviderRegistry;
        return yield* registry.refresh();
      }),
    );
    this.setProviders(providers);
    return providers;
  }

  /** The driver instance behind a provider, for sessions to talk to. */
  instance(instanceId: string) {
    return Effect.gen(function* () {
      const registry = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
      return yield* registry.getInstance(instanceId as never);
    });
  }

  async dispose(): Promise<void> {
    await this.runtime.dispose();
  }

  private setProviders(providers: ReadonlyArray<ServerProvider>) {
    this.providerList = providers;
    for (const listener of this.providerListeners) listener(providers);
  }

  private followProviderChanges() {
    const self = this;
    this.fork(
      Effect.gen(function* () {
        const registry = yield* ProviderRegistry.ProviderRegistry;
        yield* Stream.runForEach(registry.streamChanges, (providers) =>
          Effect.sync(() => self.setProviders(providers)),
        );
      }),
    );
  }
}
