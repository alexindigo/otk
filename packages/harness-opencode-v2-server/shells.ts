// SPDX-License-Identifier: LGPL-3.0-only
import { isShellNotFoundError } from "@opencode/client";
import { V2OperationFailure as OperationFailure } from "./native-failures.ts";
import {
  type ActionOperation,
  type OpenCodeClient,
  type V2Client,
  V2HttpFailure,
} from "./client.ts";
import { opencodeV2SessionID as ids } from "./ids.ts";
import { interrupt } from "./interrupt.ts";
import {
  evaluateShellProcessLiveness,
  evaluateShellStall,
  shellCommandPreview,
  type ShellEnvironmentProbe,
} from "./shell-liveness.ts";
import { runBoundedConcurrency } from "./startup-chunks.ts";
import type { V2Event } from "./stream.ts";

type Location = { directory: string; workspaceID?: string };
type Info = Awaited<
  ReturnType<OpenCodeClient["shell"]["list"]>
>["data"][number];
type ShellOwner =
  | { state: "running"; location: Location }
  | { state: "terminal" | "absent" | "ambiguous" | "foreign" };

/** Inert `synthetic` inbox rows (`!shell`, fork notices, restart notices)
 * are admitted with `resume: false` and never start a continuation. Only
 * model background jobs (`jobID`) and subagent reports wake the runner. */
export function isInertSyntheticInboxItem(item: unknown): boolean {
  if (
    !item || typeof item !== "object" ||
    Reflect.get(item, "type") !== "synthetic"
  ) return false;
  const payload: unknown = Reflect.get(item, "payload");
  const meta: unknown = payload && typeof payload === "object"
    ? Reflect.get(payload, "metadata")
    : undefined;
  if (
    meta && typeof meta === "object" &&
    (typeof Reflect.get(meta, "jobID") === "string" ||
      Reflect.get(meta, "source") === "subagent")
  ) return false;
  return true;
}

/** V2 parks user-shell results (including launch failures) with resume:false.
 * A model shell's background result has a job ID and wakes the runner. */
export function parkedShellResult(item: unknown): boolean {
  if (
    !item || typeof item !== "object" ||
    Reflect.get(item, "type") !== "synthetic"
  ) {
    return false;
  }
  const payload: unknown = Reflect.get(item, "payload");
  const meta: unknown = payload && typeof payload === "object"
    ? Reflect.get(payload, "metadata")
    : undefined;
  return !!meta && typeof meta === "object" &&
    Reflect.get(meta, "source") === "shell" &&
    Reflect.get(meta, "jobID") === undefined &&
    (typeof Reflect.get(meta, "shellID") === "string" ||
      Reflect.get(meta, "state") === "error");
}

export interface RunningShell {
  id: string;
  sessionID: string;
  location: Location;
  started: number;
  title?: string;
  pid?: number;
  file?: string;
  command?: string;
  stalledSince?: number;
}

