// Experiment: build T4's provider layer and print every provider and its models.
import * as ProviderRegistry from "@t3tools/server-providers/provider/ProviderRegistry.ts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import { join } from "node:path";
import { tmpdir } from "node:os";

import * as ProviderLayer from "../engine/providerLayer.ts";

const home = process.env.T4_HOME ?? join(tmpdir(), "t4-experiment-home");
const runtime = ManagedRuntime.make(ProviderLayer.make({ cwd: process.cwd(), home }));
const started = Date.now();
const providers = await runtime.runPromise(
  Effect.gen(function* () {
    const registry = yield* ProviderRegistry.ProviderRegistry;
    return yield* registry.refresh();
  }),
);
for (const p of providers) {
  console.log(`${p.instanceId} (${p.driver}) ${p.status} enabled=${p.enabled} installed=${p.installed} auth=${p.auth?.status ?? "?"} models=${p.models.length}`);
  for (const m of p.models.slice(0, 4)) console.log(`   - ${m.slug} ${m.name}`);
}
console.log(`took ${Date.now() - started} ms`);
await runtime.dispose();
