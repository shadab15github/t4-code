/** Picking providers and models from what the engine reports. */
import type { ModelSelection, RuntimeMode, ServerProvider } from "@t3tools/contracts";

export const RUNTIME_MODES: ReadonlyArray<RuntimeMode> = [
  "approval-required",
  "auto-accept-edits",
  "auto",
  "full-access",
];

export interface ModelChoice {
  readonly provider: ServerProvider;
  readonly slug: string;
  readonly name: string;
  readonly isDefault: boolean;
}

/** Providers that are installed, switched on, and not reporting a hard error. */
export function usableProviders(providers: ReadonlyArray<ServerProvider>): ServerProvider[] {
  return providers.filter(
    (provider) =>
      provider.enabled &&
      provider.installed &&
      provider.status !== "disabled" &&
      provider.status !== "error" &&
      provider.models.length > 0,
  );
}

export function modelChoices(providers: ReadonlyArray<ServerProvider>): ModelChoice[] {
  return usableProviders(providers).flatMap((provider) =>
    provider.models
      .filter((model) => model.isLegacy !== true)
      .map((model) => ({
        provider,
        slug: model.slug,
        name: model.name,
        isDefault: model.isDefault === true,
      })),
  );
}

export function providerLabel(provider: ServerProvider | undefined, fallback: string): string {
  return provider?.displayName ?? fallback;
}

/**
 * Resolves `--model` text: "provider/model", a model slug, a model name, or a provider alone
 * (its default model). Case-insensitive; a unique partial match is enough.
 */
export function resolveModel(providers: ReadonlyArray<ServerProvider>, query: string): ModelSelection | undefined {
  const q = query.trim().toLowerCase();
  const choices = modelChoices(providers);
  const [providerPart, modelPart] = q.includes("/") ? (q.split("/", 2) as [string, string]) : [undefined, q];
  const matchesProvider = (provider: ServerProvider, text: string) =>
    provider.instanceId.toLowerCase() === text ||
    provider.driver.toLowerCase() === text ||
    (provider.displayName ?? "").toLowerCase() === text;
  const inProvider = (choice: ModelChoice) => providerPart === undefined || matchesProvider(choice.provider, providerPart);
  const exact = choices.find(
    (c) => inProvider(c) && (c.slug.toLowerCase() === modelPart || c.name.toLowerCase() === modelPart),
  );
  const partial =
    exact ??
    choices.find(
      (c) => inProvider(c) && (c.slug.toLowerCase().includes(modelPart) || c.name.toLowerCase().includes(modelPart)),
    );
  if (partial) return selection(partial.provider.instanceId, partial.slug);
  // A provider name on its own picks that provider's default model.
  const provider = usableProviders(providers).find((p) => matchesProvider(p, q));
  const model = provider?.models.find((m) => m.isDefault) ?? provider?.models[0];
  return provider && model ? selection(provider.instanceId, model.slug) : undefined;
}

/** The remembered model if it still works, else the first provider's default. */
export function defaultModel(providers: ReadonlyArray<ServerProvider>, remembered: string | undefined): ModelSelection | undefined {
  if (remembered) {
    const resolved = resolveModel(providers, remembered);
    if (resolved) return resolved;
  }
  const choices = modelChoices(providers);
  const pick = choices.find((c) => c.isDefault) ?? choices[0];
  return pick ? selection(pick.provider.instanceId, pick.slug) : undefined;
}

export function describeModel(providers: ReadonlyArray<ServerProvider>, model: ModelSelection | undefined): string {
  if (!model) return "no model";
  const provider = providers.find((p) => p.instanceId === model.instanceId);
  const entry = provider?.models.find((m) => m.slug === model.model);
  return `${providerLabel(provider, model.instanceId)} · ${entry?.name ?? model.model}`;
}

export function sameModel(a: ModelSelection | undefined, b: ModelSelection | undefined): boolean {
  return a !== undefined && b !== undefined && a.instanceId === b.instanceId && a.model === b.model;
}

function selection(instanceId: string, model: string): ModelSelection {
  return { instanceId, model } as ModelSelection;
}