function missingShell(): OperationFailure {
  return new OperationFailure(
    "rejected",
    "shell-not-running",
    undefined,
    { reason: "That shell is not running in this session." },
  );
}
/** Scalar activity, independent of transcript demand and session executions. */
export class V2Shells {
  #running = new Map<string, RunningShell>();
  #bySession = new Map<string, Map<string, RunningShell>>();
  #ended = new Map<string, Set<string>>();
  #progress = new Map<string, {
    size?: number;
    mtimeMs?: number;
    lastProgressAt: number;
  }>();
  #observeEnd(sessionID: string, id: string): void {
    const ended = this.#ended.get(sessionID) ?? new Set<string>();
    ended.add(id);
    this.#ended.set(sessionID, ended);
  }
  terminals(sessionID: string): string[] {
    return [...this.#ended.get(sessionID) ?? []];
  }
  #add(shell: RunningShell): void {
    this.#running.set(shell.id, shell);
    let rows = this.#bySession.get(shell.sessionID);
    if (!rows) this.#bySession.set(shell.sessionID, rows = new Map());
    rows.set(shell.id, shell);
  }
  #remove(id: string): void {
    this.#progress.delete(id);
    const shell = this.#running.get(id);
    if (!shell) return;
    this.#running.delete(id);
    const rows = this.#bySession.get(shell.sessionID)!;
    rows.delete(id);
    if (!rows.size) this.#bySession.delete(shell.sessionID);
  }
  sessions(): string[] {
    return [...this.#bySession.keys()];
  }
  busy(sessionID: string): boolean {
    return this.#bySession.has(sessionID);
  }
  keys(sessionID: string): string[] {
    return [...(this.#bySession.get(sessionID)?.keys() ?? [])];
  }
  items(
    sessionID: string,
  ): {
    id: string;
    kind: "shell";
    label: string;
    title: string;
    startedAt: number;
    command?: string;
    stalledSince?: number;
  }[] {
    return [...(this.#bySession.get(sessionID)?.values() ?? [])]
      .map((shell) => ({
        id: shell.id,
        kind: "shell" as const,
        label: "Shell",
        title: shell.title ?? "Shell",
        startedAt: shell.started,
        ...(shell.command === undefined ? {} : { command: shell.command }),
        ...(shell.stalledSince === undefined
          ? {}
          : { stalledSince: shell.stalledSince }),
      }));
  }
  clear(): void {
    this.#running.clear();
    this.#bySession.clear();
    this.#ended.clear();
    this.#progress.clear();
  }
  retire(sessionID: string): void {
    for (const id of this.keys(sessionID)) this.#remove(id);
    this.#ended.delete(sessionID);
  }
  async snapshot(
    client: V2Client,
    locations: readonly Location[],
    signal: AbortSignal,
    lane: Parameters<V2Client["read"]>[2] = "background",
  ): Promise<RunningShell[]> {
    const perLocation: RunningShell[][] = Array.from(
      { length: locations.length },
      () => [],
    );
    await runBoundedConcurrency(
      locations.map((location, index) => ({ location, index })),
      8,
      async ({ location, index }) => {
        const result = await client.read(
          (api) => api.shell.list({ location }, { signal }),
          signal,
          lane,
        );
        for (const info of result.data) {
          const shell = this.#map(info, location);
          if (shell) perLocation[index].push(shell);
        }
      },
      signal,
    );
    return perLocation.flat();
  }
  replace(rows: readonly RunningShell[]): void {
    const progress = new Map(this.#progress);
    const stalled = new Map(
      [...this.#running.values()].map((
        shell,
      ) => [shell.id, shell.stalledSince]),
    );
    this.clear();
    for (const shell of rows) {
      this.#add({ ...shell, stalledSince: stalled.get(shell.id) });
      const previous = progress.get(shell.id);
      if (previous) this.#progress.set(shell.id, previous);
    }
  }
  /** Review previously observed shells without waking historical locations. */
  async reconcile(
    client: V2Client,
    signal: AbortSignal,
    current: () => boolean,
    lane: Parameters<V2Client["read"]>[2] = "activity",
    options?: {
      probe: ShellEnvironmentProbe;
      service: V2Client["service"];
      sessionRunning(sessionID: string): boolean;
      now?: number;
      thresholdMs?: number;
    },
  ): Promise<Set<string>> {
    const captured = [...this.#running.values()];
    const locations = new Map(captured.map((shell) => [
      JSON.stringify([shell.location.directory, shell.location.workspaceID]),
      shell.location,
    ]));
    const present = new Set(
      (await this.snapshot(client, [...locations.values()], signal, lane)).map((
        { id },
      ) => id),
    );
    const dirty = new Set<string>();
    if (!current()) return dirty;
    for (const shell of captured) {
      if (present.has(shell.id) || this.#running.get(shell.id) !== shell) {
        continue;
      }
      this.#observeEnd(shell.sessionID, shell.id);
      this.#remove(shell.id);
      dirty.add(shell.sessionID);
    }
    if (!options) return dirty;
    const remaining = [...this.#running.values()];
    const probed = await options.probe(remaining, options.service, signal);
    const now = options.now ?? Date.now();
    for (const shell of remaining) {
      if (!current() || signal.aborted) return dirty;
      if (this.#running.get(shell.id) !== shell) continue;
      const result = probed.get(shell.id);
      if (
        evaluateShellProcessLiveness(result?.process, shell.started) === "dead"
      ) {
        await client.boundedEffect(
          async (api) => {
            await api.shell.remove({ id: shell.id, location: shell.location });
            return true;
          },
          5_000,
          { signal, beforeEffect: () => Promise.resolve() },
        ).catch(() => false);
        if (!current() || signal.aborted) return dirty;
        if (this.#running.get(shell.id) !== shell) continue;
        this.#observeEnd(shell.sessionID, shell.id);
        this.#remove(shell.id);
        dirty.add(shell.sessionID);
        continue;
      }
      if (
        options.sessionRunning(shell.sessionID) &&
        shell.stalledSince !== undefined
      ) {
        shell.stalledSince = undefined;
        dirty.add(shell.sessionID);
      }
      const file = result?.file;
      if (!file?.exists) continue;
      let progress = this.#progress.get(shell.id);
      if (!progress) {
        progress = {
          size: file.size,
          mtimeMs: file.mtimeMs,
          lastProgressAt:
            file.mtimeMs !== undefined && Number.isFinite(file.mtimeMs)
              ? Math.min(file.mtimeMs, now)
              : now,
        };
        this.#progress.set(shell.id, progress);
      } else if (
        progress.size !== file.size || progress.mtimeMs !== file.mtimeMs
      ) {
        progress.size = file.size;
        progress.mtimeMs = file.mtimeMs;
        progress.lastProgressAt = now;
      }
      const stalledSince = evaluateShellStall({
        sessionRunning: options.sessionRunning(shell.sessionID),
        fileExists: file.exists,
        lastProgressAt: progress.lastProgressAt,
        now,
        thresholdMs: options.thresholdMs,
      });
      if (shell.stalledSince !== stalledSince) {
        shell.stalledSince = stalledSince;
        dirty.add(shell.sessionID);
      }
    }
    return dirty;
  }
  #map(info: Info, location: Location): RunningShell | undefined {
    const sessionID = info.metadata.sessionID;
    if (
      typeof sessionID !== "string" || sessionID === "global" ||
      info.status !== "running"
    ) return;
    return {
      id: info.id,
      sessionID,
      location,
      started: info.time.started,
      pid: info.pid,
      file: info.file,
      command: shellCommandPreview(info.command),
      title: typeof info.metadata.description === "string"
        ? info.metadata.description
        : info.command,
    };
  }
  event(event: V2Event): { sessionID: string } | undefined {
    const info = event.type === "shell.created"
      ? event.data.info
      : event.data.shell;
    if (
      (event.type === "shell.created" ||
        event.type === "session.shell.started") &&
      info && typeof info === "object"
    ) {
      const raw = info as Info;
      if (!event.location || !raw.metadata || !raw.time) return;
      const shell = this.#map(raw, event.location);
      if (!shell || this.#running.has(shell.id)) return;
      this.#add(shell);
      return { sessionID: shell.sessionID };
    }
    if (
      !["shell.exited", "shell.deleted", "session.shell.ended"].includes(
        event.type,
      )
    ) return;
    const id =
      event.type === "session.shell.ended" && info && typeof info === "object"
        ? Reflect.get(info, "id")
        : event.data.id;
    if (typeof id !== "string") return;
    const shell = this.#running.get(id);
    const sessionID = shell?.sessionID ??
      (event.type === "session.shell.ended" &&
          typeof event.data.sessionID === "string"
        ? event.data.sessionID
        : undefined);
    // A session-scoped terminal can retire work even after a lost start.
    // Roster retirement is not evidence that a session exchange completed.
    if (!sessionID || sessionID === "global") return;
    this.#observeEnd(sessionID, id);
    this.#remove(id);
    return { sessionID };
  }
  /** Stock V2 shells do not move with the session. Its current directory is a
   * candidate for a positive match, but a miss there is not negative evidence. */
  async #exactOwner(
    client: V2Client,
    sessionID: string,
    shellID: string,
    signal?: AbortSignal,
  ): Promise<ShellOwner> {
    const original = this.#bySession.get(sessionID)?.get(shellID)?.location;
    let location = original;
    if (!location) {
      const session = await client.read(
        (api) => api.session.get({ sessionID }, { signal }),
        signal,
        "interactive",
      );
      if (session?.id !== sessionID) return { state: "ambiguous" };
      location = session.location;
    }
    // The 2.2.6 public shell routes cannot select a workspace-specific instance.
    if (!location?.directory || location.workspaceID !== undefined) {
      return { state: "ambiguous" };
    }
    const route = { id: shellID, location: { directory: location.directory } };
    try {
      const result = await client.read(
        (api) => api.shell.get(route, { signal }),
        signal,
        "interactive",
      );
      const info = result?.data;
      if (
        result?.location?.directory !== route.location.directory ||
        info?.id !== shellID || typeof info.metadata?.sessionID !== "string"
      ) {
        return { state: "ambiguous" };
      }
      if (info.metadata.sessionID !== sessionID) return { state: "foreign" };
      if (info.status === "running") {
        return { state: "running", location: route.location };
      }
      if (
        info.status === "exited" || info.status === "timeout" ||
        info.status === "killed"
      ) return { state: "terminal" };
      return { state: "ambiguous" };
    } catch (cause) {
      signal?.throwIfAborted();
      const error = cause instanceof OperationFailure ? cause.cause : undefined;
      if (
        !client.signal.aborted && error instanceof V2HttpFailure &&
        error.status === 404 && isShellNotFoundError(error.cause) &&
        error.cause.id === shellID
      ) {
        return { state: original ? "absent" : "ambiguous" };
      }
      throw cause;
    }
  }

  async lookupOwner(
    client: V2Client,
    id: string,
    shellID: string,
    signal?: AbortSignal,
  ): Promise<"absent" | "present" | "ambiguous"> {
    const { state } = await this.#exactOwner(
      client,
      ids.decode(id),
      shellID,
      signal,
    );
    if (state === "absent") return "absent";
    return state === "running" || state === "terminal"
      ? "present"
      : "ambiguous";
  }

  /** Only a confirmed running shell at its exact native location may be deleted. */
  async terminate(
    client: V2Client,
    id: string,
    shellID: string,
    operation?: ActionOperation,
  ): Promise<void> {
    const owner = await this.#exactOwner(
      client,
      ids.decode(id),
      shellID,
      operation?.signal,
    );
    if (owner.state === "absent" || owner.state === "terminal") {
      throw missingShell();
    }
    if (owner.state !== "running") {
      throw new OperationFailure("rejected", "native.rejected", undefined, {
        reason:
          "Could not confirm that this shell belongs to the session at its native location.",
      });
    }
    if (
      !await this.#terminate(
        client,
        { id: shellID, location: owner.location },
        operation,
      )
    ) {
      throw missingShell();
    }
    // Exit/deletion events own the roster, not the caller or its HTTP receipt.
  }
  async #terminate(
    client: V2Client,
    shell: Pick<RunningShell, "id" | "location">,
    operation?: ActionOperation,
  ): Promise<boolean> {
    return (await client.effect(
      async (api) => {
        await api.shell.remove({ id: shell.id, location: shell.location });
        return true;
      },
      operation,
      ["ShellNotFoundError"],
    )) === true;
  }
  /** Interrupt immediately, then discover and terminate only this session's shells. */
  async interrupt(
    client: V2Client,
    id: string,
    operation?: ActionOperation,
  ): Promise<void> {
    const sessionID = ids.decode(id);
    await interrupt(client, id, operation);
    const session = await client.read(
      (api) => api.session.get({ sessionID }),
      operation?.signal,
      "interactive",
    );
    const locations = new Map<string, Location>([[
      session.location.directory,
      session.location,
    ]]);
    for (const shell of this.#running.values()) {
      if (shell.sessionID === sessionID) {
        locations.set(shell.location.directory, shell.location);
      }
    }
    const rows = await this.snapshot(
      client,
      [...locations.values()],
      operation?.signal ?? client.signal,
    );
    for (const shell of rows) {
      if (shell.sessionID !== sessionID) continue;
      await this.#terminate(client, shell, operation);
    }
  }
}
