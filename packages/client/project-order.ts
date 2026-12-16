// SPDX-License-Identifier: LGPL-3.0-only
import type {
  ProjectMove,
  ProjectOrderEntry,
  ProjectOrderFrame,
  ServerFrame,
} from "@otk/protocol";
import { createState, type StateFactory } from "./state.ts";
import type { SidecarConnection } from "./connection.ts";
import {
  admittedIntent,
  advanceIntent,
  type HeldIntent,
  type IntentFlight,
  intentWriteThrough,
  publishIntent,
} from "./publish-intent.ts";

export function moveProjectEntries(
  rows: readonly ProjectOrderEntry[],
  move: ProjectMove,
) {
  const target = "before" in move ? move.before : move.after;
  if (target === move.id) return rows;
  const moved = rows.find((row) => row.id === move.id);
  const rest = rows.filter((row) => row.id !== move.id);
  const index = rest.findIndex((row) => row.id === target);
  if (!moved || index < 0) return rows;
  rest.splice(index + ("after" in move ? 1 : 0), 0, moved);
  return rest;
}

function decodeProjectMove(value: unknown): ProjectMove {
  const move = value as ProjectMove;
  if (
    !move || typeof move.id !== "string" ||
    !(("before" in move && typeof move.before === "string") ||
      ("after" in move && typeof move.after === "string"))
  ) {
    throw new Error("Invalid saved project move");
  }
  return move;
}

type ProjectFlight = HeldIntent<ProjectMove> & {
  done?: PromiseWithResolvers<void>;
  started?: true;
};

interface Slot {
  id: string;
  rank: number;
  ordinal: number;
}

