// SPDX-License-Identifier: LGPL-3.0-only
import type {
  HarnessToolAttachment,
  HarnessToolCallResult,
  HarnessToolDefinition,
  HarnessToolHandle,
} from "@otk/harness";
import {
  assertToolSessionInScope,
  HarnessToolDemand,
  type ManagedToolScope,
  type ToolHostLocation,
} from "../tools/demand.ts";
import { activePlugin, pluginAssetPath } from "./assets.ts";
import type { PluginEntry, PluginInstallation } from "./catalog.ts";
import type { PluginClock, PluginHost } from "./host.ts";
import type { PluginToolContext } from "./rpc.ts";

export type PluginToolLocation = ToolHostLocation;
export interface PluginToolBridgeOptions {
  entries(): readonly PluginEntry[];
  prepare(entry: PluginEntry): Promise<PluginInstallation>;
  host: Pick<PluginHost, "request" | "statuses">;
  location(sessionID: string): PluginToolLocation | undefined;
  context(location: PluginToolLocation, sessionID?: string): PluginToolContext;
  idleMs?: number;
  clock?: PluginClock;
  diagnostic?(error: unknown): void;
}
interface Attachment {
  entry: PluginEntry;
  installation: PluginInstallation;
  handle: HarnessToolHandle;
  abort: AbortController;
}
interface ScopeState {
  attachments: Map<string, Attachment>;
}
type Scope = ManagedToolScope<ScopeState>;
const readSkillTool: HarnessToolDefinition = {
  name: "read_skill",
  description:
    "Read a plugin skill's SKILL.md or a companion file before using its tools.",
  readOnlyHint: true,
  inputSchema: {
    type: "object",
    properties: { name: { type: "string" }, file: { type: "string" } },
    required: ["name"],
  },
};
export function pluginToolAdvertisement(
  installation: PluginInstallation,
): Pick<HarnessToolAttachment, "instructions" | "tools"> {
  const skills = installation.skills ?? [];
  const tools = [...(installation.manifest.tools ?? [])];
  if (skills.length && !tools.some((tool) => tool.name === "read_skill")) {
    tools.push(readSkillTool);
  }
  return {
    tools,
    ...(skills.length
      ? {
        instructions: [
          "Before using this plugin's tools, load the relevant skill with read_skill({ name, file? }).",
          ...skills.map((skill) => `- ${skill.name}: ${skill.description}`),
        ].join("\n"),
      }
      : {}),
  };
}
export function readPluginSkill(
  installation: PluginInstallation,
  args: Record<string, unknown>,
): string {
  const skill = installation.skills?.find((skill) => skill.name === args.name);
  const file = args.file ?? "SKILL.md";
  if (
    !skill || typeof file !== "string" || !pluginAssetPath(file) ||
    !skill.files.includes(file)
  ) {
    throw new TypeError("Unknown skill or companion file");
  }
  const bytes = installation.assets.get(`${skill.path}/${file}`);
  if (!bytes) throw new TypeError("Skill file is unavailable");
  return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
}
export function pluginToolResult(value: unknown): HarnessToolCallResult {
  if (
    value && typeof value === "object" &&
    Array.isArray(Reflect.get(value, "content"))
  ) {
    const result = value as HarnessToolCallResult;
    if (
      !result.content.every((part) =>
        part?.type === "text" && typeof part.text === "string"
      ) ||
      result.isError !== undefined && typeof result.isError !== "boolean"
    ) throw new TypeError("Invalid plugin tool content");
    return result;
  }
  return {
    content: [{
      type: "text",
      text: typeof value === "string" ? value : JSON.stringify(value ?? null),
    }],
  };
}
function toolError(error: unknown): HarnessToolCallResult {
  let text = "Plugin tool failed";
  try {
    text = (error instanceof Error ? error.message : String(error)).slice(
      0,
      1000,
    );
  } catch { /* unprintable plugin error */ }
  return { content: [{ type: "text", text }], isError: true };
}
/** Owns directory demand and plugin attachments, not the native transport or Worker lifetime. */
export class PluginToolBridge {
  readonly #demand: HarnessToolDemand<ScopeState>;
  #closed = false;
  constructor(readonly options: PluginToolBridgeOptions) {
    this.#demand = new HarnessToolDemand({
      location: (id) => options.location(id),
      create: () => ({ attachments: new Map() }),
      reconcile: (scope, isCurrent) => this.#reconcile(scope, isCurrent),
      retire: (scope) => this.#retire(scope),
      idleMs: options.idleMs,
      clock: options.clock,
      diagnostic: (error) => options.diagnostic?.(error),
    });
  }
  subscriptions(id: string, count: number): void {
    this.#demand.subscriptions(id, count);
  }
  observe(id: string, active: boolean): void {
    this.#demand.observe(id, active);
  }
  activity(id: string): void {
    this.#demand.activity(id);
  }
  connection(
    instanceID: string,
    state: "connected" | "unavailable",
  ): void {
    this.#demand.connection(instanceID, state);
  }
  refresh(): Promise<void> {
    return this.#demand.refresh();
  }
  #retire(scope: Scope): void {
    for (const attachment of scope.state.attachments.values()) {
      attachment.abort.abort();
      attachment.handle.close();
    }
    scope.state.attachments.clear();
  }
  #current(entry: PluginEntry): boolean {
    return !this.#closed &&
      this.options.entries().some((next) =>
        activePlugin(next) && next.id === entry.id &&
        next.source === entry.source && next.digest === entry.digest
      );
  }
  async #reconcile(scope: Scope, isCurrent: () => boolean): Promise<void> {
    const entries = this.options.entries().filter((entry) =>
      activePlugin(entry) &&
      (!!entry.manifest?.tools?.length || !!entry.manifest?.skills?.length)
    );
    for (const [id, attachment] of scope.state.attachments) {
      if (!entries.some((entry) => entry.id === id)) {
        attachment.abort.abort();
        attachment.handle.close();
        scope.state.attachments.delete(id);
      }
    }
    for (const entry of entries) {
      if (!isCurrent()) return;
      try {
        await this.#reconcileAttachment(scope, entry, isCurrent);
      } catch (error) {
        this.options.diagnostic?.(error);
      }
    }
  }
  async #reconcileAttachment(
    scope: Scope,
    entry: PluginEntry,
    isCurrent: () => boolean,
  ): Promise<void> {
    const previous = scope.state.attachments.get(entry.id);
    if (
      previous?.entry.source === entry.source &&
      previous.entry.digest === entry.digest
    ) return;
    const installation = await this.options.prepare(entry);
    if (!this.#current(entry) || !isCurrent()) return;
    if (installation.digest !== entry.digest) {
      throw new Error("Plugin installation changed");
    }
    if (
      previous &&
      previous.installation.manifest.version ===
        installation.manifest.version &&
      pluginToolAdvertisement(previous.installation).instructions ===
        pluginToolAdvertisement(installation).instructions
    ) {
      previous.abort.abort();
      previous.entry = entry;
      previous.installation = installation;
      previous.abort = new AbortController();
      previous.handle.update(pluginToolAdvertisement(installation));
      return;
    }
    if (previous) {
      previous.abort.abort();
      previous.handle.close();
      scope.state.attachments.delete(entry.id);
    }
    const attachment: Attachment = {
      entry,
      installation,
      abort: new AbortController(),
      handle: undefined!,
    };
    attachment.handle = scope.location.toolHost!.attach({
      directory: scope.location.directory,
      serverName: `otk-${entry.id}`,
      serverVersion: entry.manifest!.version,
      ...pluginToolAdvertisement(installation),
      call: (name, args, context, signal) =>
        this.#call(scope, attachment, name, args, context.sessionID, signal),
    });
    scope.state.attachments.set(entry.id, attachment);
  }
  async #call(
    scope: Scope,
    attachment: Attachment,
    name: string,
    args: Record<string, unknown>,
    sessionID: string | undefined,
    signal: AbortSignal,
  ): Promise<HarnessToolCallResult> {
    try {
      const { entry, installation } = attachment;
      const active = AbortSignal.any([signal, attachment.abort.signal]);
      active.throwIfAborted();
      if (!this.#current(entry)) throw new Error("Plugin is disabled");
      if (sessionID) {
        assertToolSessionInScope(
          (id) => this.options.location(id),
          scope.location,
          sessionID,
        );
      }
      if (
        name === "read_skill" &&
        !entry.manifest?.tools?.some((tool) => tool.name === name)
      ) {
        return pluginToolResult(readPluginSkill(installation, args));
      }
      if (!entry.manifest?.tools?.some((tool) => tool.name === name)) {
        throw new Error("Unknown plugin tool");
      }
      const status = this.options.host.statuses().find((status) =>
        status.source === entry.source && status.pluginId === entry.id
      )?.status;
      if (status === "starting" || status === "degraded") {
        return toolError("Plugin is restarting; retry shortly.");
      }
      const context = this.options.context(scope.location, sessionID);
      const value = await this.options.host.request(
        entry.source,
        entry.id,
        "tool",
        name,
        { args, context },
        { signal: active, timeoutMs: 600_000 },
      );
      active.throwIfAborted();
      if (!this.#current(entry)) throw new Error("Plugin is disabled");
      return pluginToolResult(value);
    } catch (error) {
      return toolError(error);
    }
  }
  async close(): Promise<void> {
    this.#closed = true;
    await this.#demand.close();
  }
}
