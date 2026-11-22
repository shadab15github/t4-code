/**
 * Builds the provider machinery T4 borrows from T3 Code, as one Effect layer.
 *
 * T3's server assembles the same services in apps/server/src/server.ts, next to its database,
 * WebSocket server, sync and update code. T4 takes only the provider half: drivers for every
 * provider, the registry that probes them and lists their models, and the services the
 * drivers need (settings, secrets, installers, model manifest). Nothing here opens a database.
 *
 * T4's global home (~/.t4 by default) keeps what is per machine: settings, provider secrets,
 * caches and provider logs. Chats are per project and live in <project>/.t4 (see store/).
 */
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import * as ProviderLatestVersions from "@t3tools/provider-core/server/ProviderLatestVersions";
import * as AcpRegistrySupport from "@t3tools/provider-acp-registry/server/AcpRegistrySupport";
import * as OpenCodeRuntime from "@t3tools/provider-opencode/server/OpenCodeRuntime";
import * as OpenCodeServerLedger from "@t3tools/provider-opencode/server/OpenCodeServerLedger";
import * as ServerSecretStore from "@t3tools/server-providers/auth/ServerSecretStore.ts";
import * as BackgroundPolicy from "@t3tools/server-providers/background/BackgroundPolicy.ts";
import * as HostPowerMonitor from "@t3tools/server-providers/background/HostPowerMonitor.ts";
import * as ServerConfig from "@t3tools/server-providers/config.ts";
import * as ServerEnvironment from "@t3tools/server-providers/environment/ServerEnvironment.ts";
import * as PortScanner from "@t3tools/server-providers/preview/PortScanner.ts";
import * as AntigravityInstallation from "@t3tools/server-providers/provider/AntigravityInstallation.ts";
import * as CodexInstallation from "@t3tools/server-providers/provider/CodexInstallation.ts";
import * as CodexManagedTokenBroker from "@t3tools/server-providers/provider/CodexManagedTokenBroker.ts";
import * as ModelManifest from "@t3tools/server-providers/provider/ModelManifest.ts";
import * as ProviderHostLive from "@t3tools/server-providers/provider/ProviderHostLive.ts";
import * as ProviderInstallationGate from "@t3tools/server-providers/provider/ProviderInstallationGate.ts";
import * as ProviderInstanceRegistryHydration from "@t3tools/server-providers/provider/ProviderInstanceRegistryHydration.ts";
import * as ProviderRegistry from "@t3tools/server-providers/provider/ProviderRegistry.ts";
import * as ResetCreditCoordinator from "@t3tools/server-providers/provider/resetCreditCoordinator.ts";
import type { EnvironmentId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { FetchHttpClient } from "effect/http";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import * as T4Settings from "./settings.ts";

export interface ProviderLayerOptions {
  /** The directory T4 was opened in. Providers run their agents here. */
  readonly cwd: string;
  /** T4's global home, for settings, secrets and caches. */
  readonly home: string;
}

/**
 * T3's registry still names its database in its requirements, for a lookup T4's override of
 * ProviderOrchestrationAdapterInfrastructure removed. Nothing in T4 queries it; if anything
 * ever tries, this says why it cannot.
 */
const noDatabase = Layer.succeed(
  SqlClient.SqlClient,
  new Proxy({} as SqlClient.SqlClient, {
    get(_target, property) {
      if (property === "then") return undefined;
      throw new Error(`T4 Code has no database (something asked for SqlClient.${String(property)}).`);
    },
  }),
);

export const make = (options: ProviderLayerOptions) => {
  const platform = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, FetchHttpClient.layer);

  const config = ServerConfig.layerTest(options.cwd, options.home);
  const secrets = ServerSecretStore.layer.pipe(Layer.provide(config));
  const settings = T4Settings.layer(options.home).pipe(Layer.provide(secrets));

  const environmentIdentity = Layer.effect(
    ServerEnvironment.ServerEnvironmentIdentity,
    Effect.gen(function* () {
      const id = yield* T4Settings.machineId(options.home);
      return ServerEnvironment.ServerEnvironmentIdentity.of({
        getEnvironmentId: Effect.succeed(id as EnvironmentId),
      });
    }),
  );

  const background = BackgroundPolicy.layer.pipe(
    Layer.provide(Layer.effect(HostPowerMonitor.HostPowerMonitor, HostPowerMonitor.make())),
  );

  const support = Layer.mergeAll(
    ModelManifest.layerModelCatalog.pipe(Layer.provideMerge(ModelManifest.layer)),
    ResetCreditCoordinator.layer,
    ProviderLatestVersions.layer,
    McpProviderSessions.layer,
    Layer.succeed(ProviderEventLoggers.ProviderEventLoggers, ProviderEventLoggers.NoOpProviderEventLoggers),
    ProviderInstallationGate.layer,
    PortScanner.layerTest,
    OpenCodeRuntime.layer.pipe(
      Layer.provide(
        Layer.unwrap(
          Effect.gen(function* () {
            const { stateDir } = yield* ServerConfig.ServerConfig;
            return OpenCodeServerLedger.layer({ stateDir });
          }),
        ),
      ),
    ),
  );

  const installations = Layer.mergeAll(
    CodexInstallation.CodexInstallation.layer,
    AntigravityInstallation.AntigravityInstallation.layer,
    CodexManagedTokenBroker.layer,
  ).pipe(Layer.provideMerge(environmentIdentity));

  const host = Layer.mergeAll(
    AcpRegistrySupport.layerFromHost.pipe(Layer.provide(ProviderHostLive.layer)),
  );

  return ProviderRegistry.layer.pipe(
    Layer.provideMerge(ProviderInstanceRegistryHydration.layer.pipe(Layer.provide(noDatabase))),
    Layer.provideMerge(host),
    Layer.provideMerge(installations),
    Layer.provideMerge(support),
    Layer.provideMerge(background),
    Layer.provideMerge(settings),
    Layer.provideMerge(secrets),
    Layer.provideMerge(config),
    Layer.provideMerge(platform),
  );
};
