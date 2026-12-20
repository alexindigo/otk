// SPDX-License-Identifier: LGPL-3.0-only
import type {
  ExternalProviderSource,
  ExternalToolRow,
  SignInTerminalLaunch,
} from "@otk/protocol";

export type ToolEvidence = "signed-in" | "signed-out" | "unavailable";
export interface ExternalToolRegistration {
  id: string;
  name: string;
  description: string;
  standalone?: boolean;
  probe(signal: AbortSignal): Promise<ToolEvidence>;
  launch?(): SignInTerminalLaunch | undefined;
}

interface Entry {
  state: ExternalProviderSource["state"];
  lastGood?: "signed-in" | "signed-out";
  checkedAt?: number;
  pending?: Promise<void>;
}

export class ExternalToolSignIns {
  #entries = new Map<string, Entry>();
  #lifetime = new AbortController();
  #generation: unknown;
  #tools: ReadonlyMap<string, ExternalToolRegistration>;
  readonly probeTimeoutMs = 15_000;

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

  async #probe(
    tool: ExternalToolRegistration,
    signal: AbortSignal,
  ): Promise<ToolEvidence> {
    const cancelled = Promise.withResolvers<ToolEvidence>();
    function onAbort() {
      cancelled.resolve("unavailable");
    }
    signal.addEventListener("abort", onAbort, { once: true });
    try {
      signal.throwIfAborted();
      const state = await Promise.race([tool.probe(signal), cancelled.promise]);
      return signal.aborted ? "unavailable" : state;
    } catch {
      // Status is unknown; raw diagnostics may contain credentials.
      return "unavailable";
    } finally {
      signal.removeEventListener("abort", onAbort);
    }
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
      const signal = AbortSignal.any([
        lifetime,
        AbortSignal.timeout(this.probeTimeoutMs),
      ]);
      const state = await this.#probe(tool, signal);
      if (lifetime.aborted || generation !== this.generation()) return;
      entry.state = state;
      if (entry.state === "signed-in" || entry.state === "signed-out") {
        entry.lastGood = entry.state;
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
