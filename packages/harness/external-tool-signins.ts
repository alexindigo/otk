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
  signOut?(signal: AbortSignal): Promise<void>;
}

interface Entry {
  state: ExternalProviderSource["state"];
  lastGood?: "signed-in" | "signed-out";
  checkedAt?: number;
  pending?: Promise<void>;
  signingOut?: Promise<void>;
}

export function raceAbort<T>(
  work: Promise<T>,
  signal: AbortSignal,
): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason);
  let onAbort: (() => void) | undefined;
  return Promise.race([
    work,
    new Promise<never>((_resolve, reject) => {
      onAbort = () => reject(signal.reason);
      signal.addEventListener("abort", onAbort, { once: true });
    }),
  ]).finally(() => {
    if (onAbort) signal.removeEventListener("abort", onAbort);
  });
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
      ...(tool.launch ? { signIn: true } : {}),
      ...(tool.signOut ? { signOut: true } : {}),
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
    const entry = this.#entry(id);
    if (entry.state !== "signed-out" || entry.signingOut) return;
    return tool.launch();
  }

  async signOut(id: string, signal?: AbortSignal): Promise<void> {
    const tool = this.#tools.get(id);
    if (!tool?.signOut) {
      throw new Error("This tool cannot sign out from Settings.");
    }
    const entry = this.#entry(id);
    const lifetime = this.#lifetime.signal;
    const generation = this.#generation;
    const active = signal ? AbortSignal.any([lifetime, signal]) : lifetime;
    const current = () => !lifetime.aborted && generation === this.generation();
    // Queue behind existing auth work; refreshes during logout join its readback.
    const previous = entry.signingOut ?? entry.pending ?? Promise.resolve();
    const pending = previous.catch(() => {}).then(async () => {
      active.throwIfAborted();
      if (!current()) throw new Error("This tool is no longer available here.");
      try {
        await tool.signOut!(active);
      } finally {
        if (current()) await this.#probe(tool, entry);
      }
      active.throwIfAborted();
      if (!current()) throw new Error("This tool is no longer available here.");
    }).finally(() => {
      if (entry.signingOut === pending) entry.signingOut = undefined;
    });
    entry.signingOut = pending;
    pending.catch(() => {});
    await raceAbort(pending, active);
  }

  refresh(id: string): Promise<void> | undefined {
    const tool = this.#tools.get(id);
    if (!tool) return;
    const entry = this.#entry(id);
    return entry.signingOut?.catch(() => {}) ?? this.#probe(tool, entry);
  }

  #probe(tool: ExternalToolRegistration, entry: Entry): Promise<void> {
    if (entry.pending) return entry.pending;
    const lifetime = this.#lifetime.signal;
    const generation = this.#generation;
    const publishChecking = entry.state !== "checking";
    entry.state = "checking";
    const settle = async () => {
      let state: ToolEvidence = "unavailable";
      try {
        state = await tool.probe(lifetime);
      } catch {
        /* Status is unknown; raw diagnostics may contain credentials. */
      }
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
