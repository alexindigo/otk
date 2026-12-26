// SPDX-License-Identifier: LGPL-3.0-only
/** One project served by core's own attention owners, for stories about what
 * the user is told: the story states native facts, core derives every lamp,
 * count and acknowledgement from them, and the scripted host carries core's
 * frames and receipts to the page. Nothing here decides a lamp. */
import type {
  ClientFrame,
  IndexMetadata,
  RequestEvent,
  ServerFrame,
  ViewLease,
} from "@otk/protocol";
import type { Harness } from "@otk/harness";
import {
  Finishes,
  finishesMigrations,
  OtkDb,
  Projects,
  projectsMigrations,
  ProjectTemplates,
  projectTemplatesMigrations,
  Requests,
  requestsMigrations,
  Seen,
  seenMigrations,
  SessionOwners,
  sessionOwnersMigrations,
  Tasks,
  tasksMigrations,
} from "@otk/store";
import { InboxFeature } from "../../../core/features/inbox.ts";
import { OwnershipMap } from "../../../core/index/ownership.ts";
import { IndexStore } from "../../../core/index/store.ts";
import { IndexView } from "../../../core/index/view.ts";
import { RequestCoordinator } from "../../../core/requests/coordinator.ts";
import { shouldRunInboxSnapshot } from "../../../core/ws/connections.ts";
import { RpcRegistry } from "../../../core/ws/registry.ts";
import { cfg } from "../../support/config.ts";
import { ManualClock } from "../../support/manual-clock.ts";
import { fixturePage } from "../../support/message-pages.ts";
import type { FakeHost, HostCall, HostReply } from "./fake-host.ts";
import { drain, eventually } from "./waits.ts";

/** The calls core answers itself; the rest of the page's reads are scripted. */
const served = [
  "tasks.destination",
  "tasks.list",
  "tasks.select",
  "tasks.sessionsList",
  "sessions.opened",
  "sessions.seen",
  "sessions.acknowledge",
  "projects.visit",
] as const;

const noAttention: IndexMetadata["attention"] = {
  permissions: 0,
  questions: 0,
  childPermissions: 0,
  childQuestions: 0,
};

export interface CoreSession {
  id: string;
  parentID?: string;
}

export interface CoreWorkspaceOptions {
  /** Core's state directory; it outlives a restart. */
  root: string;
  directory: string;
  sessions: readonly CoreSession[];
  /** Task name to its root sessions, in tab order. */
  tasks: Readonly<Record<string, readonly string[]>>;
}

export interface CoreWorkspace {
  /** The task's ID, as core created it. */
  taskID(name: string): string;
  /** Core's clock: permission grace ends on it, not on the page's. */
  readonly clock: ManualClock;
  /** State a session's native facts; they replace its previous ones. */
  native(sessionID: string, activity: IndexMetadata["activity"]): void;
  /** Core's own answer to a call, for scripts that deliver it later. */
  answer(call: HostCall): Promise<HostReply>;
  /** Stop core and build it again on the same storage and native facts. */
  restart(): Promise<void>;
  /** Resolve once `read` is truthy, re-reading after everything core does. */
  settled<T>(
    read: () => T | false | null | undefined,
    awaited: string,
    observe?: () => unknown,
  ): Promise<NonNullable<T>>;
  /** Everything asked of core is answered and has reached the page. */
  idle(): Promise<void>;
  stop(): Promise<void>;
}