/** One complete replica per connection; never creates an order from row arrivals. */
export function createProjectOrder(factory: StateFactory = createState, io?: {
  connection(): SidecarConnection;
  failed(cause: unknown): void;
}) {
  let of = new Map<string, Slot>();
  let accepted: readonly ProjectOrderEntry[] = [];
  let seeded = false;
  const clock = factory({ revision: 0, edits: 0 });
  const choices = new Map<string, IntentFlight<ProjectFlight>>();
  let storage: ReturnType<typeof intentWriteThrough<ProjectMove>> | undefined;
  let identity: string | undefined;
  function publish() {
    const rows = [...choices.values()].reduce(
      (rows, { flight, queued }) =>
        moveProjectEntries(rows, (queued ?? flight).value),
      accepted,
    );
    const slots = new Map<string, Slot>();
    rows.forEach(({ id, directories }, rank) => {
      directories.forEach((directory, ordinal) =>
        slots.set(directory, { id, rank, ordinal })
      );
    });
    of = slots;
    clock.update((state) => state.edits++);
  }
  function remember() {
    storage?.save(choices);
  }
  function restore() {
    if (!io || typeof document === "undefined") return;
    const conn = io.connection();
    const scope = [conn.base.href, "project-order"];
    const clientID = conn.requests.clientID;
    const key = JSON.stringify([...scope, clientID, conn.principal]);
    if (key === identity) return;
    identity = key;
    choices.clear();
    storage = intentWriteThrough({
      scope,
      clientID,
      principal: conn.principal,
      decode: decodeProjectMove,
      check: conn.requests,
      identify: () => ({ method: "projects.move" }),
    });
    try {
      const journal = storage;
      journal.restore((key, pair) => {
        if (storage !== journal || choices.has(key)) return false;
        choices.set(key, pair);
        return true;
      }, () => {
        if (storage !== journal) return;
        try {
          remember();
        } catch (cause) {
          io.failed(cause);
        }
        publish();
        pump();
      });
    } catch (cause) {
      io.failed(cause);
    }
  }
  function pump() {
    if (!order.ready || !io) return;
    for (const [key, pair] of choices) {
      if (pair.flight.started) continue;
      pair.flight.started = true;
      queueMicrotask(() => void send(key, pair));
    }
  }
  async function send(key: string, pair: IntentFlight<ProjectFlight>) {
    if (!io || choices.get(key) !== pair) return;
    const flight = pair.flight;
    try {
      const result = await io.connection().rpc.call(
        "projects.move",
        flight.value,
        admittedIntent(flight, remember),
      );
      if (choices.get(key) !== pair) return;
      if (result.projection?.order) order.receive(result.projection.order);
      else await order.settled(result.revision);
      flight.done?.resolve();
    } catch (cause) {
      if (flight.done) flight.done.reject(cause);
      else io.failed(cause);
    } finally {
      finish(key, pair);
    }
  }
  function finish(key: string, pair: IntentFlight<ProjectFlight>) {
    if (!advanceIntent(choices, key, pair, (_key, next) => next)) return;
    try {
      remember();
    } catch (cause) {
      io?.failed(cause);
    }
    publish();
    pump();
  }
  const waiters = new Set<{
    revision: number;
    resolve(): void;
    reject(error: Error): void;
  }>();
  function resetAuthority() {
    seeded = accepted.length > 0;
    clock.update((s) => s.revision = 0);
    for (const waiter of waiters) {
      waiter.reject(new Error("Project order connection changed"));
    }
    waiters.clear();
  }
  function reset() {
    seeded = false;
    accepted = [];
    of = new Map();
    clock.update((s) => s.revision = 0);
    for (const waiter of waiters) {
      waiter.reject(new Error("Project order connection changed"));
    }
    waiters.clear();
  }
  const order = {
    get ready() {
      return clock.state.revision > 0;
    },
    get hasData() {
      void clock.state.edits;
      return clock.state.revision > 0 || seeded;
    },
    snapshot(): ProjectOrderFrame | undefined {
      const revision = clock.state.revision;
      if (revision <= 0) return undefined;
      return { t: "projects.order", revision, projects: [...accepted] };
    },
    seed(cached: ProjectOrderFrame) {
      if (clock.state.revision > 0 || accepted.length > 0) return;
      seeded = true;
      accepted = cached.projects;
      publish();
    },
    clearSeed() {
      if (clock.state.revision > 0) return;
      seeded = false;
      accepted = [];
      of = new Map();
      publish();
    },
    slot(directory: string) {
      void clock.state.revision;
      void clock.state.edits;
      return of.get(directory);
    },
    unsettled(id: string) {
      void clock.state.edits;
      return choices.has(id);
    },
    move(value: ProjectMove): Promise<void> {
      if (!io) return Promise.reject(new Error("Project order is unavailable"));
      restore();
      const intent = io.connection().rpc.intent();
      const done = Promise.withResolvers<void>();
      const previous = choices.get(value.id);
      const queued = previous?.queued;
      try {
        publishIntent(choices, [[value.id, { value, intent, done }]], {
          admit: (_key, next) => next,
          remember,
          publish,
          pump,
        });
        queued?.done?.resolve();
      } catch (cause) {
        if (previous) {
          choices.set(value.id, { flight: previous.flight, queued });
        } else choices.delete(value.id);
        done.reject(cause);
      }
      return done.promise;
    },
    receive(frame: ServerFrame) {
      if (frame.t === "welcome") resetAuthority();
      if (
        frame.t !== "projects.order" || frame.revision <= clock.state.revision
      ) return;
      seeded = false;
      accepted = frame.projects;
      restore();
      publish();
      clock.update((s) => s.revision = frame.revision);
      for (const waiter of waiters) {
        if (waiter.revision <= frame.revision) {
          waiters.delete(waiter);
          waiter.resolve();
        }
      }
      pump();
    },
    settled(revision: number): Promise<void> {
      if (clock.state.revision >= revision) return Promise.resolve();
      return new Promise((resolve, reject) =>
        waiters.add({ revision, resolve, reject })
      );
    },
    stop: reset,
  };
  return order;
}

export function orderProjectRows<T extends { directory: string }>(
  rows: { row: T; serverOrder: number; slot?: Slot }[],
): T[] {
  const unknown = Number.MAX_SAFE_INTEGER;
  return rows.sort((a, b) =>
    a.serverOrder - b.serverOrder ||
    (a.slot?.rank ?? unknown) - (b.slot?.rank ?? unknown) ||
    (a.slot?.ordinal ?? unknown) - (b.slot?.ordinal ?? unknown) ||
    a.row.directory.localeCompare(b.row.directory)
  ).map(({ row }) => row);
}
