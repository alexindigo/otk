// SPDX-License-Identifier: LGPL-3.0-only
import type { SidecarConnection } from "./connection.ts";
import { folderName } from "./project-names.ts";
import {
  admittedIntent,
  advanceIntent,
  type HeldIntent,
  type IntentFlight,
  intentWriteThrough,
  publishIntent,
} from "./publish-intent.ts";
import { createState, type StateFactory } from "./state.ts";

type NameWrite = {
  directory: string;
  projectID: string;
  name: string;
  before?: string;
};
type Flight = HeldIntent<NameWrite> & {
  running?: boolean;
  done?: PromiseWithResolvers<void>;
};

export function decodeNameWrite(value: unknown): NameWrite {
  const item = value as NameWrite;
  if (
    !item || typeof item.directory !== "string" || !item.directory ||
    typeof item.projectID !== "string" || !item.projectID ||
    typeof item.name !== "string" ||
    (item.before !== undefined && typeof item.before !== "string")
  ) throw new TypeError("Invalid project name intent");
  return item;
}

export function createProjectNameWrites(o: {
  connection(): SidecarConnection;
  factory?: StateFactory;
  failed?(cause: unknown): void;
}) {
  const pending = new Map<string, IntentFlight<Flight>>();
  const confirmed = new Map<string, NameWrite>();
  const clock = (o.factory ?? createState)({ revision: 0 });
  let identity: string | undefined;
  let storage: ReturnType<typeof intentWriteThrough<NameWrite>> | undefined;
  const changed = () => clock.update((s) => s.revision++);
  const remember = () => storage?.save(pending);
  function restore() {
    const connection = o.connection();
    if (typeof document === "undefined" || !connection.principal) return;
    const principal = connection.principal,
      clientID = connection.requests.clientID;
    const key = JSON.stringify([connection.base.href, principal, clientID]);
    if (key === identity) return;
    identity = key;
    pending.clear();
    confirmed.clear();
    storage = intentWriteThrough({
      scope: [connection.base.href, "project-names"],
      principal,
      clientID,
      decode: decodeNameWrite,
      check: connection.requests,
      identify: () => ({ method: "project.update" }),
    });
    try {
      const journal = storage;
      journal.restore((id, pair) => {
        if (storage !== journal || pending.has(id)) return false;
        pending.set(id, pair);
        return true;
      }, () => {
        if (storage !== journal) return;
        try {
          remember();
        } catch (cause) {
          o.failed?.(cause);
        }
        changed();
        pump();
      });
    } catch (cause) {
      o.failed?.(cause);
    }
    changed();
  }
  function pump() {
    for (const [directory, pair] of pending) {
      const flight = pair.flight;
      if (flight.running) continue;
      flight.running = true;
      const { name, projectID } = flight.value;
      const finish = () => {
        if (advanceIntent(pending, directory, pair, (_id, next) => next)) {
          try {
            remember();
          } catch (cause) {
            o.failed?.(cause);
          }
          changed();
          pump();
        }
      };
      void Promise.resolve().then(() =>
        o.connection().rpc.call("project.update", {
          directory,
          projectID,
          patch: { name },
        }, { ...admittedIntent(flight, remember), owner: directory })
      ).then(() => {
        // project.update succeeds only after exact native readback of this value.
        if (pending.get(directory) === pair) {
          confirmed.set(directory, flight.value);
        }
        finish();
        flight.done?.resolve();
      }, (cause) => {
        finish();
        if (flight.done) flight.done.reject(cause);
        else o.failed?.(cause);
      });
    }
  }
  return {
    restore() {
      restore();
      pump();
    },
    unsettled(directory: string) {
      void clock.state.revision;
      return pending.has(directory);
    },
    name(directory: string, published?: string) {
      void clock.state.revision;
      const item = pending.get(directory),
        request = (item?.queued ?? item?.flight)?.value;
      const receipt = confirmed.get(directory);
      const value = request ??
        (receipt && (published ?? "") === (receipt.before ?? "")
          ? receipt
          : undefined);
      return value ? value.name || folderName(directory) : undefined;
    },
    change(value: NameWrite): Promise<void> {
      restore();
      const key = value.directory,
        previous = pending.get(key),
        queued = previous?.queued;
      const done = Promise.withResolvers<void>();
      try {
        publishIntent(pending, [[key, {
          intent: o.connection().rpc.intent(),
          value,
          done,
        }]], {
          admit: (_id, next) => next,
          remember,
          publish: changed,
          pump,
        });
        queued?.done?.reject(
          new DOMException("Another name replaced this one", "AbortError"),
        );
      } catch (cause) {
        if (previous) pending.set(key, { flight: previous.flight, queued });
        else pending.delete(key);
        done.reject(cause);
      }
      return done.promise;
    },
  };
}
