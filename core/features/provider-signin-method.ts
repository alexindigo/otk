// SPDX-License-Identifier: LGPL-3.0-only
import type {
  AgentOption,
  ModelCatalog,
  ProviderMethod,
  ProviderOAuthMethod,
} from "@otk/protocol";

export function providerMethodID(method: ProviderMethod): string {
  return method.kind === "key" ? "key" : method.id;
}

export function chooseSignInMethod(
  hostMethod: string | undefined,
  available: readonly ProviderMethod[],
): ProviderMethod | undefined {
  return available.find((method) => providerMethodID(method) === hostMethod) ??
    available.find((method) => method.kind === "oauth") ??
    available.find((method) => method.kind !== "key") ?? available[0];
}

export function otherSignInMethod(
  available: readonly ProviderMethod[],
  tried: ReadonlySet<string>,
): ProviderOAuthMethod | undefined {
  return available.find((method): method is ProviderOAuthMethod =>
    method.kind === "oauth" && !tried.has(method.id)
  );
}

export function agentModelMismatches(
  agents: readonly AgentOption[],
  catalog: ModelCatalog,
): { agent: string; provider: string; model: string; variant?: string }[] {
  const providers = new Map(catalog.providers.map((row) => [row.id, row]));
  return agents.flatMap((agent) => {
    const ref = agent.model ?? catalog.default;
    if (!ref) return [];
    const variant = agent.model
      ? agent.variant
      : agent.variant ?? catalog.defaultVariant;
    const provider = providers.get(ref.provider);
    const model = provider?.models.find(({ id }) => id === ref.model);
    if (
      model && provider?.availability !== "disabled" &&
      (!variant || variant === "default" || model.variants.includes(variant))
    ) return [];
    return [{
      agent: agent.name,
      provider: ref.provider,
      model: model?.name ?? ref.model,
      ...(variant ? { variant } : {}),
    }];
  });
}
