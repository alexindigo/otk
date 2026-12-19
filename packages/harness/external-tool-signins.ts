// SPDX-License-Identifier: LGPL-3.0-only
import {
  type ExternalProviderSource,
  type ExternalToolRow,
  normalizeProviderAccount,
  type ProviderAccountIdentity,
  type SignInPromptRecognizer,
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
  recognize?: SignInPromptRecognizer;
  signOut?(signal: AbortSignal): Promise<void>;
}

interface Entry {
  state: ExternalProviderSource["state"];
  lastGood?: "signed-in" | "signed-out";
  account?: ProviderAccountIdentity;
  checkedAt?: number;
  pending?: Promise<void>;
  signingOut?: Promise<void>;
  signingIn?: boolean;
}

export function shouldPublishCheckingOnRefresh(entry: {
  state: ExternalProviderSource["state"];
  checkedAt?: number;
}): boolean {
  return entry.checkedAt === undefined || entry.state === "unavailable";
}

export function canLaunchSignIn(entry: {
  state: ExternalProviderSource["state"];
  lastGood?: "signed-in" | "signed-out";
  signingOut?: unknown;
  signingIn?: boolean;
}): boolean {
  return !entry.signingOut && !entry.signingIn &&
    (entry.state === "signed-out" ||
      (entry.state === "checking" && entry.lastGood === "signed-out"));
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

function accountEqual(
  previous: ProviderAccountIdentity | undefined,
  current: ProviderAccountIdentity | undefined,
): boolean {
  return previous?.email === current?.email &&
    previous?.plan === current?.plan &&
    previous?.org === current?.org;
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
    readonly probeTimeoutMs = 15_000,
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

  recognizer(id: string): SignInPromptRecognizer | undefined {
    return this.#tools.get(id)?.recognize;
  }

  launch(id: string): SignInTerminalLaunch | undefined {
    const tool = this.#tools.get(id);
    if (!tool?.launch) return;
    const entry = this.#entry(id);
    if (!canLaunchSignIn(entry)) return;
    const base = tool.launch();
    if (!base) return;
    const lifetime = this.#lifetime.signal;
    const generation = this.#generation;
    let reserved = false;
    let closed = false;
    return {
      argv: base.argv,
      cwd: base.cwd,
      arm: async () => {
        if (
          lifetime.aborted || generation !== this.generation() ||
          !canLaunchSignIn(entry)
        ) {
          throw new Error("A sign-in is already in progress for this tool.");
        }
        entry.signingIn = true;
        reserved = true;
        try {
          await base.arm?.();
        } catch (cause) {
          entry.signingIn = false;
          reserved = false;
          throw cause;
        }
      },
      close: async () => {
        if (closed) return;
        closed = true;
        if (reserved) {
          reserved = false;
          entry.signingIn = false;
        }
        await base.close?.();
      },
    };
  }

  async signOut(id: string, signal?: AbortSignal): Promise<void> {
    const tool = this.#tools.get(id);
    if (!tool?.signOut) {
      throw new Error("This tool cannot sign out from Settings.");
    }
    const entry = this.#entry(id);
    if (entry.signingIn) {
      throw new Error(
        "Finish or cancel the active sign-in before signing out.",
      );
    }
    const lifetime = this.#lifetime.signal;
    const generation = this.#generation;
    const active = signal ? AbortSignal.any([lifetime, signal]) : lifetime;
    const current = () => !lifetime.aborted && generation === this.generation();
    // Queue behind existing auth work; refreshes during logout join its readback.
    const previous = entry.signingOut ?? entry.pending ?? Promise.resolve();
    const pending = previous.catch(() => {}).then(async () => {
      active.throwIfAborted();
      if (!current()) throw new Error("This tool is no longer available here.");
      if (entry.signingIn) {
        throw new Error(
          "Finish or cancel the active sign-in before signing out.",
        );
      }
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

  async verify(id: string, signal?: AbortSignal): Promise<ToolEvidence> {
    const tool = this.#tools.get(id);
    if (!tool) return "unavailable";
    const entry = this.#entry(id);
    const lifetime = this.#lifetime.signal;
    const generation = this.#generation;
    const active = signal ? AbortSignal.any([lifetime, signal]) : lifetime;
    const current = () => !lifetime.aborted && generation === this.generation();
    const waitAbortable = (work: Promise<void> | undefined) =>
      work && raceAbort(work.catch(() => {}), active).catch(() => {});
    while (
      !active.aborted && current() && (entry.signingOut || entry.pending)
    ) {
      await waitAbortable(entry.signingOut ?? entry.pending);
    }
    if (active.aborted || !current()) return "unavailable";
    await waitAbortable(this.#probe(tool, entry));
    if (active.aborted || !current()) return "unavailable";
    return entry.state === "signed-in" || entry.state === "signed-out"
      ? entry.state
      : "unavailable";
  }

  #probe(tool: ExternalToolRegistration, entry: Entry): Promise<void> {
    if (entry.pending) return entry.pending;
    const lifetime = this.#lifetime.signal;
    const generation = this.#generation;
    const prevState = entry.state;
    const prevLastGood = entry.lastGood;
    const prevAccount = entry.account;
    const publishChecking = shouldPublishCheckingOnRefresh(entry);
    const notifyChecking = publishChecking && prevState !== "checking";
    if (publishChecking) entry.state = "checking";
    const settle = async () => {
      let result: ToolProbeResult = { state: "unavailable" };
      try {
        const probe = await tool.probe(
          AbortSignal.any([lifetime, AbortSignal.timeout(this.probeTimeoutMs)]),
        );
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
      if (
        notifyChecking || entry.state !== prevState ||
        entry.lastGood !== prevLastGood ||
        !accountEqual(prevAccount, entry.account)
      ) {
        this.changed();
      }
    };
    entry.pending = Promise.resolve().then(settle);
    if (notifyChecking) this.changed();
    return entry.pending;
  }
}
