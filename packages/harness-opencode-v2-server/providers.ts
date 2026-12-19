// SPDX-License-Identifier: LGPL-3.0-only
import type { OpenCodeClient } from "@opencode/client";
import {
  type FormAnswer,
  type FormField,
  type OperationContext,
  OperationFailure,
  type ProviderAttemptInfo,
  type ProviderIntegration,
  type ProviderMethod,
  type ProvidersCapability,
  type ProviderStart,
} from "@otk/protocol";
import type { V2Client } from "./client.ts";
import {
  type ClaudeExternalRuntime,
  claudeExternalSource,
  isClaudeExternal,
} from "./claude-external.ts";
import type { ExternalToolSignIns } from "@otk/harness";

type ClaudeSignInEvidence =
  & Pick<ExternalToolSignIns, "snapshot" | "refresh" | "retire">
  & Partial<Pick<ExternalToolSignIns, "launch" | "verify">>;

type NativeIntegration = Awaited<
  ReturnType<OpenCodeClient["integration"]["get"]>
>["data"];
type NativeConnection = NativeIntegration["connections"][number];
type NativeCredential = Extract<NativeConnection, { type: "credential" }>;

export function externalReferenceIsSingleton(
  integration: Pick<NativeIntegration, "methods">,
  methodID: string,
  answer: FormAnswer | undefined,
): boolean {
  if (answer && Object.keys(answer).length > 0) return false;
  const methods = integration.methods.filter((method) =>
    method.type === "external"
  );
  return methods.length === 1 && methods[0].id === methodID &&
    !methods[0].form?.length;
}

function isExternalCredential(
  row: NativeConnection | undefined,
): row is NativeCredential & { method: "external" } {
  return row?.type === "credential" && row.method === "external";
}

export function reconciledExternalLabel(
  integrationName: string,
  connections: readonly NativeConnection[],
): string {
  const activeLabel = connections.find(isExternalCredential)?.label;
  const prefix = `${integrationName} `;
  if (
    activeLabel && activeLabel !== integrationName &&
    !(activeLabel.startsWith(prefix) &&
      /^[1-9]\d*$/.test(activeLabel.slice(prefix.length)))
  ) {
    return activeLabel;
  }
  const occupied = new Set(
    connections.flatMap((row) =>
      row.type === "credential" && row.method !== "external" ? [row.label] : []
    ),
  );
  let label = integrationName;
  for (let suffix = 2; occupied.has(label); suffix++) {
    label = `${prefix}${suffix}`;
  }
  return label;
}

export function duplicateExternalCredentials(
  connections: readonly NativeConnection[],
): NativeCredential[] {
  if (!isExternalCredential(connections[0])) return [];
  return connections.slice(1).filter(isExternalCredential);
}

const finite = (value: unknown) =>
  typeof value === "number" && Number.isFinite(value) ? value : undefined;

function oauthMethodLabel(method: string, name?: string): string {
  return `otk:${encodeURIComponent(method)}${name ? ` ${name}` : ""}`;
}

function oauthLabel(
  integration: NativeIntegration,
  connection: NativeCredential,
): { recordedMethod?: string; label: string } {
  if (connection.method === "oauth") {
    const match = /^otk:([^ ]+)(?: (.*))?$/.exec(connection.label);
    if (match) {
      try {
        const recordedMethod = decodeURIComponent(match[1]);
        const label = match[2];
        // An account's recorded method survives a change in offered methods.
        if (oauthMethodLabel(recordedMethod, label) === connection.label) {
          return {
            recordedMethod,
            label: label || integration.name,
          };
        }
      } catch {
        return { label: connection.label };
      }
    }
  }
  return { label: connection.label };
}

function method(
  value: NativeIntegration["methods"][number],
): ProviderMethod | undefined {
  switch (value.type) {
    case "env":
      return undefined; // Environment connections are visible, not editable.
    case "command":
      return {
        kind: value.type,
        id: value.id,
        label: value.label,
        command: [...value.command],
      };
    default: {
      const fields = value.form?.map((field): FormField =>
        field.type === "number" || field.type === "integer"
          ? {
            ...field,
            minimum: finite(field.minimum),
            maximum: finite(field.maximum),
            default: finite(field.default),
          }
          : structuredClone(field)
      );
      if (value.type === "key") {
        return { kind: value.type, label: value.label ?? "API key", fields };
      }
      return { kind: value.type, id: value.id, label: value.label, fields };
    }
  }
}

function summary(
  value: NativeIntegration,
  mcp: boolean,
  mcpNeedsAuth: boolean,
  tools?: ClaudeSignInEvidence,
): ProviderIntegration {
  const methods = value.methods.flatMap((row) => {
    const mapped = method(row);
    if (!mapped) return [];
    return [externalMethod(value.id, mapped, tools)];
  });
  const external = methods.filter((row) => row.kind === "external");
  return {
    id: value.id,
    name: value.name,
    ...(mcp ? { mcp } : {}),
    ...(mcpNeedsAuth ? { mcpNeedsAuth } : {}),
    methods,
    connections: value.connections.map((row) =>
      row.type === "credential"
        ? {
          kind: "credential",
          id: row.id,
          ...oauthLabel(value, row),
          method: row.method,
          needsAuth: row.method === "external"
            ? external.length === 1
              ? external[0].source?.state !== "signed-in"
              : true
            : row.status?.status === "needs_auth",
        }
        : {
          kind: "environment",
          label: row.name,
          needsAuth: row.status?.status === "needs_auth",
        }
    ),
  };
}

