// SPDX-License-Identifier: LGPL-3.0-only
import type * as Contract from "@otk/contract";
import { HarnessError } from "@otk/harness";
import type * as Legacy from "@otk/protocol";
import { directoryWorkspace, omitUndefined } from "./capability-data.ts";
import { formField } from "./hosted-forms.ts";

type StartPorts = Required<
  Pick<
    Contract.ProvidersCapability,
    "start" | "attempt" | "complete" | "cancel"
  >
>;
type ModelView = NonNullable<Legacy.ProvidersCapability["readAgentModels"]>;

function providerMethod(
  fact: Contract.ProviderMethodFact,
): Legacy.ProviderMethod {
  const { kind, label, command, source } = fact;
  const fields = fact.fields?.map(formField);
  if (kind === "key") return omitUndefined({ kind: "key", label, fields });
  if (kind === "oauth" && fact.id) {
    return omitUndefined({ kind: "oauth", id: fact.id, label, fields });
  }
  if (kind === "command" && fact.id && command) {
    return { kind: "command", id: fact.id, label, command };
  }
  if (kind === "external" && fact.id) {
    const state = source?.state;
    const lastGood = source?.lastGood;
    return omitUndefined({
      kind: "external",
      id: fact.id,
      label,
      fields,
      source: source && omitUndefined({
        ...source,
        // This host does not expose the place's external-tools capability.
        signOut: undefined,
        state: state === "checking"
          ? "checking"
          : state === "signed-in"
          ? "signed-in"
          : state === "signed-out"
          ? "signed-out"
          : state === "sign-in-needed"
          ? "sign-in-needed"
          : "unavailable",
        lastGood: lastGood === "signed-in"
          ? "signed-in"
          : lastGood === "signed-out"
          ? "signed-out"
          : undefined,
      }),
    });
  }
  return {
    kind: "external",
    id: fact.id ?? kind,
    label,
    source: {
      description: label,
      state: "unavailable",
      reason: "Requires a newer OTK",
    },
  };
}

function providerConnection(
  fact: Contract.ProviderConnectionFact,
): Legacy.ProviderConnection[] {
  const { label, needsAuth, id, method, recordedMethod } = fact;
  if (fact.kind === "environment") {
    return [{ kind: "environment", label, needsAuth }];
  }
  if (fact.kind === "credential" && id !== undefined && method !== undefined) {
    return [
      omitUndefined({
        kind: "credential",
        id,
        label,
        method,
        recordedMethod,
        needsAuth,
      }),
    ];
  }
  return [];
}

function providerIntegration(
  fact: Contract.ProviderIntegrationFact,
): Legacy.ProviderIntegration {
  return omitUndefined({
    ...fact,
    methods: fact.methods.map(providerMethod),
    connections: fact.connections.flatMap(providerConnection),
  });
}

function attemptInfo(
  info: Contract.ProviderAttemptResult["info"],
): Legacy.ProviderAttemptInfo {
  if (info?.kind === "command") {
    return { kind: "command", expires: info.expires };
  }
  if (
    info?.kind === "oauth" && info.url !== undefined &&
    info.instructions !== undefined &&
    (info.mode === "auto" || info.mode === "code")
  ) {
    return omitUndefined({
      kind: "oauth",
      mode: info.mode === "auto" ? "auto" : "code",
      url: info.url,
      expires: info.expires,
      instructions: info.instructions,
      deviceCode: info.deviceCode,
      paste: info.paste,
    });
  }
  throw new HarnessError(
    "unsupported",
    "Provider sign-in requires a newer OTK",
  );
}

function attemptState(
  state: Contract.ProviderAttemptResult["state"],
): Legacy.ProviderAttemptState {
  switch (state) {
    case "pending":
      return "pending";
    case "complete":
      return "complete";
    case "failed":
      return "failed";
    case "expired":
      return "expired";
    default:
      throw new HarnessError(
        "unsupported",
        "Provider sign-in requires a newer OTK",
      );
  }
}

interface ProviderHost {
  signal(): AbortSignal;
  call(
    signal?: AbortSignal,
    operation?: Legacy.OperationContext,
  ): Contract.Call;
  result<T>(result: Promise<T>): Promise<T>;
  observe(listener: () => void): () => void;
  models(result: Contract.ProviderModelsResult): Awaited<ReturnType<ModelView>>;
}

