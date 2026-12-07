// SPDX-License-Identifier: LGPL-3.0-only
import type { OpenCodeClient } from "@opencode/client";
import {
  type FormField,
  type OperationContext,
  OperationFailure,
  type ProviderAttemptInfo,
  type ProviderIntegration,
  type ProviderMethod,
  type ProvidersCapability,
} from "@otk/protocol";
import type { V2Client } from "./client.ts";
import {
  type ClaudeExternalRuntime,
  claudeExternalSource,
  isClaudeExternal,
} from "./claude-external.ts";

type NativeIntegration = Awaited<
  ReturnType<OpenCodeClient["integration"]["get"]>
>["data"];
const finite = (value: unknown) =>
  typeof value === "number" && Number.isFinite(value) ? value : undefined;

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

async function summary(
  value: NativeIntegration,
  mcp: boolean,
  mcpNeedsAuth: boolean,
  claude: ClaudeExternalRuntime,
  signal?: AbortSignal,
): Promise<ProviderIntegration> {
  const methods = await Promise.all(value.methods.flatMap((row) => {
    const mapped = method(row);
    if (!mapped) return [];
    return [externalMethod(value.id, mapped, claude, signal)];
  }));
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
          label: row.label,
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

async function externalMethod(
  integrationID: string,
  value: ProviderMethod,
  claude: ClaudeExternalRuntime,
  signal?: AbortSignal,
): Promise<ProviderMethod> {
  if (value.kind !== "external") return value;
  const source = isClaudeExternal(integrationID, value.id)
    ? await claudeExternalSource(claude, signal)
    : {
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
  ) {}
  signIn: NonNullable<ProvidersCapability["signIn"]> = (input) =>
    isClaudeExternal(input.integrationID, input.methodID)
      ? this.claude.signIn?.()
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
      return await Promise.all(
        [...values.values()].map((value) =>
          summary(
            value,
            mcpIDs.has(value.id),
            mcpAuth.has(value.id),
            this.claude,
            signal,
          )
        ),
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
        if (
          !(input.signIn &&
            await this.hasExternalReference(input, operation?.signal))
        ) {
          await client.effect((api) =>
            api.integration.connect.external({
              ...target,
              methodID: input.methodID,
              answer: input.answer,
            }), operation);
        }
        this.changed();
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
          api.integration.oauth.connect({ ...args, answer: input.answer }),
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
  async hasExternalReference(
    input: Extract<import("@otk/protocol").ProviderStart, { kind: "external" }>,
    signal?: AbortSignal,
  ): Promise<boolean> {
    if (!isClaudeExternal(input.integrationID, input.methodID)) return false;
    const { data } = await this.client().read(
      (api) =>
        api.integration.get({
          integrationID: input.integrationID,
          location: input.directory
            ? { directory: input.directory }
            : undefined,
        }),
      signal,
      "interactive",
    );
    return data.connections.some((row) =>
      row.type === "credential" && row.method === "external"
    );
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
      if (
        !data.connections.some((row) =>
          row.type === "credential" && row.id === input.connectionID
        )
      ) {
        throw new Error("Unknown connection");
      }
      const target = { credentialID: input.connectionID };
      await client.effect((api) => {
        if (input.kind === "remove") return api.credential.remove(target);
        if (input.kind === "activate") return api.credential.activate(target);
        if (input.kind === "rename") {
          return api.credential.update({ ...target, label: input.label });
        }
        throw new Error("Unknown account action");
      }, operation);
    });
}

function noClaudeStatus(): ReturnType<ClaudeExternalRuntime["status"]> {
  return Promise.resolve({ code: 125, stdout: "" });
}