function externalMethod(
  integrationID: string,
  value: ProviderMethod,
  tools?: ClaudeSignInEvidence,
): ProviderMethod {
  if (value.kind !== "external") return value;
  const known = isClaudeExternal(integrationID, value.id)
    ? tools?.snapshot("claude")
    : undefined;
  const source = known ?? {
    description: `Uses ${value.label} outside OTK`,
    state: "unavailable" as const,
    reason: "This instance cannot check sign-in for this method.",
  };
  return { ...value, source };
}

function safe<T>(run: () => Promise<T>): Promise<T> {
  // Native integration errors can echo submitted keys, form values or codes.
  return Promise.resolve().then(run).catch((error: unknown) => {
    const outcome = error instanceof OperationFailure
      ? error.outcome
      : "rejected";
    throw new OperationFailure(outcome, "providers.native", undefined, {
      reason: outcome === "rejected"
        ? "OpenCode rejected the provider request. Check the sign-in details and try again."
        : "OpenCode did not confirm the provider request.",
    });
  });
}

export class V2Providers implements ProvidersCapability {
  #listeners = new Set<() => void>();
  constructor(
    readonly client: () => V2Client,
    readonly claude: ClaudeExternalRuntime = { status: noClaudeStatus },
    readonly readAgentModels?: ProvidersCapability["readAgentModels"],
    readonly tools?: ClaudeSignInEvidence,
  ) {}
  signIn: NonNullable<ProvidersCapability["signIn"]> = (input) =>
    isClaudeExternal(input.integrationID, input.methodID)
      ? this.tools ? this.tools.launch?.("claude") : this.claude.signIn?.()
      : undefined;
  signInToolID: NonNullable<ProvidersCapability["signInToolID"]> = (input) =>
    isClaudeExternal(input.integrationID, input.methodID) &&
      this.tools?.snapshot("claude")?.signIn
      ? "claude"
      : undefined;
  observe(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }
  changed(): void {
    for (const listener of this.#listeners) listener();
  }
  list: ProvidersCapability["list"] = ({ directory }, signal) =>
    safe(async () => {
      const client = this.client();
      const location = directory ? { directory } : undefined;
      const [integrations, mcp] = await Promise.all([
        client.read(
          (api) => api.integration.list({ location }),
          signal,
          "interactive",
        ),
        client.read((api) => api.mcp.list({ location }), signal, "interactive"),
      ]);
      const values = new Map(integrations.data.map((row) => [row.id, row]));
      const mcpIDs = new Set<string>();
      const mcpAuth = new Set<string>();
      for (const server of mcp.data) {
        const id = server.integrationID;
        if (!id) continue;
        mcpIDs.add(id);
        if (server.status.status !== "needs_auth") continue;
        mcpAuth.add(id);
        if (!values.has(id)) {
          const result = await client.read(
            (api) => api.integration.get({ integrationID: id, location }),
            signal,
            "interactive",
          );
          values.set(id, result.data);
        }
      }
      return [...values.values()].map((value) =>
        summary(
          value,
          mcpIDs.has(value.id),
          mcpAuth.has(value.id),
          this.tools,
        )
      );
    });
  start: ProvidersCapability["start"] = (input, operation) =>
    safe(async () => {
      const client = this.client();
      const target = {
        integrationID: input.integrationID,
        location: input.directory ? { directory: input.directory } : undefined,
      };
      if (input.kind === "key") {
        await client.effect((api) =>
          api.integration.connect.key({
            ...target,
            key: input.key,
            answer: input.answer,
          }), operation);
        return null;
      }
      if (input.kind === "external") {
        await this.connectExternal(client, input, operation);
        return null;
      }
      const args = { ...target, methodID: input.methodID };
      if (input.kind === "command") {
        const { data } = await client.effect(
          (api) => api.integration.command.connect(args),
          operation,
        );
        const attempt = { ...target, attemptID: data.attemptID };
        return {
          signal: client.signal,
          info: {
            kind: "command",
            expires: data.time.expires,
          } satisfies ProviderAttemptInfo,
          status: (signal) =>
            safe(async () =>
              (await client.read(
                (api) => api.integration.command.status(attempt),
                signal,
                "interactive",
              )).data.status
            ),
          complete: () =>
            Promise.reject(new Error("Command sign-in does not accept a code")),
          cancel: (op?: OperationContext) =>
            safe(async () => {
              await client.effect(
                (api) => api.integration.command.cancel(attempt),
                op,
              );
            }),
        };
      }
      const { data } = await client.effect(
        (api) =>
          api.integration.oauth.connect({
            ...args,
            answer: input.answer,
            label: oauthMethodLabel(input.methodID),
          }),
        operation,
      );
      const attempt = { ...target, attemptID: data.attemptID };
      const cancel = (op?: OperationContext) =>
        safe(async () => {
          await client.effect(
            (api) => api.integration.oauth.cancel(attempt),
            op,
          );
        });
      let url: URL;
      try {
        url = new URL(data.url);
        if (!/^https?:$/.test(url.protocol)) {
          throw new Error();
        }
      } catch {
        await cancel().catch(() => {});
        throw new Error("Invalid provider authorization URL");
      }
      // V2 carries device codes as instruction text, not a structured field.
      const deviceCode = data.mode === "auto" && !data.paste &&
          !url.searchParams.has("redirect_uri")
        ? /\benter code:\s*([A-Z0-9]{4,}(?:-[A-Z0-9]+)*)\.?\s*$/i.exec(
          data.instructions,
        )?.[1]
        : undefined;
      return {
        signal: client.signal,
        info: {
          kind: "oauth",
          url: url.href,
          instructions: data.instructions,
          ...(deviceCode ? { deviceCode } : {}),
          mode: data.mode,
          paste: data.paste,
          expires: data.time.expires,
        },
        status: (signal) =>
          safe(async () =>
            (await client.read(
              (api) => api.integration.oauth.status(attempt),
              signal,
              "interactive",
            )).data.status
          ),
        complete: (code, op) =>
          safe(async () => {
            await client.effect(
              (api) => api.integration.oauth.complete({ ...attempt, code }),
              op,
            );
          }),
        cancel,
      };
    });
  private async connectExternal(
    client: V2Client,
    input: Extract<ProviderStart, { kind: "external" }>,
    operation?: OperationContext,
  ): Promise<void> {
    if (isClaudeExternal(input.integrationID, input.methodID)) {
      // Opening the login terminal must not tell OpenCode to check the login.
      if (input.signIn) return;
      let state: string | undefined;
      if (this.tools?.verify) {
        const verified = this.tools.verify("claude", operation?.signal);
        state = await (operation?.wait?.(verified) ?? verified);
      } else {
        const refresh = this.tools?.refresh("claude");
        if (refresh) await (operation?.wait?.(refresh) ?? refresh);
        const source = this.tools?.snapshot("claude") ??
          await claudeExternalSource(this.claude, operation?.signal);
        state = source.state;
      }
      if (state !== "signed-in") {
        throw new OperationFailure(
          "rejected",
          "providers.external",
          undefined,
          { reason: "Claude CLI sign-in has not been confirmed." },
        );
      }
    }
    const target = {
      integrationID: input.integrationID,
      location: input.directory ? { directory: input.directory } : undefined,
    };
    function readIntegration() {
      return client.read(
        (api) => api.integration.get(target),
        operation?.signal,
        "interactive",
      );
    }
    const { data: before } = await readIntegration();
    const singleton = externalReferenceIsSingleton(
      before,
      input.methodID,
      input.answer,
    );
    const label = singleton
      ? reconciledExternalLabel(before.name, before.connections)
      : undefined;
    // V2 re-probes on Credential.Switched. Activating an already-active
    // reference is a no-op; connect creates and activates a fresh reference.
    await client.effect((api) =>
      api.integration.connect.external({
        ...target,
        methodID: input.methodID,
        answer: input.answer,
        ...(label ? { label } : {}),
      }), operation);
    try {
      if (!singleton) return;
      const { data: after } = await readIntegration();
      for (const duplicate of duplicateExternalCredentials(after.connections)) {
        // Another connect may already have removed this row. Try each one.
        await client.effect(
          (api) => api.credential.remove({ credentialID: duplicate.id }),
          operation,
        ).catch(() => {});
      }
    } catch {
      // Connecting already succeeded even when cleanup cannot run.
    } finally {
      this.changed();
    }
  }
  account: ProvidersCapability["account"] = (input, operation) =>
    safe(async () => {
      const client = this.client();
      const location = input.directory
        ? { directory: input.directory }
        : undefined;
      const { data } = await client.read(
        (api) =>
          api.integration.get({ integrationID: input.integrationID, location }),
        operation?.signal,
        "interactive",
      );
      const connection = data.connections.find((row) =>
        row.type === "credential" && row.id === input.connectionID
      );
      if (!connection || connection.type !== "credential") {
        throw new Error("Unknown connection");
      }
      const target = { credentialID: input.connectionID };
      await client.effect((api) => {
        if (input.kind === "remove") return api.credential.remove(target);
        if (input.kind === "activate") return api.credential.activate(target);
        if (input.kind === "rename") {
          const { recordedMethod } = oauthLabel(data, connection);
          return api.credential.update({
            ...target,
            label: recordedMethod
              ? oauthMethodLabel(recordedMethod, input.label)
              : input.label,
          });
        }
        throw new Error("Unknown account action");
      }, operation);
    });
}

function noClaudeStatus(): ReturnType<ClaudeExternalRuntime["status"]> {
  return Promise.resolve({ code: 125, stdout: "" });
}
