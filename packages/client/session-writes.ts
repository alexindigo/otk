// SPDX-License-Identifier: LGPL-3.0-only
import { isSessionID } from "@otk/protocol";
import type { ContentSession } from "@otk/protocol";
import type { SidecarConnection } from "./connection.ts";
import {
  admittedIntent,
  advanceIntent,
  type HeldIntent,
  type IntentFlight,
  intentWriteThrough,
  publishIntent,
} from "./publish-intent.ts";
import type { RequestOptions } from "./requests.ts";
import type { Selection } from "./session.ts";
import { createState, type StateFactory } from "./state.ts";

export type SessionWrite =
  | { kind: "rename"; sessionID: string; title: string }
  | { kind: "archive"; sessionID: string; archived: boolean }
  | { kind: "delete"; sessionID: string }
  | { kind: "fork"; sessionID: string; through?: string };
type Result = ContentSession | void;
type Flight = HeldIntent<SessionWrite> & {
  started?: true;
  done?: PromiseWithResolvers<Result>;
};
type Pending = Map<string, IntentFlight<Flight>>;

export function decodeSessionWrite(value: unknown): SessionWrite {
  const item = value as SessionWrite;
  if (!item || !isSessionID(item.sessionID)) {
    throw new TypeError("Invalid saved session target");
  }
  if (
    item.kind === "rename" && typeof item.title === "string" ||
    item.kind === "archive" && typeof item.archived === "boolean" ||
    item.kind === "delete" ||
    item.kind === "fork" &&
      (item.through === undefined || typeof item.through === "string")
  ) return item;
  throw new TypeError("Invalid saved session intent");
}

export function createSessionWrites(o: {
  connection(id: string): SidecarConnection;
  dispatch(
    target: Selection,
    choice: SessionWrite,
    options: RequestOptions,
  ): Promise<Result>;
  failed(target: Selection, cause: unknown): void;
  factory?: StateFactory;
}) {
  const clock = (o.factory ?? createState)({ revision: 0 });
  const owners = new Map<string, {
    principal: string | undefined;
    connection: SidecarConnection;
    storage?: ReturnType<typeof intentWriteThrough<SessionWrite>>;
    pending: Pending;
  }>();
  const changed = () => clock.update((s) => s.revision++);
  const selection = (sidecarId: string, sessionID: string) => ({
    sidecarId,
    sessionID,
  });
  const scope = (id: string) => {
    const connection = o.connection(id);
    const principal = connection.principal;
    let owner = owners.get(id);
    if (owner?.connection === connection && owner.principal === principal) {
      return owner;
    }
    const storage =
      typeof document !== "undefined" && principal && connection.requests
        ? intentWriteThrough({
          scope: [connection.base.href, "session-writes"],
          clientID: connection.requests.clientID,
          principal,
          decode: decodeSessionWrite,
          check: connection.requests,
          identify: ({ kind, sessionID }) => ({
            method: `session.${kind}`,
            sessionID,
          }),
        })
        : undefined;
    owner = { connection, principal, storage, pending: new Map() };
    owners.set(id, owner);
    try {
      const current = owner;
      storage?.restore((slot, pair) => {
        if (owners.get(id) !== current || current.pending.has(slot)) {
          return false;
        }
        current.pending.set(slot, pair);
        return true;
      }, () => {
        if (owners.get(id) !== current) return;
        try {
          storage.save(current.pending);
        } catch (cause) {
          o.failed(selection(id, ""), cause);
        }
        changed();
        pump(id, current);
      });
    } catch (cause) {
      o.failed(selection(id, ""), cause);
    }
    return owner;
  };
  function pump(id: string, owner: ReturnType<typeof scope>) {
    for (const [key, pair] of owner.pending) {
      const flight = pair.flight;
      if (flight.started) continue;
      flight.started = true;
      const target = selection(id, flight.value.sessionID);
      const remember = () => owner.storage?.save(owner.pending);
      const finish = () => {
        if (!advanceIntent(owner.pending, key, pair, (_key, next) => next)) {
          return;
        }
        try {
          remember();
        } catch (cause) {
          o.failed(target, cause);
        }
        changed();
        if (owners.get(id) === owner) pump(id, owner);
      };
      void Promise.resolve().then(() =>
        o.dispatch(target, flight.value, {
          intent: flight.intent,
          ...(owner.storage && admittedIntent(flight, remember)),
          owner: target.sessionID,
        })
      ).then((result) => {
        finish();
        flight.done?.resolve(result);
      }, (cause) => {
        finish();
        if (flight.done) flight.done.reject(cause);
        else o.failed(target, cause);
      });
    }
  }
  return {
    restore(id: string) {
      const owner = scope(id);
      if (owner.pending.size) changed();
      pump(id, owner);
    },
    pending(target: Selection): SessionWrite[] {
      void clock.state.revision;
      return [...owners.get(target.sidecarId)?.pending.values() ?? []].flatMap(
        ({ flight, queued }) => {
          const { value } = queued ?? flight;
          return value.sessionID === target.sessionID ? [value] : [];
        },
      );
    },
    submit(target: Selection, value: SessionWrite): Promise<Result> {
      const id = target.sidecarId, owner = scope(id);
      const intent = owner.connection.rpc.intent();
      const key = JSON.stringify([value.sessionID, value.kind]);
      const previous = owner.pending.get(key);
      if (previous && (value.kind === "delete" || value.kind === "fork")) {
        return (previous.flight.done ??= Promise.withResolvers()).promise;
      }
      const queued = previous?.queued, done = Promise.withResolvers<Result>();
      try {
        publishIntent(owner.pending, [[key, { intent, value, done }]], {
          admit: (_key, flight) => flight,
          remember: () => owner.storage?.save(owner.pending),
          publish: changed,
          pump: () => pump(id, owner),
        });
        queued?.done?.reject(
          new DOMException(
            "Another session choice replaced this one",
            "AbortError",
          ),
        );
      } catch (cause) {
        if (previous) {
          owner.pending.set(key, { flight: previous.flight, queued });
        } else owner.pending.delete(key);
        done.reject(cause);
      }
      return done.promise;
    },
  };
}