export async function coreWorkspace(
  host: FakeHost,
  o: CoreWorkspaceOptions,
): Promise<CoreWorkspace> {
  const { directory } = o;
  const rows = new Map<string, IndexMetadata>(
    o.sessions.map(({ id, parentID }, order) => [id, {
      id,
      ...(parentID ? { parentID } : {}),
      directory,
      projectID: "project",
      title: id,
      timeCreated: order + 1,
      timeUpdated: order + 1,
      archived: false,
      status: "idle",
      activityAuthority: "current",
      attention: noAttention,
    }]),
  );
  host.allowSubscriptions(...rows.keys());
  const clock = new ManualClock();
  const taskIDs = new Map<string, string>();
  const waiting = new Set<() => void>();
  const working = new Set<Promise<unknown>>();
  /** Let the page take in what core sent before anyone reads it. */
  const changed = () =>
    void drain().then(() => {
      for (const listener of [...waiting]) listener();
    });
  /** Work of core that `idle` waits for. */
  const track = <T>(work: Promise<T>): Promise<T> => {
    const done = work.finally(() => {
      working.delete(done);
      changed();
    });
    working.add(done);
    return done;
  };

  const build = async () => {
    const db = new OtkDb(o.root, [
      projectsMigrations,
      tasksMigrations,
      seenMigrations,
      finishesMigrations,
      projectTemplatesMigrations,
      requestsMigrations,
      sessionOwnersMigrations,
    ], { busyms: 5000 });
    const index = new IndexStore();
    const tasks = new Tasks(db);
    const inbox = new InboxFeature(
      {
        projects: new Projects(db),
        tasks,
        seen: new Seen(db),
        finishes: new Finishes(db),
        templates: new ProjectTemplates(db),
      },
      index,
      "story",
      () => Promise.resolve([]),
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      clock,
    );
    const rpc = new RpcRegistry({
      core: {
        identities: (ids: readonly string[]) =>
          Promise.resolve(
            [...rows.values()].filter(({ id }) => ids.includes(id)),
          ),
      },
    } as unknown as Harness, db);
    inbox.register(rpc);
    rpc.sessionAdmission = new OwnershipMap(new SessionOwners(db), () => {})
      .scope({ instanceID: "host", generation: 1, active: () => true });
    // No auto-approval: every pending permission needs the user.
    inbox.approvalAttention((_id, keys) => keys, () => () => {}, () => []);
    if (!taskIDs.size) {
      for (const [name, sessions] of Object.entries(o.tasks)) {
        taskIDs.set(name, tasks.create(directory, name, [...sessions]).id);
      }
    }
    index.projectAuthority("current");
    index.reset([...rows.values()]);
    const coordinator = new RequestCoordinator({
      registry: rpc,
      receipts: new Requests(db),
      policy: cfg().requests,
    });
    await coordinator.start();
    let connection: ReturnType<typeof connect> | undefined;
    /** What core keeps for one socket, as `Connections` does. */
    const connect = (socket: number, view?: ViewLease) => {
      let lease: ViewLease = view ?? { epoch: 0, crumbs: [], rows: [] };
      let baseline: { directory?: string } | undefined;
      const send = (frame: ServerFrame) => {
        if (host.connected === socket) host.push(frame);
        changed();
      };
      const sessions = new IndexView(
        index,
        () => lease,
        (view) => inbox.keys(view),
        (frame, rows) => {
          send(frame);
          source.entriesChanged?.(rows);
        },
        (entry, view) => inbox.project(entry, view),
      );
      const source = inbox.open(() => lease, `${socket}`, () => sessions.ids());
      const snapshot = async () => {
        const { epoch, directory } = lease;
        const frame = await source.snapshot!();
        if (lease.epoch !== epoch) return;
        baseline = { directory };
        send({ ...frame, epoch });
      };
      const releases = [
        index.listen((frame) => sessions.refresh(frame)),
        source.listen!((frame) => {
          sessions.refresh();
          send(frame);
        }),
        () => sessions.close(),
      ];
      return {
        socket,
        start() {
          sessions.snapshot();
          track(snapshot());
        },
        receive(frame: ClientFrame) {
          if (frame.t === "index.applied") {
            sessions.applied(frame.epoch, frame.rev);
          } else if (frame.t === "resnapshot") sessions.snapshot();
          else if (frame.t === "view" && frame.epoch > lease.epoch) {
            const { t: _t, ...next } = frame;
            index.flush();
            lease = next;
            source.viewChanged?.();
            sessions.refresh();
            if (
              shouldRunInboxSnapshot(
                !!baseline,
                baseline?.directory,
                next.directory,
              )
            ) track(snapshot());
          }
        },
        close() {
          for (const release of releases) release();
        },
      };
    };
    const release = host.observeFrames((socket, frame) => {
      if (frame.t === "hello") {
        connection?.close();
        connection = connect(socket, frame.view);
        connection.start();
      } else if (connection?.socket === socket) connection.receive(frame);
    });
    return {
      index,
      coordinator,
      async stop() {
        release();
        connection?.close();
        await coordinator.stop();
        inbox.close();
        await db.close();
      },
    };
  };

  let core = await build();
  const server: CoreWorkspace = {
    clock,
    taskID(name) {
      const id = taskIDs.get(name);
      if (!id) throw new Error(`the workspace has no task ${name}`);
      return id;
    },
    native(sessionID, activity) {
      const row = rows.get(sessionID);
      if (!row) throw new Error(`the workspace has no session ${sessionID}`);
      const next: IndexMetadata = {
        ...row,
        status: activity?.work?.fresh ? "busy" : "idle",
        activity,
      };
      rows.set(sessionID, next);
      core.index.upsertMetadata(next);
      changed();
    },
    answer(call) {
      const { promise, resolve, reject } = Promise.withResolvers<HostReply>();
      const { coordinator } = core;
      const closed = new AbortController();
      coordinator.accept(
        "story",
        {
          t: "request",
          // The page's request, admitted in this core's own window.
          ref: { ...call.ref!, window: coordinator.window().id },
          method: call.method,
          params: call.params,
        } as Parameters<typeof coordinator.accept>[1],
        {
          send(event: RequestEvent) {
            if (event.t === "request.rejected") {
              resolve({ rejected: event.error });
            } else if (event.t === "request.result") {
              const { ok: _ok, ...reply } = event.outcome;
              resolve(reply as HostReply);
            }
          },
          lease: { id: "story", signal: closed.signal, defer() {} },
        },
      ).catch(reject);
      return track(promise);
    },
    async restart() {
      await core.stop();
      core = await build();
    },
    settled: (read, awaited, observe) =>
      eventually(
        (listener) => {
          waiting.add(listener);
          return () => waiting.delete(listener);
        },
        read,
        awaited,
        { observe },
      ),
    async idle() {
      await drain();
      while (working.size) {
        await Promise.allSettled(working);
        await drain();
      }
    },
    stop: () => core.stop(),
  };

  for (const method of served) {
    host.otherwise(method, { reply: server.answer });
  }
  host
    .otherwise("sessions.list", {
      reply: (call) => {
        const { parentID } = call.params as { parentID?: string | null };
        const items = [...rows.values()].filter((row) =>
          parentID === undefined || (row.parentID ?? null) === parentID
        );
        return {
          result: { items, older: null, load: { state: "complete" as const } },
        };
      },
    })
    .otherwise("session.messages", {
      reply: (call) => ({
        result: fixturePage(
          (call.params as { sessionID: string }).sessionID,
          [],
          undefined,
          undefined,
          { epoch: "story", seq: 0 },
        ),
      }),
    })
    .otherwise("storage.reconcile", {
      reply: (call) => ({
        result: (call.params as { probes: unknown[] }).probes.map(() => ({
          state: "current",
        })),
      }),
    })
    // Bookkeeping no story asserts.
    .otherwise("layout.location", { reply: { result: {} } });
  return server;
}
