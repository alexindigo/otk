// SPDX-License-Identifier: LGPL-3.0-only
import {
  type ExternalProviderSource,
  type ExternalToolRow,
  normalizeProviderAccount,
  type ProviderAccountIdentity,
  type SignInTerminalLaunch,
} from "@otk/protocol";

export type ToolEvidence = "signed-in" | "signed-out" | "unavailable";
export type ToolProbeResult = {
  state: ToolEvidence;
  account?: ProviderAccountIdentity;
};
export interface ExternalToolRegistration {
  id: string;
  name: string;
  description: string;
  standalone?: boolean;
  probe(signal: AbortSignal): Promise<ToolEvidence | ToolProbeResult>;
  launch?(): SignInTerminalLaunch | undefined;
}

interface Entry {
  state: ExternalProviderSource["state"];
  lastGood?: "signed-in" | "signed-out";
  account?: ProviderAccountIdentity;
  checkedAt?: number;
  pending?: Promise<void>;
}

export class ExternalToolSignIns {
  #entries = new Map<string, Entry>();
  #lifetime = new AbortController();
  #generation: unknown;
  #tools: ReadonlyMap<string, ExternalToolRegistration>;

  constructor(
    tools: readonly ExternalToolRegistration[],
    readonly generation: () => unknown,
    readonly changed: () => void,
  ) {
    this.#tools = new Map(tools.map((tool) => [tool.id, tool]));
  }

  retire(): void {
    this.#lifetime.abort();
    this.#lifetime = new AbortController();
    this.#entries.clear();
  }

  #entry(id: string): Entry {
    const generation = this.generation();
    if (this.#generation !== generation) {
      this.retire();
      this.#generation = generation;
    }
    let entry = this.#entries.get(id);
    if (!entry) {
      entry = { state: "checking" };
      this.#entries.set(id, entry);
    }
    return entry;
  }

  snapshot(id: string): ExternalProviderSource | undefined {
    const tool = this.#tools.get(id);
    if (!tool) return;
    const entry = this.#entry(id);
    if (entry.checkedAt === undefined) void this.refresh(id);
    return {
      toolID: id,
      description: tool.description,
      state: entry.state,
      ...(entry.lastGood ? { lastGood: entry.lastGood } : {}),
      ...(entry.account ? { account: entry.account } : {}),
      ...(tool.launch ? { signIn: true } : {}),
    };
  }

  list(): ExternalToolRow[] {
    return [...this.#tools.values()].filter((tool) => tool.standalone).map((
      tool,
    ) => ({
      id: tool.id,
      name: tool.name,
      source: this.snapshot(tool.id)!,
    }));
  }

  launch(id: string): SignInTerminalLaunch | undefined {
    const tool = this.#tools.get(id);
    if (!tool?.launch) return;
    if (this.#entry(id).state !== "signed-out") return;
    return tool.launch();
  }

  refresh(id: string): Promise<void> | undefined {
    const tool = this.#tools.get(id);
    if (!tool) return;
    const entry = this.#entry(id);
    if (entry.pending) return entry.pending;
    const lifetime = this.#lifetime.signal;
    const generation = this.#generation;
    const publishChecking = entry.state !== "checking";
    entry.state = "checking";
    const settle = async () => {
      let result: ToolProbeResult = { state: "unavailable" };
      try {
        const probe = await tool.probe(lifetime);
        result = typeof probe === "string" ? { state: probe } : probe;
      } catch {
        /* Status is unknown; raw diagnostics may contain credentials. */
      }
      if (lifetime.aborted || generation !== this.generation()) return;
      entry.state = result.state;
      if (entry.state === "signed-in" || entry.state === "signed-out") {
        entry.lastGood = entry.state;
        entry.account = entry.state === "signed-in"
          ? normalizeProviderAccount(result.account)
          : undefined;
      }
      entry.checkedAt = Date.now();
      entry.pending = undefined;
      this.changed();
    };
    entry.pending = Promise.resolve().then(settle);
    if (publishChecking) this.changed();
    return entry.pending;
  }
}