function providerCall(
  host: ProviderHost,
  life: AbortSignal,
  signal?: AbortSignal,
  operation?: Legacy.OperationContext,
): Contract.Call {
  const context = host.call(signal, operation);
  const owned = AbortSignal.any([life, context.signal]);
  owned.throwIfAborted();
  return { ...context, signal: owned };
}

function providerWorkspace(
  directory?: string,
): Contract.WorkspaceFact | undefined {
  return directory === undefined ? undefined : directoryWorkspace(directory);
}

async function providerAttempt(
  ports: StartPorts,
  input: Legacy.ProviderStart,
  operation: Legacy.OperationContext | undefined,
  host: ProviderHost,
): Promise<Legacy.ProviderAttemptHandle | null> {
  const life = host.signal();
  const { directory, ...target } = input;
  if (target.kind === "external" && target.signIn) {
    throw new HarnessError("unsupported", "Terminal sign-in is not offered");
  }
  const call = providerCall(host, life, undefined, operation);
  const start = {
    integrationID: target.integrationID,
    workspace: providerWorkspace(directory),
    kind: target.kind,
    methodID: "methodID" in target ? target.methodID : undefined,
    answer: "answer" in target ? target.answer : undefined,
    key: "key" in target ? target.key : undefined,
  };
  const { attemptID } = await host.result(
    ports.start(omitUndefined(start), call),
  );
  call.signal.throwIfAborted();
  if (attemptID === undefined) return null;
  const { info } = await host.result(ports.attempt({ attemptID }, call));
  call.signal.throwIfAborted();
  return {
    info: attemptInfo(info),
    signal: life,
    async status(signal) {
      const call = providerCall(host, life, signal);
      const result = await host.result(ports.attempt({ attemptID }, call));
      call.signal.throwIfAborted();
      return attemptState(result.state);
    },
    async complete(code, operation) {
      await host.result(
        ports.complete(
          { attemptID, code },
          providerCall(host, life, undefined, operation),
        ),
      );
    },
    async cancel(operation) {
      await host.result(
        ports.cancel(
          { attemptID },
          providerCall(host, life, undefined, operation),
        ),
      );
    },
  };
}

export function hostedProviders(
  ports: Contract.ProvidersCapability,
  declared: (name: string) => boolean,
  host: ProviderHost,
): Legacy.ProvidersCapability | undefined {
  const { list, start, attempt, complete, cancel, account, models } = ports;
  if (
    !list || !start || !attempt || !complete || !cancel || !account ||
    !declared("providers.list") || !declared("providers.start") ||
    !declared("providers.attempt") || !declared("providers.complete") ||
    !declared("providers.cancel") || !declared("providers.account")
  ) return undefined;
  // Sign-in requires the B2 environment terminal host. Refresh has no legacy trigger.
  return {
    async list({ directory }, signal) {
      const call = providerCall(host, host.signal(), signal);
      const { items } = await host.result(
        list.call(
          ports,
          omitUndefined({ workspace: providerWorkspace(directory) }),
          call,
        ),
      );
      call.signal.throwIfAborted();
      return items.map(providerIntegration);
    },
    start(input, operation) {
      return providerAttempt(
        {
          start: start.bind(ports),
          attempt: attempt.bind(ports),
          complete: complete.bind(ports),
          cancel: cancel.bind(ports),
        },
        input,
        operation,
        host,
      );
    },
    async account({ directory, ...input }, operation) {
      await host.result(
        account.call(
          ports,
          omitUndefined({ ...input, workspace: providerWorkspace(directory) }),
          providerCall(host, host.signal(), undefined, operation),
        ),
      );
    },
    observe: host.observe,
    ...(models && declared("providers.models") && {
      async readAgentModels({ directory }, signal) {
        const call = providerCall(host, host.signal(), signal);
        const result = await host.result(
          models.call(
            ports,
            omitUndefined({ workspace: providerWorkspace(directory) }),
            call,
          ),
        );
        call.signal.throwIfAborted();
        return host.models(result);
      },
    }),
  };
}
