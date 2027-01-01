// SPDX-License-Identifier: LGPL-3.0-only
import type * as Contract from "@otk/contract";
import { HarnessError } from "@otk/harness";
import { normalizeProviderAccount } from "@otk/protocol";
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
  tools?: ProviderHost["tools"],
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
    const advertisedSignIn = source?.signIn && tools && !!source.toolID
      ? true
      : undefined;
    const advertisedSignOut =
      source?.signOut && tools?.signOut && !!source.toolID ? true : undefined;
    return omitUndefined({
      kind: "external",
      id: fact.id,
      label,
      fields,
      source: source && omitUndefined({
        ...source,
        account: normalizeProviderAccount(source.account),
        signIn: advertisedSignIn,
        signOut: advertisedSignOut,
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
        account: normalizeProviderAccount(fact.account),
      }),
    ];
  }
  return [];
}

function providerIntegration(
  fact: Contract.ProviderIntegrationFact,
  tools?: ProviderHost["tools"],
): Legacy.ProviderIntegration {
  return omitUndefined({
    ...fact,
    methods: fact.methods.map((method) => providerMethod(method, tools)),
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
  tools?: Pick<
    NonNullable<Legacy.Capabilities["externalTools"]>,
    "launch" | "signOut"
  >;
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
  const { list, start, attempt, complete, cancel, account, models, usage } =
    ports;
  if (
    !list || !start || !attempt || !complete || !cancel || !account ||
    !declared("providers.list") || !declared("providers.start") ||
    !declared("providers.attempt") || !declared("providers.complete") ||
    !declared("providers.cancel") || !declared("providers.account")
  ) return undefined;
  const listPort = list;
  // A native method may refer to a registered place tool, but the place owns its launch.
  let toolRoutes = new Map<string | undefined, Map<string, string>>();
  let routeLife: AbortSignal | undefined;
  function methodKey(integrationID: string, methodID: string) {
    return JSON.stringify([integrationID, methodID]);
  }
  function observeTools(
    directory: string | undefined,
    rows: readonly Contract.ProviderIntegrationFact[],
  ) {
    const life = host.signal();
    if (life !== routeLife) {
      routeLife = life;
      toolRoutes = new Map();
    }
    const entries = new Map<string, string>();
    for (const row of rows) {
      for (const method of row.methods) {
        if (method.kind !== "external" || !method.id) continue;
        if (method.source?.signIn && method.source.toolID) {
          entries.set(methodKey(row.id, method.id), method.source.toolID);
        }
      }
    }
    if (entries.size) toolRoutes.set(directory, entries);
    else toolRoutes.delete(directory);
  }
  function cachedToolID(
    directory: string | undefined,
    integrationID: string,
    methodID: string,
  ): string | undefined {
    if (host.signal() !== routeLife || routeLife?.aborted) return undefined;
    return toolRoutes.get(directory)?.get(methodKey(integrationID, methodID));
  }
  async function readList(
    { directory }: Legacy.ProviderLocation,
    signal?: AbortSignal,
  ): Promise<Legacy.ProviderIntegration[]> {
    const call = providerCall(host, host.signal(), signal);
    const { items } = await host.result(
      listPort.call(
        ports,
        omitUndefined({ workspace: providerWorkspace(directory) }),
        call,
      ),
    );
    call.signal.throwIfAborted();
    if (host.tools) observeTools(directory, items);
    return items.map((item) => providerIntegration(item, host.tools));
  }
  return {
    ...(usage && declared("providers.usage") && {
      async usage(signal?: AbortSignal) {
        const call = providerCall(host, host.signal(), signal);
        const result = await host.result(usage.call(ports, {}, call));
        call.signal.throwIfAborted();
        return result;
      },
    }),
    ...(host.tools && {
      signIn({ directory, integrationID, methodID }) {
        const id = cachedToolID(directory, integrationID, methodID);
        return id ? host.tools!.launch(id) : undefined;
      },
      async signInToolID({ directory, integrationID, methodID }) {
        const cached = cachedToolID(directory, integrationID, methodID);
        if (cached) return cached;
        await readList({ directory });
        return cachedToolID(directory, integrationID, methodID);
      },
    }),
    list: readList,
    start(input, operation) {
      if (input.kind === "external" && input.signIn) {
        if (
          host.tools &&
          cachedToolID(input.directory, input.integrationID, input.methodID)
        ) {
          return Promise.resolve(null);
        }
      }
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
