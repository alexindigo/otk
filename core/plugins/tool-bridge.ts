// SPDX-License-Identifier: LGPL-3.0-only
import type {
  HarnessToolAttachment,
  HarnessToolCallResult,
  HarnessToolDefinition,
  HarnessToolHandle,
  HarnessToolHost,
} from "@otk/harness";
import { activePlugin, pluginAssetPath } from "./assets.ts";
import type { PluginEntry, PluginInstallation } from "./catalog.ts";
import type { PluginClock, PluginHost } from "./host.ts";
import type { PluginToolContext } from "./rpc.ts";

export interface PluginToolLocation {
  instanceID: string;
  directory: string;
  toolHost?: HarnessToolHost;
}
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
interface Scope {
  location: PluginToolLocation;
  attachments: Map<string, Attachment>;
  timer?: number;
}
const clock: PluginClock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => Number(setTimeout(fn, ms)),
  clearTimeout: (id) => clearTimeout(id),
};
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
function scopeKey(location: PluginToolLocation): string {
  return JSON.stringify([location.instanceID, location.directory]);
}
/** Owns directory demand and plugin attachments, not the native transport or Worker lifetime. */
export class PluginToolBridge {
  readonly #clock: PluginClock;
  readonly #demand = new Map<string, { count: number; active: boolean }>();
  readonly #scopes = new Map<string, Scope>();
  #work: Promise<void> = Promise.resolve();
  #closed = false;
  constructor(readonly options: PluginToolBridgeOptions) {
    this.#clock = options.clock ?? clock;
  }
  subscriptions(id: string, count: number): void {
    const demand = this.#demand.get(id) ?? { count: 0, active: false };
    demand.count = count;
    this.#demand.set(id, demand);
    if (count > 0) this.activity(id);
    this.#prune(id);
  }
  observe(id: string, active: boolean): void {
    const demand = this.#demand.get(id) ?? { count: 0, active: false };
    demand.active = active;
    this.#demand.set(id, demand);
    if (active) this.activity(id);
    this.#prune(id);
  }
  #prune(id: string): void {
    const demand = this.#demand.get(id);
    if (!demand?.count && !demand?.active) this.#demand.delete(id);
    void this.refresh();
  }
  activity(id: string): void {
    if (this.#closed) return;
    const location = this.options.location(id);
    if (!location?.toolHost) return;
    const key = scopeKey(location);
    const previous = this.#scopes.get(key);
    if (previous?.timer !== undefined) this.#clock.clearTimeout(previous.timer);
    if (previous && previous.location.toolHost !== location.toolHost) {
      this.#retire(previous);
    }
    const scope: Scope = this.#scopes.get(key) ??
      { location, attachments: new Map() };
    scope.location = location;
    scope.timer = undefined;
    this.#scopes.set(key, scope);
    void this.refresh();
  }
  connection(
    instanceID: string,
    state: "connected" | "unavailable",
  ): void {
    if (state === "unavailable") {
      for (const [key, scope] of this.#scopes) {
        if (scope.location.instanceID !== instanceID) continue;
        this.#retire(scope);
        this.#scopes.delete(key);
      }
      return;
    }
    for (const id of this.#demand.keys()) this.activity(id);
  }
  refresh(): Promise<void> {
    this.#work = this.#work.then(() => this.#reconcile()).catch((error) =>
      this.options.diagnostic?.(error)
    );
    return this.#work;
  }
  #retire(scope: Scope): void {
    if (scope.timer !== undefined) this.#clock.clearTimeout(scope.timer);
    for (const attachment of scope.attachments.values()) {
      attachment.abort.abort();
      attachment.handle.close();
    }
    scope.attachments.clear();
  }
  #current(entry: PluginEntry): boolean {
    return !this.#closed &&
      this.options.entries().some((next) =>
        activePlugin(next) && next.id === entry.id &&
        next.source === entry.source && next.digest === entry.digest
      );
  }
  async #reconcile(): Promise<void> {
    if (this.#closed) return;
    const demanded = new Set<string>();
    for (const id of this.#demand.keys()) {
      const location = this.options.location(id);
      if (!location?.toolHost) continue;
      const key = scopeKey(location);
      demanded.add(key);
      if (!this.#scopes.has(key)) {
        this.#scopes.set(key, { location, attachments: new Map() });
      }
    }
    const entries = this.options.entries().filter((entry) =>
      activePlugin(entry) &&
      (!!entry.manifest?.tools?.length || !!entry.manifest?.skills?.length)
    );
    for (const [key, scope] of this.#scopes) {
      if (demanded.has(key)) {
        if (scope.timer !== undefined) this.#clock.clearTimeout(scope.timer);
        scope.timer = undefined;
      } else if (scope.timer === undefined) {
        scope.timer = this.#clock.setTimeout(() => {
          if (this.#scopes.get(key) !== scope) return;
          this.#retire(scope);
          this.#scopes.delete(key);
        }, this.options.idleMs ?? 300_000);
      }
      for (const [id, attachment] of scope.attachments) {
        if (!entries.some((entry) => entry.id === id)) {
          attachment.abort.abort();
          attachment.handle.close();
          scope.attachments.delete(id);
        }
      }
      for (const entry of entries) {
        try {
          await this.#reconcileAttachment(key, scope, entry);
        } catch (error) {
          this.options.diagnostic?.(error);
        }
      }
    }
  }
  async #reconcileAttachment(
    key: string,
    scope: Scope,
    entry: PluginEntry,
  ): Promise<void> {
    const previous = scope.attachments.get(entry.id);
    if (
      previous?.entry.source === entry.source &&
      previous.entry.digest === entry.digest
    ) return;
    const installation = await this.options.prepare(entry);
    if (!this.#current(entry) || this.#scopes.get(key) !== scope) return;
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
      scope.attachments.delete(entry.id);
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
    scope.attachments.set(entry.id, attachment);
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
        const location = this.options.location(sessionID);
        if (!location || scopeKey(location) !== scopeKey(scope.location)) {
          throw new Error("Tool session does not belong to this directory");
        }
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
    for (const scope of this.#scopes.values()) this.#retire(scope);
    this.#scopes.clear();
    this.#demand.clear();
    await this.#work;
  }
}
