// SPDX-License-Identifier: LGPL-3.0-only
import type { DigestBridge } from "../digest/bridge.ts";
import type { ProgressFacts } from "@otk/protocol";
import type { FrameSource } from "../ws/connections.ts";

type ProgressPort = Pick<
  DigestBridge,
  "progress" | "observeProgress" | "scope" | "release"
>;

export function combineDigestProgress(values: ProgressFacts[]): ProgressFacts {
  if (values.length === 1) return values[0];
  const sum = (
    key: "completed" | "queued" | "chunks" | "messages" | "activeMs",
  ) => values.reduce((total, value) => total + value[key], 0);
  const queued = sum("queued");
  const eligible = values.some((value) => value.eligible === null)
    ? null
    : values.reduce((total, value) => total + value.eligible!, 0);
  const discovery = values.every((value) => value.discovery === "complete")
    ? "complete"
    : values.some((value) =>
        value.discovery === "enumerating" || value.eligible === null
      )
    ? "enumerating"
    : values.some((value) => value.discovery !== undefined)
    ? "summaries"
    : undefined;
  return {
    directory: values[0].directory,
    generation: JSON.stringify(values.map((value) => value.generation)),
    phase: queued ? "summaries" : eligible === null ? "enumerating" : "ready",
    eligible,
    ...(discovery ? { discovery } : {}),
    queued,
    completed: sum("completed"),
    chunks: sum("chunks"),
    messages: sum("messages"),
    activeMs: sum("activeMs"),
    started: Math.min(...values.map((value) => value.started)),
    advanced: Math.max(...values.map((value) => value.advanced)),
    wait: values.find((value) => value.wait)?.wait,
  };
}

/** Stable signature used to suppress identical periodic digest.progress heartbeats. */
export function progressFrameSignature(
  values: readonly ProgressFacts[],
): string {
  return JSON.stringify(values);
}

export interface BridgeScopeState {
  sessions: readonly string[];
  pendingPage: boolean;
}

/** Return the actively selected session only for the bridge that owns it. */
export function selectedSessionForBridge(
  selected: string | undefined,
  owner: (id: string) => string | undefined,
  bridgeID: string,
): string[] {
  return selected && owner(selected) === bridgeID ? [selected] : [];
}

/** Whether two per-bridge digest scope payloads are identical. */
export function sameBridgeScope(
  previous: BridgeScopeState | undefined,
  next: BridgeScopeState,
): boolean {
  return previous !== undefined &&
    previous.pendingPage === next.pendingPage &&
    previous.sessions.length === next.sessions.length &&
    previous.sessions.every((id, index) => id === next.sessions[index]);
}

/** One frame, one record per visible scope; a page parks only its own worker. */
export function digestProgressSource(
  source: ProgressPort | {
    bridges: ReadonlyMap<string, ProgressPort>;
    owner(id: string): string | undefined;
    observeBridges?(listener: () => void): () => void;
  },
): FrameSource {
  const { bridges, owner, observeBridges } = "bridges" in source ? source : {
    bridges: new Map([["default", source]]),
    owner: () => "default",
    observeBridges: undefined,
  };
  return {
    listen: () => () => {},
    open(view, socketID) {
      const lease = `view:${socketID}`;
      const frame = () => {
        const scopes = new Map<string | undefined, ProgressFacts[]>();
        const directory = view().directory;
        for (const bridge of bridges.values()) {
          for (const value of bridge.progress()) {
            if (
              value.directory !== undefined && value.directory !== directory
            ) continue;
            const group = scopes.get(value.directory);
            if (group) group.push(value);
            else scopes.set(value.directory, [value]);
          }
        }
        return {
          t: "digest.progress" as const,
          values: [...scopes.values()].map(combineDigestProgress),
        };
      };
      let pending: string | undefined;
      let selectedID: string | undefined;
      let selectedOwner: string | undefined;
      let lastEmitted: string | undefined;
      const sentScopes = new Map<ProgressPort, BridgeScopeState>();
      const scope = () => {
        const { selected, pageSettled } = view();
        const currentOwner = selected ? owner(selected) : undefined;
        return {
          pending: selected && !pageSettled ? currentOwner : undefined,
          selected,
          selectedOwner: currentOwner,
        };
      };
      const update = () => {
        const next = scope();
        pending = next.pending;
        selectedID = next.selected;
        selectedOwner = next.selectedOwner;
        for (const [id, bridge] of bridges) {
          const payload: BridgeScopeState = {
            sessions: selectedSessionForBridge(selectedID, owner, id),
            pendingPage: id === pending,
          };
          if (sameBridgeScope(sentScopes.get(bridge), payload)) continue;
          sentScopes.set(bridge, payload);
          bridge.scope(lease, {
            sessions: [...payload.sessions],
            pendingPage: payload.pendingPage,
          });
        }
      };
      return {
        viewChanged: () => {
          lastEmitted = undefined;
          update();
        },
        entriesChanged: (rows) => {
          const selected = view().selected;
          if (!selected || (rows && !rows.includes(selected))) return;
          const next = scope();
          if (
            next.pending !== pending ||
            next.selected !== selectedID ||
            next.selectedOwner !== selectedOwner
          ) update();
        },
        close: () => {
          for (const bridge of bridges.values()) bridge.release(lease);
          sentScopes.clear();
        },
        snapshot: () => {
          const next = frame();
          lastEmitted = progressFrameSignature(next.values);
          return next;
        },
        listen: (listener) => {
          const emitIfChanged = () => {
            const next = frame();
            const signature = progressFrameSignature(next.values);
            if (signature === lastEmitted) return;
            lastEmitted = signature;
            listener(next);
          };
          const subscriptions = new Map<ProgressPort, () => void>();
          function reconcile() {
            const current = new Set(bridges.values());
            for (const [bridge, stop] of subscriptions) {
              if (current.has(bridge)) continue;
              stop();
              bridge.release(lease);
              sentScopes.delete(bridge);
              subscriptions.delete(bridge);
            }
            for (const bridge of current) {
              if (subscriptions.has(bridge)) continue;
              subscriptions.set(
                bridge,
                bridge.observeProgress(emitIfChanged),
              );
            }
          }
          reconcile();
          const stopUpdates = observeBridges?.(() => {
            reconcile();
            update();
            emitIfChanged();
          });
          return () => {
            stopUpdates?.();
            for (const stop of subscriptions.values()) stop();
          };
        },
      };
    },
  };
}
