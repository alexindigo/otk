// SPDX-License-Identifier: LGPL-3.0-only
import {
  nativeProjectMetadata,
  projectPresentation,
} from "./project-presentation.ts";
import type { DatabaseSync } from "node:sqlite";
import {
  type Derived,
  derivedValue,
  type DigestDelta,
  type HelperProgress,
  type HelperSummary,
  type HistoryEntry,
  knownDerived,
  OperationFailure,
  type SessionMetadata,
  type TurnUsageSnapshot,
  UsageLedger,
  type UsageSummary,
} from "@otk/protocol";
import {
  arrayReadCodec,
  type DigestBudget,
  type DigestExecution,
  DigestImages,
  type DigestJob,
  type DigestPolicy,
  type DigestPublication,
  type DigestSink,
  HarnessError,
  historyAttachmentCodec,
  identityReadCodec,
  imageAttachmentCodec,
  imageListCodec,
  NativeReadiness,
  type ProjectSeed,
  type ProviderReaders,
  type SessionIdentity,
  sessionListReadCodec,
  type SessionMetadataPage,
  SessionMetadataPager,
  type SessionMetadataPageRequest,
  sessionMetadataReadCodec,
  type TranscriptMetadata,
  TurnTimingAccumulator,
  unprovenSessionMetadata,
} from "@otk/harness";
import {
  type V2Client,
  V2Client as Client,
  V2MissingSession,
} from "./client.ts";
import { discoverV2 } from "./discovery.ts";
import { V2NativeDb } from "./native-db.ts";
import { V2SessionLists } from "./session-lists.ts";
import { metadata } from "./metadata.ts";
import { readSessionActivity, withSessionActivity } from "./recency.ts";
import { opencodeV2SessionID as ids } from "./ids.ts";
import { upgradeReadCodec } from "./upgrade-read.ts";
import { scalarSessionReadCodec } from "./index-reads.ts";
import { catalogReadCodecs, catalogReaders } from "./catalog-readers.ts";
import { HistoryReader } from "./history.ts";
import { apiImageAttachment, sqlImageAttachment } from "./task-images.ts";
import { Messages, type NativeSession, SCAN_ROWS } from "./messages.ts";
import { millis, record, reported, text, tokens } from "./map.ts";
import { toolProgress } from "./tool-interpretation.ts";
import {
  DeliveryIndex,
  deliveryReadCodec,
  persistedProjectIdentities,
} from "@otk/harness";
import { scanDeliveries } from "./delivery.ts";
import {
  type ScalarMessage,
  scalarMessage,
  transcriptReadCodecs,
  TranscriptReads,
} from "./transcript-reads.ts";
import {
  type NativeProjectTopology,
  V2ProjectTopology,
} from "./project-topology.ts";

export interface V2NativeConfig {
  serviceFile: string;
  db: string;
  requestms: number;
  attachments: import("@otk/protocol").AttachmentPolicy;
}
export interface V2DigestStorage {
  sql: Pick<DatabaseSync, "prepare">;
  transaction<T>(run: () => T): T;
  read(
    id: string,
  ): {
    metadata: SessionMetadata;
    summary: DigestDelta["summary"];
    deleted: DigestDelta["deleted"];
    helper?: HelperSummary;
  } | undefined;
  turn(id: string, turn: string): Derived<UsageSummary> | undefined;
  known(): Iterable<
    {
      metadata: SessionMetadata;
      summary: DigestDelta["summary"];
      deleted: DigestDelta["deleted"];
    }
  >;
  write(metadata: SessionMetadata, delta: DigestDelta): void;
  publish(value: DigestPublication): void | Promise<void>;
  /** One credited publication for a bounded set committed together. */
  publishAll?(values: readonly DigestPublication[]): Promise<void>;
  diagnostic(id: string | undefined, error: unknown): void;
}
export interface V2DigestReadiness {
  requestTranscript?(id: string, priority?: "attention" | "background"): void;
  work?(ms: number): void;
  wait?<T>(value: Promise<T>, join?: boolean): Promise<T>;
  ioWait?: import("@otk/harness").WaitForNativeRead;
  admission?: import("@otk/harness").DigestPort["admission"];
  listed?(rows: readonly SessionMetadata[], signal: AbortSignal): Promise<void>;
  prefetchList?(
    input: import("@otk/protocol").SessionListInput,
    read: (signal: AbortSignal) => Promise<void>,
  ): void;
}
export const opencodeV2ReadCodecs: import("@otk/harness").ProviderReadCodecs = {
  "supervision.deliveries": deliveryReadCodec,
  "supervision.delivered": arrayReadCodec(),
  "supervision.terminals": arrayReadCodec(),
  "supervision.terminalsByID": arrayReadCodec(),
  ...transcriptReadCodecs,
  ...catalogReadCodecs,
  "history.list": arrayReadCodec<HistoryEntry>(),
  "history.entries": arrayReadCodec<HistoryEntry>(),
  "history.attachments": historyAttachmentCodec,
  "images.list": imageListCodec,
  "images.attachment": imageAttachmentCodec,
  "opcv2.sessions": scalarSessionReadCodec,
  "opcv2.upgrade": upgradeReadCodec,
  "identity.batch": identityReadCodec,
  "sessions.list": sessionListReadCodec,
  "sessions.metadata": sessionMetadataReadCodec,
};

type PreparedV2 = {
  client: V2Client;
  db: V2NativeDb | undefined;
  source: string;
  projects: Awaited<
    ReturnType<import("./client.ts").OpenCodeClient["project"]["list"]>
  >;
};
/** The same worker/scheduler/native permission as V1; no second SQL owner. */
export class OpencodeV2DigestSink implements DigestSink {
  readonly identity = "opencode-v2-server";
  readonly readers: ProviderReaders;
  readonly #transcripts: OpencodeV2TranscriptDigestSink;
  readonly #lists = new V2SessionLists();
  readonly #metadataPager = new SessionMetadataPager();
  #candidate?: V2NativeDb;
  get #native(): V2NativeDb | undefined {
    return this.#projects ? this.#candidate : undefined;
  }
  #client?: V2Client;
  #connection = 0;
  #closed = false;
  #lifetime = new AbortController();
  #source?: string;
  #registration?: string;
  #proofRevision = 0;
  #projects?: PreparedV2["projects"];
  #stableProjects?: PreparedV2["projects"];
  #projectDirectories = new Set<string>();
  #activeDirectories = new Set<string>();
  #discoveryRevision = 0;
  #discoveryPosition?: { updated: number; id: string };
  #discoveryCursor?: string;
  #discoveryComplete = false;
  #wait: <T>(value: Promise<T>) => Promise<T>;
  readonly #readiness: NativeReadiness;
  constructor(
    readonly config: V2NativeConfig,
    readonly policy: DigestPolicy,
    readonly storage: V2DigestStorage,
    readonly readiness: V2DigestReadiness = {},
    readonly observe?: (
      operation: string,
      sample?: { limit: number; rows: number },
    ) => void,
  ) {
    this.#wait = readiness.wait ?? ((p) => p);
    this.#readiness = new NativeReadiness(
      readiness.ioWait ?? this.#wait,
      readiness.admission,
    );
    this.#transcripts = new OpencodeV2TranscriptDigestSink(
      policy,
      storage,
      readiness,
      {
        prepare: (signal) =>
          this.#prepare(signal).then(({ client }) => ({
            client,
            native: this.#native,
          })),
        native: () => this.#native,
        check: (signal) => this.#check(signal),
      },
    );
    const history = new HistoryReader(
      () => {
        if (!this.#native) {
          throw new OperationFailure(
            "unavailable",
            "native.unavailable",
            new Error("V2 history source identity is unavailable"),
          );
        }
        return this.#native.db;
      },
      config.attachments,
      () => this.#wait(new Promise<void>((resolve) => setTimeout(resolve, 0))),
    );
    this.readers = {
      "supervision.delivered": ({ ids, targets }, signal) => {
        signal.throwIfAborted();
        return Promise.resolve(this.delivered(ids, targets));
      },
      ...this.#preparedReaders({
        ...catalogReaders(() => {
          if (!this.#client) throw new Error("V2 worker is not connected");
          return this.#client;
        }, this.#wait),
        ...history.readers(),
        "images.attachment": (input, signal) => {
          signal.throwIfAborted();
          if (this.#native) {
            return Promise.resolve(sqlImageAttachment(this.#native.db, input));
          }
          const client = this.#client;
          if (!client) throw new Error("V2 worker is not connected");
          return apiImageAttachment(
            new Messages(() => client),
            client.service.version,
            input,
            config.attachments.maxbytes,
            signal,
          );
        },
      }),
      ...this.#transcripts.readers,
      "supervision.deliveries": async (input, signal) => {
        await this.#prepare(signal);
        this.#check(signal);
        const native = this.#native;
        if (!native) return { updates: [], reset: true };
        const parent = native.db.prepare(
          "SELECT time_updated FROM session_v2 WHERE id=?",
        ).get(ids.decode(input.parentID));
        if (!parent) return { updates: [], reset: true };
        const index = new DeliveryIndex(
          storage.sql,
          "opcv2_delivery",
          (run) => storage.transaction(run),
          policy.publishrows,
        );
        if (input.witness) {
          return index.record(
            input.parentID,
            native.identity,
            Number(parent.time_updated),
            scanDeliveries(native.db, input.parentID, "", 1, input.witness),
          );
        }
        return index.step(
          input,
          native.identity,
          Number(parent.time_updated),
          (cursor) =>
            scanDeliveries(
              native.db,
              input.parentID,
              cursor,
              policy.publishrows,
            ),
        );
      },
      "supervision.terminals": ({ after }, signal) =>
        this.#readTerminals(after, signal),
      "supervision.terminalsByID": ({ ids }, signal) =>
        this.#readTerminals(ids, signal),
      "opcv2.sessions": async (input, signal) => {
        const connection = this.#connection,
          { client } = await this.#prepare(signal);
        const result: import("./metadata.ts").SessionFacts[] = [],
          keys = [...new Set(input.ids)];
        keys.forEach(ids.decode);
        for (let at = 0; at < keys.length; at += policy.batch) {
          this.#check(signal, connection);
          const batch = keys.slice(at, at + policy.batch);
          if (this.#native) result.push(...this.#native.facts(batch));
          else {for (const key of batch) {
              try {
                const {
                  id,
                  location,
                  projectID,
                  title,
                  parentID,
                  time,
                  outcome,
                  activity,
                } = await readSessionActivity(
                  client,
                  ids.decode(key),
                  signal,
                  "background",
                );
                result.push({
                  id,
                  location,
                  projectID,
                  title,
                  parentID,
                  time,
                  outcome,
                  activity,
                });
              } catch (error) {
                if (!(error instanceof V2MissingSession)) throw error;
              }
            }}
          await this.#yield(signal);
        }
        return result;
      },
      "opcv2.upgrade": async (input, signal) => {
        await this.#prepare(signal);
        if (!this.#native) {
          throw new OperationFailure(
            "unavailable",
            "native.unavailable",
            new Error("V2 upgrade source identity is unavailable"),
          );
        }
        const result: string[] = [];
        const keys = [...new Set(input.ids)];
        for (let at = 0; at < keys.length; at += policy.batch) {
          this.#check(signal);
          result.push(
            ...this.#native.upgrade(keys.slice(at, at + policy.batch)),
          );
          await this.#yield(signal);
        }
        return result;
      },
      "identity.batch": ({ ids, persistedFirst }, signal) =>
        persistedFirst
          ? persistedProjectIdentities(
            this.storage.sql,
            ids,
            this.policy.batch,
            (missing) => this.identities(missing, signal),
          )
          : this.identities(ids, signal),
      "sessions.metadata": (input, signal) =>
        this.#readSessionMetadata(input, signal),
      "sessions.list": async (input, signal) => {
        const result = await this.#list(input, signal);
        await this.#remember(result.items, signal);
        await readiness.listed?.(result.items, signal);
        if (result.older) {
          const next = { ...input, before: result.older };
          readiness.prefetchList?.(next, async (signal) => {
            await this.#list(next, signal);
          });
        }
        return result;
      },
    };
  }
  delivered(
    keys: readonly string[],
    targets?: Record<string, { parentID: string; runID: string }>,
  ): import("@otk/harness").DeliveryScalar[] {
    return new DeliveryIndex(
      this.storage.sql,
      "opcv2_delivery",
      (run) => this.storage.transaction(run),
      this.policy.publishrows,
    ).facts(keys, targets);
  }
  async #readTerminals(after: string | string[], signal: AbortSignal) {
    const connection = this.#connection;
    try {
      // Refresh once at the start of the inventory. Continuations reuse the
      // proof while the registration, inode and project tuples still match.
      const { db, source } = await this.#prepare(signal, {
        refresh: after === "",
        terminals: true,
      });
      this.#check(signal, connection);
      if (!db || db !== this.#native || source !== this.#source) {
        throw new Error("V2 terminal inventory source identity is unavailable");
      }
      return typeof after === "string"
        ? db.terminals(after, this.policy.publishrows)
        : db.terminalsByID(after);
    } catch (error) {
      signal.throwIfAborted();
      throw new OperationFailure("unavailable", "native.unavailable", error);
    }
  }
  connection(value: number): void {
    if (value < this.#connection) return;
    if (value === this.#connection) return;
    this.#connection = value;
    this.#transcripts.connection(value);
    this.#resetDiscovery();
    this.#lists.reset();
    this.#source = undefined;
    this.#closeCandidate();
  }
  #preparedReaders(readers: ProviderReaders): ProviderReaders {
    return Object.fromEntries(
      Object.entries(readers).map((
        [kind, read],
      ) => [kind, async (input: never, signal: AbortSignal) => {
        const connection = this.#connection;
        try {
          await this.#prepare(signal);
          const source = this.#source, native = this.#native;
          const result = await read!(input, signal);
          this.#check(signal, connection);
          if (source !== this.#source || native !== this.#native) {
            throw new Error("V2 transient read source changed");
          }
          return result;
        } catch (error) {
          signal.throwIfAborted();
          if (
            error instanceof OperationFailure || error instanceof HarnessError
          ) throw error;
          throw new OperationFailure(
            "unavailable",
            "native.unavailable",
            error,
          );
        }
      }]),
    ) as ProviderReaders;
  }
  #check(signal: AbortSignal, connection = this.#connection): void {
    signal.throwIfAborted();
    this.#lifetime.signal.throwIfAborted();
    if (this.#closed || connection !== this.#connection) {
      throw new Error("V2 native generation changed");
    }
    let fileIdentity: string | undefined;
    try {
      fileIdentity = this.#candidate?.fileIdentity();
    } catch { /* Removal also retires the old inode owner. */ }
    if (this.#candidate && fileIdentity !== this.#candidate.identity) {
      this.#closeCandidate();
      this.#lists.reset();
      this.#resetDiscovery();
      this.#source = undefined;
      throw new Error("V2 native database was replaced");
    }
  }
  async #io<T>(signal: AbortSignal, run: () => Promise<T>): Promise<T> {
    return await this.#readiness.run(signal, run, "background");
  }
  #closeCandidate(): void {
    this.#candidate?.close();
    this.#candidate = undefined;
    this.#projects = undefined;
    this.#stableProjects = undefined;
  }
  #proven(registration: string, terminals: boolean): PreparedV2 | undefined {
    const projects = terminals ? this.#stableProjects : this.#projects;
    if (
      this.#source && this.#client && this.#native && projects &&
      registration === this.#registration && this.#native.prove(projects)
    ) {
      return {
        client: this.#client,
        db: this.#native,
        source: this.#source,
        projects,
      };
    }
  }
  async #prepare(
    signal: AbortSignal,
    { refresh = false, terminals = false } = {},
  ): Promise<PreparedV2> {
    const connection = this.#connection;
    this.#check(signal);
    // Proof belongs to a service/DB generation, not each bounded SQL chunk.
    // Registration replacement and the existing inode/connection fences retire it.
    const registration = await this.#io(
      signal,
      () => Deno.readTextFile(this.config.serviceFile),
    );
    this.#check(signal, connection);
    if (!refresh) {
      const proven = this.#proven(registration, terminals);
      if (proven) return proven;
    }
    const client = await this.#prepareService(registration, connection, signal);
    const source = this.#source!;
    this.#check(signal, connection);
    if (client !== this.#client) {
      throw new Error("V2 source proof was superseded");
    }
    if (!this.#candidate) {
      try {
        this.#candidate = new V2NativeDb(this.config.db, this.observe);
      } catch (error) {
        this.storage.diagnostic(undefined, error);
      }
    }
    const db = this.#candidate;
    for (;;) {
      // The pinned API reads Project directly and returns no snapshot stamp.
      // Observe external commits on this same handle without holding a SQL
      // transaction across the HTTP wait.
      const revision = this.#proofRevision;
      const before = db?.dataVersion();
      const projects = await client.read(
        (api) => api.project.list({ archived: true }, { signal }),
        signal,
        "background",
      );
      await this.#checkRegistration(registration, signal);
      if (client !== this.#client || db !== this.#candidate) {
        throw new Error("V2 source proof was superseded");
      }
      this.#check(signal, connection);
      const matches = db?.prove(projects);
      const changed = before !== db?.dataVersion();
      // A late response cannot change a newer settled decision for this source.
      if (revision !== this.#proofRevision) {
        const proven = this.#proven(registration, terminals);
        if (proven) return proven;
        if (terminals) throw new Error("V2 source proof was superseded");
        return { client, db: undefined, source, projects };
      }
      if (changed) {
        if (terminals) {
          await this.#yield(signal, connection);
          if (client !== this.#client || db !== this.#candidate) {
            throw new Error("V2 source proof was superseded");
          }
          continue;
        }
        // Readiness keeps its existing exact comparison/API fallback. A
        // changed version cannot grant or supersede stable terminal authority.
        this.#projects = matches ? projects : undefined;
        return { client, db: this.#native, source, projects };
      }
      this.#proofRevision++;
      this.#projects = matches ? projects : undefined;
      this.#stableProjects = this.#projects;
      if (db && !matches) {
        this.storage.diagnostic(
          undefined,
          new Error("V2 native project identity proof failed; using API"),
        );
      }
      return { client, db: this.#native, source, projects };
    }
  }
  async #prepareService(
    registration: string,
    connection: number,
    signal: AbortSignal,
  ): Promise<V2Client> {
    const previous = this.#client;
    const service = await this.#io(
      signal,
      () => discoverV2(this.config.serviceFile, signal),
    );
    this.#check(signal, connection);
    const source = `${service.endpoint.url}:${service.pid}:${service.version}`;
    if (
      this.#client && source === this.#source &&
      registration === this.#registration
    ) {
      return this.#client;
    }
    await this.#checkRegistration(registration, signal);
    this.#check(signal, connection);
    if (
      this.#client && source === this.#source &&
      registration === this.#registration
    ) {
      return this.#client;
    }
    if (previous !== this.#client) {
      throw new Error("V2 source proof was superseded");
    }
    this.#closeCandidate();
    this.#lists.reset();
    this.#source = source;
    this.#registration = registration;
    return this.#client = new Client(
      service,
      this.config.requestms,
      this.#lifetime.signal,
      fetch,
      this.readiness.admission,
      this.readiness.ioWait ?? this.#wait,
    );
  }
  async #checkRegistration(
    registration: string,
    signal: AbortSignal,
  ): Promise<void> {
    if (
      registration !==
        await this.#io(signal, () => Deno.readTextFile(this.config.serviceFile))
    ) {
      throw new Error("V2 service registration changed during source proof");
    }
  }
  async #yield(
    signal: AbortSignal,
    connection = this.#connection,
  ): Promise<void> {
    await this.#wait(new Promise<void>((resolve) => setTimeout(resolve, 0)));
    this.#check(signal, connection);
  }
  async #readSessionMetadata(
    input: SessionMetadataPageRequest,
    signal: AbortSignal,
  ): Promise<SessionMetadataPage> {
    const connection = this.#connection;
    const refresh = input.cursor === undefined;
    const retire = refresh
      ? this.#metadataPager.retireOnProofFailure()
      : undefined;
    let proven = false;
    try {
      const { db, source } = await this.#prepare(signal, { refresh });
      this.#check(signal, connection);
      if (!db || db !== this.#native || source !== this.#source) {
        return unprovenSessionMetadata();
      }
      proven = true;
      const result = this.#metadataPager.read(
        input,
        db,
        JSON.stringify([connection, source, this.#registration]),
        ids.decode,
        (scope, beforeID, limit) => db.sessionMetadata(scope, beforeID, limit),
      );
      this.#check(signal, connection);
      return result;
    } finally {
      if (!proven && !signal.aborted && connection === this.#connection) {
        retire?.();
      }
    }
  }
  #list(
    input: import("@otk/protocol").SessionListInput,
    signal: AbortSignal,
  ) {
    return this.#lists.readFrom(input, signal, async () => {
      const connection = this.#connection;
      const { client, db, source } = await this.#prepare(signal);
      return {
        client,
        db,
        check: () => {
          this.#check(signal, connection);
          if (source !== this.#source || db !== this.#native) {
            throw new Error("Session list authority changed");
          }
        },
      };
    });
  }
  async identities(
    wanted: readonly string[],
    signal: AbortSignal,
  ): Promise<SessionIdentity[]> {
    const connection = this.#connection,
      { client } = await this.#prepare(signal);
    const result: SessionIdentity[] = [], keys = [...new Set(wanted)];
    keys.forEach(ids.decode);
    for (let at = 0; at < keys.length; at += this.policy.batch) {
      this.#check(signal, connection);
      const batch = keys.slice(at, at + this.policy.batch);
      if (this.#native) result.push(...this.#native.identities(batch));
      else {for (const key of batch) {
          try {
            const row = await client.read(
              (api) =>
                api.session.get({ sessionID: ids.decode(key) }, { signal }),
              signal,
              "background",
            );
            if (ids.encode(row.id) !== key) {
              throw new Error("Native identity mismatch");
            }
            result.push({
              id: key,
              directory: row.location.directory,
              ...(row.parentID ? { parentID: ids.encode(row.parentID) } : {}),
            });
          } catch (error) {
            if (!(error instanceof V2MissingSession)) throw error;
          }
        }}
      await this.#yield(signal);
    }
    this.#check(signal, connection);
    return result;
  }
  /** Commit one bounded metadata page, then publish its new identities once. */
  async #remember(
    rows: readonly SessionMetadata[],
    signal: AbortSignal,
  ): Promise<void> {
    this.#check(signal);
    const added: DigestPublication[] = [];
    this.storage.transaction(() => {
      for (const row of rows) {
        const previous = this.storage.read(row.id);
        if (
          previous && !previous.deleted &&
          JSON.stringify(previous.metadata) === JSON.stringify(row)
        ) continue;
        const delta: DigestDelta = {
          summary: previous?.summary ?? { state: "digesting", revision: 0 },
          turns: { upsert: {}, remove: [] },
          deleted: null,
        };
        this.storage.write(row, delta);
        if (!previous) {
          added.push({
            sessionID: row.id,
            revision: delta.summary.revision,
            metadata: row,
            delta,
          });
        }
      }
    });
    if (!added.length) return;
    if (this.storage.publishAll) await this.storage.publishAll(added);
    else for (const value of added) await this.storage.publish(value);
  }
  async hydrate(
    wanted: readonly string[],
    signal: AbortSignal,
  ): Promise<SessionMetadata[]> {
    const connection = this.#connection,
      { client } = await this.#prepare(signal);
    const pending = [...new Set(wanted)],
      seen = new Set<string>(),
      result: SessionMetadata[] = [];
    pending.forEach(ids.decode);
    while (pending.length) {
      this.#check(signal, connection);
      const keys = pending.splice(0, this.policy.batch).filter((id) =>
        !seen.has(id)
      );
      keys.forEach((id) => seen.add(id));
      const rows = this.#native ? this.#native.lookup(keys) : [];
      if (!this.#native) {
        for (const key of keys) {
          try {
            rows.push(metadata(
              await readSessionActivity(
                client,
                ids.decode(key),
                signal,
                "background",
              ),
            ));
          } catch (error) {
            if (!(error instanceof V2MissingSession)) {
              throw error;
            }
          }
        }
      }
      this.#check(signal, connection);
      await this.#remember(rows, signal);
      for (const row of rows) {
        result.push(row);
        if (row.parentID && !seen.has(row.parentID)) pending.push(row.parentID);
      }
      await this.#yield(signal);
    }
    return result;
  }
  async projects(
    signal: AbortSignal,
    publish?: (rows: ProjectSeed[]) => Promise<void>,
    directory?: string,
  ): Promise<{ projects: ProjectSeed[]; hints?: string[] }> {
    const connection = this.#connection,
      { client, db, projects: reported } = await this.#prepare(signal, {
        refresh: true,
      });
    const check = () => {
      this.#check(signal, connection);
      if (client !== this.#client || (db && db !== this.#candidate)) {
        throw new Error("V2 project source changed");
      }
    };
    const inventory: NativeProjectTopology[] = [];
    for (const project of reported) {
      check();
      try {
        let worktrees = db?.worktrees(
          project.id,
          "",
          this.policy.batch,
        );
        if (worktrees) {
          let page = worktrees;
          while (page.length === this.policy.batch) {
            await this.#yield(signal);
            check();
            page = db!.worktrees(
              project.id,
              page.at(-1)!.directory,
              this.policy.batch,
            )!;
            worktrees.push(...page);
          }
        } else {worktrees = await client.read(
            (api) => api.worktree.list({ projectID: project.id }, { signal }),
            signal,
            "background",
          );}
        inventory.push({ ...project, worktrees });
      } catch (error) {
        check();
        this.storage.diagnostic(undefined, error);
        inventory.push({ ...project });
      }
      await this.#yield(signal);
    }
    const topology = new V2ProjectTopology(inventory);
    const roots = new Set(topology.roots());
    const projects: ProjectSeed[] = [];
    const append = async (rows: ProjectSeed[]) => {
      check();
      rows = rows.map((row) => {
        const owners = new Set(
          row.identities?.map((identity) => identity.repoID),
        );
        const owner = owners.size === 1
          ? inventory.find((project) => owners.has(project.id))
          : undefined;
        if (!owner) return row;
        const { id, name, color } = projectPresentation(owner);
        const native = nativeProjectMetadata({ ...owner });
        return {
          ...row,
          presentation: { id, name, color },
          ...(native
            ? {
              nativeProject: {
                updated: native.updated,
                topology: native.topology,
              },
            }
            : {}),
        };
      });
      for (const row of rows) this.#projectDirectories.add(row.directory);
      projects.push(...rows);
      await publish?.(rows);
      await this.#yield(signal);
    };
    if (!db) {
      // Unknown population is not an empty catalog and must not trigger enumeration.
      const rows = (directory === undefined
        ? [...new Set([...roots, ...this.#projectDirectories])]
        : [directory]).map((directory) => ({
          directory,
          identities: inventory.flatMap((project) =>
            project.canonical === directory || project.worktrees?.some((row) =>
                row.directory === directory
              )
              ? topology.facts(
                directory,
                project.id,
                "opencode-v2:" + this.config.db,
                "",
              )
              : []
          ),
          // Without SQL, only exact inventory roots establish native ownership.
          // A retained nested scope is unknown, not a retired relationship.
          topology: roots.has(directory) && inventory.every((row) =>
              row.worktrees !== undefined
            )
            ? topology.root(directory)
            : undefined,
          sessionCount: null,
          lastActivity: null,
          authority: "unknown" as const,
        }));
      for (let at = 0; at < rows.length; at += this.policy.batch) {
        await append(rows.slice(at, at + this.policy.batch));
      }
      return { projects };
    }
    let after = "";
    for (;;) {
      check();
      const rows = db.projects(after, this.policy.batch, directory)
        .map(
          ({ projectID, owners, ...row }) => ({
            ...row,
            identities: owners.flatMap((owner) =>
              topology.facts(
                row.directory,
                owner.projectID,
                "opencode-v2:" + this.config.db,
                owner.path,
              )
            ),
            topology: topology.resolve(row.directory, projectID),
          }),
        );
      if (!rows.length) break;
      await append(rows);
      after = rows.at(-1)!.directory;
    }
    const populated = new Set(projects.map((row) => row.directory));
    const empty =
      (directory === undefined
        ? [...new Set([...roots, ...this.#projectDirectories])]
        : [directory]).filter((root) => !populated.has(root)).map((
          directory,
        ): ProjectSeed => ({
          directory,
          identities: inventory.flatMap((project) =>
            project.canonical === directory ||
              project.worktrees?.some((row) => row.directory === directory)
              ? topology.facts(
                directory,
                project.id,
                "opencode-v2:" + this.config.db,
                "",
              )
              : []
          ),
          topology: inventory.every((row) => row.worktrees !== undefined)
            ? topology.root(directory)
            : undefined,
          hasSessions: false,
          sessionCount: 0,
          lastActivity: null,
          authority: "current",
        }));
    for (let at = 0; at < empty.length; at += this.policy.batch) {
      await append(empty.slice(at, at + this.policy.batch));
    }
    return { projects };
  }
  catalog(
    signal: AbortSignal,
  ): Promise<{ entries: SessionMetadata[]; authoritative: boolean }> {
    this.#check(signal);
    return Promise.resolve({ entries: [], authoritative: false });
  }
  async discover(
    signal: AbortSignal,
  ): Promise<{ entries: SessionMetadata[]; complete: boolean }> {
    this.#check(signal);
    if (!this.#activeDirectories.size) return { entries: [], complete: true };
    const connection = this.#connection,
      { client } = await this.#prepare(signal);
    const revision = this.#discoveryRevision;
    if (this.#discoveryComplete) return { entries: [], complete: true };
    const directories = [...this.#activeDirectories],
      limit = Math.min(200, this.policy.batch);
    let rows: SessionMetadata[],
      complete: boolean,
      nextCursor: string | undefined;
    if (this.#native) {
      if (this.#native.fileIdentity() !== this.#native.identity) {
        this.#closeCandidate();
        this.#resetDiscovery();
        return { entries: [], complete: false };
      }
      rows = this.#native.recent(directories, this.#discoveryPosition, limit);
      complete = rows.length < limit;
    } else {
      const page = await client.read(
        (api) =>
          api.session.list(
            this.#discoveryCursor
              ? { cursor: this.#discoveryCursor }
              : { limit, order: "desc" },
            { signal },
          ),
        signal,
        "background",
      );
      const next = page.cursor.next ?? undefined;
      if (next && (!page.data.length || next === this.#discoveryCursor)) {
        throw new Error("V2 discovery cursor did not advance");
      }
      rows = page.data.filter((row) =>
        this.#activeDirectories.has(row.location.directory)
      ).map(metadata);
      complete = !next;
      nextCursor = next;
    }
    this.#check(signal, connection);
    if (revision !== this.#discoveryRevision) {
      return { entries: [], complete: false };
    }
    await this.#remember(rows, signal);
    await this.#yield(signal);
    if (revision !== this.#discoveryRevision) {
      return { entries: [], complete: false };
    }
    const last = rows.at(-1);
    if (last) {
      this.#discoveryPosition = {
        updated: last.timeUpdated,
        id: ids.decode(last.id),
      };
    }
    this.#discoveryCursor = nextCursor;
    this.#discoveryComplete = complete;
    return { entries: rows, complete };
  }
  #resetDiscovery(): void {
    this.#discoveryRevision++;
    this.#discoveryPosition = undefined;
    this.#discoveryCursor = undefined;
    this.#discoveryComplete = false;
  }
  discoveryProject(directory: string, active: boolean): void {
    if (this.#activeDirectories.has(directory) === active) return;
    if (active) this.#activeDirectories.add(directory);
    else this.#activeDirectories.delete(directory);
    this.#resetDiscovery();
  }
  pending(id: string): boolean {
    return this.#transcripts.pending(id);
  }
  invalidate(id: string, revision: number, messages?: readonly string[]): void {
    this.#lists.invalidate();
    this.#transcripts.invalidate(id, revision, messages);
  }
  invalidateHelper(id: string): void {
    this.#transcripts.invalidateHelper(id);
  }
  requestHelper(id: string, changed: boolean): boolean {
    return this.#transcripts.requestHelper(id, changed);
  }
  step(
    job: DigestJob,
    budget: DigestBudget,
    signal: AbortSignal,
    execution: DigestExecution,
  ): Promise<string | undefined> {
    return this.#transcripts.step(job, budget, signal, execution);
  }
  detail(
    id: string,
    turnID: string,
    signal: AbortSignal,
  ): Promise<TurnUsageSnapshot> {
    return this.#transcripts.detail(id, turnID, signal);
  }
  transcriptMetadata(
    id: string,
    turns: readonly string[],
    signal: AbortSignal,
    cutoff?: string,
    boundary?: import("@otk/harness").DigestBoundary,
    foreground?: boolean,
  ): Promise<TranscriptMetadata> {
    return this.#transcripts.transcriptMetadata(
      id,
      turns,
      signal,
      cutoff,
      boundary,
      foreground,
    );
  }
  deleted(
    connection: number,
    id: string,
    revision: number,
    metadata?: SessionMetadata,
  ): Promise<void> {
    if (connection === this.#connection) {
      new DeliveryIndex(
        this.storage.sql,
        "opcv2_delivery",
        (run) => this.storage.transaction(run),
        this.policy.publishrows,
      ).retire(id);
    }
    return this.#transcripts.deleted(connection, id, revision, metadata);
  }
  deleteIntent(
    id: string,
    intent: string,
    phase: "begin" | "confirmed" | "failed",
    connection: number,
  ): Promise<void> {
    return this.#transcripts.deleteIntent(id, intent, phase, connection);
  }
  close(): void {
    this.#closed = true;
    this.#lifetime.abort();
    this.#transcripts.close();
    this.#closeCandidate();
  }
}
interface V2DigestSource {
  prepare(
    signal: AbortSignal,
  ): Promise<{ client: V2Client; native?: V2NativeDb }>;
  native(): V2NativeDb | undefined;
  check(signal: AbortSignal): void;
}
interface Scan {
  generation: number;
  revision: number;
  complete: number;
  exhausted: number;
  source: string | null;
  after_seq: number | null;
  api_cursor: string | null;
  targeted: number;
  target_offset: number;
}
/** Selected by the application's one worker: no serving-isolate SQLite owner. */
export class OpencodeV2TranscriptDigestSink implements DigestSink {
  readonly #images: DigestImages;
  readonly identity = "opencode-v2-server";
  readonly readers: ProviderReaders;
  readonly messages: Messages;
  readonly transcript: TranscriptReads;
  #provenNative?: V2NativeDb;
  readonly #sessionProofs = new Map<
    string,
    { native: V2NativeDb; version: number; raw: NativeSession }
  >();
  get #native(): DatabaseSync | undefined {
    const native = this.source.native();
    return native === this.#provenNative ? native?.db : undefined;
  }
  #client?: V2Client;
  #closed = false;
  #connection = 0;
  #source = "api";
  #helperDirty = new Set<string>();
  #deletions = new Map<string, number>();
  #helperValidated = new Set<string>();
  #sourceError?: string;
  #helpers = new Map<
    string,
    {
      generation: number;
      before?: number;
      source: string;
      exhausted?: boolean;
      keys?: string[];
      offset?: number;
    }
  >();
  constructor(
    readonly policy: DigestPolicy,
    readonly storage: V2DigestStorage,
    readonly readiness: V2DigestReadiness,
    readonly source: V2DigestSource,
  ) {
    this.#images = new DigestImages(storage.sql, "opcv2_transcript_image");
    this.messages = new Messages(() => {
      if (!this.#client) throw new Error("V2 worker is not connected");
      return this.#client;
    });
    this.transcript = new TranscriptReads(
      this.messages,
      () => this.#native,
      (signal) => this.#yield(signal),
      () => this.#source,
      (operation) => this.source.native()?.observe?.(operation),
    );
    this.readers = {
      "images.list": (input, signal) => {
        signal.throwIfAborted();
        ids.decode(input.id);
        const complete = !!this.storage.read(input.id)?.deleted ||
          !this.pending(input.id);
        if (!complete) this.readiness.requestTranscript?.(input.id);
        return Promise.resolve(this.#images.page(input, complete));
      },
      "opcv2.helper.progress": async (input, signal) => {
        const raw = await this.#ensure(input.sessionID, signal);
        const source = this.#source, connection = this.#connection;
        const result = await this.transcript.helperProgress(
          input.sessionID,
          signal,
        );
        this.source.check(signal);
        if (source !== this.#source || connection !== this.#connection) {
          throw new Error("V2 helper source changed");
        }
        return {
          ...result,
          progress: result.progress.state !== "known"
            ? result.progress
            : knownDerived(
              {
                ...result.progress.value,
                time: {
                  start: millis(raw.time.created),
                  ...(raw.time.idle &&
                      millis(raw.time.idle) >= millis(raw.time.busy)
                    ? { end: millis(raw.time.idle) }
                    : {}),
                },
              },
              `${input.sessionID}@${source}`,
              0,
              !!raw.time.idle && millis(raw.time.idle) >= millis(raw.time.busy),
            ),
        };
      },
      "opcv2.transcript": async (input, signal) => {
        await this.#ensure(input.sessionID, signal, false, input.foreground);
        const facts = await this.transcript.facts(input, signal);
        signal.throwIfAborted();
        return facts;
      },
      "opcv2.request.anchor": async (input, signal) => {
        await this.#ensure(input.sessionID, signal, false);
        return this.transcript.sequence(input.sessionID, input.messageID);
      },
      "opcv2.transcript.head": async (input, signal) => {
        const connection = this.#connection;
        const { client, native } = await this.source.prepare(signal);
        this.source.check(signal);
        if (connection !== this.#connection) {
          throw new Error("V2 transcript source changed");
        }
        const cached = this.#sessionProofs.get(input.sessionID);
        const row = native && cached?.native === native
          ? native.db.prepare(
            "SELECT directory,project_id FROM session_v2 WHERE id=?",
          ).get(ids.decode(input.sessionID))
          : undefined;
        if (
          row && cached && native &&
          row.directory === cached.raw.location.directory &&
          row.project_id === cached.raw.projectID
        ) {
          // Message writes change data_version, not session/source identity.
          // The frequent completeness witness needs only these keyed scalars.
          this.#client = client;
          this.#provenNative = native;
          this.#source =
            `sql:${native.identity}:${client.service.pid}:connection:${this.#connection}`;
        } else await this.#ensure(input.sessionID, signal, false);
        return this.transcript.head(
          input.sessionID,
          input.cutoff,
          input.messageID,
        );
      },
      "opcv2.message.prefetch": async (input, signal) => {
        await this.#ensure(input.sessionID, signal);
        return await this.transcript.prefetch(input, signal);
      },
    };
  }
  async #yield(signal: AbortSignal): Promise<void> {
    this.source.check(signal);
    await (this.readiness.wait?.(new Promise<void>((r) => setTimeout(r, 0))) ??
      new Promise<void>((r) => setTimeout(r, 0)));
    this.source.check(signal);
  }
  async #ensure(
    id: string,
    signal: AbortSignal,
    activity = true,
    foreground = false,
  ): Promise<NativeSession> {
    if (this.#closed) throw new Error("V2 transcript digest is stopped");
    const connection = this.#connection;
    const { client, native } = await this.source.prepare(signal);
    const version = native?.dataVersion();
    const cached = this.#sessionProofs.get(id);
    if (native && cached?.native === native && cached.version === version) {
      this.source.check(signal);
      if (connection !== this.#connection) {
        throw new Error("V2 transcript source changed");
      }
      this.#client = client;
      this.#provenNative = native;
      this.#source =
        `sql:${native.identity}:${client.service.pid}:connection:${this.#connection}`;
      return activity
        ? { ...cached.raw, activity: native.facts([id])[0]?.activity }
        : cached.raw;
    }
    const raw = await client.read(
      (api) => api.session.get({ sessionID: ids.decode(id) }, { signal }),
      signal,
      foreground ? "control" : "background",
    );
    this.source.check(signal);
    if (connection !== this.#connection) {
      throw new Error("V2 transcript source changed");
    }
    this.#client = client;
    this.#source = `api:${client.service.pid}:connection:${this.#connection}`;
    this.#provenNative = undefined;
    if (!native || native !== this.source.native()) {
      return activity
        ? await withSessionActivity(client, raw, signal, "background")
        : raw;
    }
    try {
      const db = native.db;
      for (
        const [table, required] of [["session_v2", [
          "id",
          "project_id",
          "directory",
        ]], ["session_message", [
          "id",
          "session_id",
          "type",
          "seq",
          "time_created",
          "data",
        ]], ["session_part", [
          "message_id",
          "session_id",
          "ordinal",
          "type",
          "call_id",
          "data",
        ]]] as const
      ) {
        const columns = new Set(
          db.prepare(`PRAGMA table_info(${table})`).all().map((r) => r.name),
        );
        if (required.some((c) => !columns.has(c))) {
          throw new Error("Incompatible V2 native schema");
        }
      }
      const row = db.prepare(
        "SELECT directory,project_id FROM session_v2 WHERE id=?",
      ).get(raw.id);
      if (
        row &&
        (row.directory !== raw.location.directory ||
          row.project_id !== raw.projectID)
      ) throw new Error("V2 database session identity differs from service");
      if (!row) {
        throw new Error("V2 database has not observed the requested session");
      }
      this.#provenNative = native;
      this.#source =
        `sql:${native.identity}:${client.service.pid}:connection:${this.#connection}`;
      this.#sourceError = undefined;
    } catch (error) {
      signal.throwIfAborted();
      this.#provenNative = undefined;
      const message = String(error);
      if (message !== this.#sourceError) {
        this.#sourceError = message;
        this.storage.diagnostic(id, error);
      }
    }
    if (this.#provenNative) {
      if (this.#sessionProofs.size >= SCAN_ROWS) {
        this.#sessionProofs.delete(this.#sessionProofs.keys().next().value!);
      }
      // Header/body reads still require the exact data-version proof above;
      // head checks can independently revalidate the saved identity by key.
      this.#sessionProofs.set(id, {
        native,
        version: native.dataVersion() === version ? version! : -1,
        raw,
      });
      return activity
        ? { ...raw, activity: native.facts([id])[0]?.activity }
        : raw;
    }
    return activity
      ? await withSessionActivity(client, raw, signal, "background")
      : raw;
  }
  connection(value: number): void {
    if (value < this.#connection) return;
    if (value === this.#connection) return;
    this.#connection = value;
    this.#client = undefined;
    this.#sessionProofs.clear();
    this.#provenNative = undefined;
    this.#deletions.clear();
    this.storage.sql.prepare(
      "DELETE FROM opcv2_delete_intents WHERE connection_generation<>?",
    ).run(value);
    this.#helpers.clear();
    this.#helperValidated.clear();
    this.#sourceError = undefined;
  }
  async hydrate(
    keys: readonly string[],
    signal: AbortSignal,
  ): Promise<SessionMetadata[]> {
    const rows: SessionMetadata[] = [];
    for (const id of new Set(keys)) {
      const raw = await this.#ensure(id, signal), entry = metadata(raw);
      this.#seed(entry);
      rows.push(entry);
      await this.#yield(signal);
    }
    return rows;
  }
  #seed(entry: SessionMetadata): void {
    if (this.storage.read(entry.id)) return;
    this.storage.transaction(() =>
      this.storage.write(entry, {
        summary: { state: "digesting", revision: 0 },
        turns: { upsert: {}, remove: [] },
        deleted: null,
      })
    );
  }
  // Transcript work never enumerates the session population. V1 contributes the
  // keyed index/list provider; these compatibility ports leave it unacquired.
  catalog(
    _signal: AbortSignal,
  ): Promise<{ entries: SessionMetadata[]; authoritative: boolean }> {
    return Promise.resolve({ entries: [], authoritative: false });
  }
  projects(
    _signal: AbortSignal,
    _publish?: (
      rows: import("@otk/harness").ProjectSeed[],
    ) => Promise<void>,
    _directory?: string,
  ): Promise<{ projects: import("@otk/harness").ProjectSeed[] }> {
    return Promise.resolve({ projects: [] });
  }
  discover(
    _signal: AbortSignal,
  ): Promise<{ entries: SessionMetadata[]; complete: boolean }> {
    return Promise.resolve({ entries: [], complete: true });
  }
  discoveryProject(_directory: string, _active: boolean): void {}
  pending(id: string): boolean {
    const scan = this.#scan(id);
    return !scan?.complete ||
      !scan.source?.endsWith(`:connection:${this.#connection}`);
  }
  #scan(id: string): Scan | undefined {
    return this.storage.sql.prepare(
      "SELECT generation,revision,complete,exhausted,source,after_seq,api_cursor,targeted,target_offset FROM opcv2_transcript_scan WHERE session_id=?",
    ).get(id) as unknown as Scan | undefined;
  }
  invalidate(id: string, revision = 0, messages?: readonly string[]): void {
    const next = Math.max(revision, (this.#scan(id)?.revision ?? 0) + 1);
    this.#sessionProofs.delete(id);
    if (messages?.length && this.#scan(id)?.exhausted) {
      this.storage.sql.prepare(
        "UPDATE opcv2_transcript_scan SET revision=?,complete=0,targeted=1,target_offset=0 WHERE session_id=?",
      ).run(next, id);
      return;
    }
    this.storage.sql.prepare(
      "INSERT INTO opcv2_transcript_scan(session_id,revision) VALUES (?,?) ON CONFLICT(session_id) DO UPDATE SET revision=excluded.revision,complete=0,exhausted=0,source=NULL,after_seq=NULL,api_cursor=NULL,targeted=0,target_offset=0",
    ).run(id, next);
  }
  invalidateHelper(id: string): void {
    this.#helperDirty.add(id);
    this.#helpers.delete(id);
  }
  requestHelper(id: string, changed: boolean): boolean {
    if (changed) this.invalidateHelper(id);
    return this.#helperDirty.has(id) ||
      !this.#helperValidated.has(id) ||
      this.storage.read(id)?.helper?.state !== "ready";
  }
  async #commit(entry: SessionMetadata, delta: DigestDelta): Promise<void> {
    this.storage.transaction(() => this.storage.write(entry, delta));
    await this.storage.publish({
      sessionID: entry.id,
      revision: delta.summary.revision,
      delta,
      metadata: entry,
    });
  }
  async #commitHelper(
    entry: SessionMetadata,
    helper: HelperProgress & { state: HelperSummary["state"] },
  ): Promise<void> {
    const saved = this.storage.read(entry.id), previous = saved?.helper;
    const progress = derivedValue(previous?.progress);
    if (helper.state !== "ready" && progress) {
      helper = { ...progress, state: helper.state };
    }
    const same = previous !== undefined &&
      (helper.state !== "ready" ||
        previous.progress.state === "known" &&
          previous.progress.witness.source === `${entry.id}@${this.#source}`) &&
      previous.state === helper.state &&
      (progress?.toolCount ?? null) === helper.toolCount &&
      progress?.current?.name === helper.current?.name &&
      progress?.current?.title === helper.current?.title &&
      progress?.current?.startedAt === helper.current?.startedAt &&
      progress?.time?.start === helper.time?.start &&
      progress?.time?.end === helper.time?.end;
    const metadataSame = saved && ([
      "id",
      "parentID",
      "directory",
      "projectID",
      "title",
      "timeCreated",
      "timeUpdated",
      "archived",
    ] as const).every((key) => saved.metadata[key] === entry[key]);
    // Revalidation is not a semantic helper change. Keep scan bookkeeping
    // private, while still publishing genuinely changed scalar metadata.
    if (same && metadataSame) return;
    await this.#commit(entry, {
      summary: {
        ...(saved?.summary ?? { state: "digesting" }),
        revision: (saved?.summary.revision ?? 0) + 1,
      },
      ...(same ? {} : {
        helper: {
          state: helper.state,
          progress: helper.state === "ready"
            ? knownDerived(
              {
                toolCount: helper.toolCount,
                ...(helper.current ? { current: helper.current } : {}),
                ...(helper.time ? { time: helper.time } : {}),
              },
              `${entry.id}@${this.#source}`,
              (previous?.revision ?? 0) + 1,
              helper.time?.end !== undefined,
              previous?.progress,
            )
            : previous?.progress.state === "known"
            ? previous.progress
            : {
              state: helper.state === "unavailable" ? "unavailable" : "pending",
            },
          revision: (previous?.revision ?? 0) + 1,
        },
      }),
      turns: { upsert: {}, remove: [] },
      deleted: null,
    });
  }
  async step(
    job: DigestJob,
    budget: DigestBudget,
    signal: AbortSignal,
    execution?: DigestExecution,
  ): Promise<string | undefined> {
    const connection = this.#connection;
    if (job.projection === "helper") {
      return await this.#helperStep(job, budget, signal, execution);
    }
    const raw = await this.#ensure(job.sessionID, signal),
      entry = metadata(raw),
      source = this.#source;
    if (connection !== this.#connection) return "reconcile";
    // The durable scan is the fence; scan creation/reset joins the step's one
    // transaction instead of committing before native reads.
    const stored = this.#scan(job.sessionID);
    let scan: Scan | undefined = stored, persist = false;
    // Fine keys belong to the admitted job, not durable authority. Coalescing or
    // restart can retire them; an exhausted cursor cannot then certify refresh.
    // Selected replacement requires SQL, never an unrelated opaque API page.
    if (scan?.targeted && (!job.messages?.length || !this.#native)) {
      this.#sessionProofs.delete(job.sessionID);
      scan = { ...scan, revision: scan.revision + 1, source: null };
    }
    if (!scan || scan.source !== source) {
      scan = {
        generation: (scan?.generation ?? 0) + 1,
        revision: scan?.revision ?? 0,
        complete: 0,
        exhausted: 0,
        source,
        after_seq: null,
        api_cursor: null,
        targeted: 0,
        target_offset: 0,
      };
      persist = true;
    }
    if (scan.complete) return;
    const admitted = { ...scan };
    const selected = scan.targeted && job.messages?.length
      ? job.messages.slice(
        scan.target_offset,
        scan.target_offset + Math.min(budget.rows, SCAN_ROWS),
      )
      : undefined;
    let rows = scan.exhausted && !selected ? [] : this.transcript.sqlHeaders(
        job.sessionID,
        scan.after_seq ?? undefined,
        Math.min(budget.rows, SCAN_ROWS),
        selected,
      ),
      next: string | undefined;
    if (rows && !scan.exhausted) {
      this.source.native()?.observe?.("headers", {
        limit: Math.min(budget.rows, SCAN_ROWS),
        rows: rows.length,
      });
    }
    if (!rows) {
      const page = await this.messages.page(
        job.sessionID,
        Math.min(budget.rows, SCAN_ROWS),
        scan.api_cursor ?? undefined,
        signal,
      );
      next = page.next;
      let order = scan.after_seq ?? 0;
      rows = [...page.items].reverse().map((m) => scalarMessage(m, --order));
    }
    signal.throwIfAborted();
    execution?.rows?.(rows.length);
    const native = !!this.#native;
    const outcome = this.storage.transaction(() => {
      const current = this.#scan(job.sessionID);
      if (
        connection !== this.#connection ||
        source !== this.#source ||
        (["generation", "revision", "complete", "exhausted", "source"] as const)
          .some((key) => current?.[key] !== stored?.[key]) ||
        (["after_seq", "api_cursor", "targeted", "target_offset"] as const)
          .some((key) => current?.[key] !== stored?.[key]) ||
        this.storage.read(job.sessionID)?.deleted
      ) return undefined;
      if (persist) {
        this.storage.sql.prepare(
          "INSERT INTO opcv2_transcript_scan(session_id,generation,source,revision) VALUES (?,?,?,?) ON CONFLICT(session_id) DO UPDATE SET generation=excluded.generation,source=excluded.source,revision=excluded.revision,after_seq=NULL,api_cursor=NULL,complete=0,exhausted=0,targeted=0,target_offset=0",
        ).run(job.sessionID, admitted.generation, source, admitted.revision);
      }
      return this.#apply(
        job,
        budget,
        raw,
        entry,
        source,
        admitted,
        rows!,
        selected,
        next,
        native,
      );
    });
    if (!outcome) return "reconcile";
    await this.storage.publish({
      sessionID: entry.id,
      revision: outcome.revision,
      metadata: entry,
      delta: outcome.delta,
    });
    return outcome.finished ? undefined : "continue";
  }
  /** One synchronous step body inside the caller's transaction. */
  #apply(
    job: DigestJob,
    budget: DigestBudget,
    raw: NativeSession,
    entry: SessionMetadata,
    source: string,
    scan: Scan,
    rows: ScalarMessage[],
    selected: string[] | undefined,
    next: string | undefined,
    native: boolean,
  ): { delta: DigestDelta; revision: number; finished: boolean } {
    const admitted = scan;
    let complete = selected
      ? scan.target_offset + selected.length >= job.messages!.length
      : !!scan.exhausted ||
        (native ? rows.length < Math.min(budget.rows, SCAN_ROWS) : !next);
    const turns = new Set<string>();
    const boundaryTurn = (seq: number) => {
      const row = this.storage.sql.prepare(
        "SELECT coalesce(turn_id,message_id) AS turn FROM opcv2_transcript_header WHERE session_id=? AND seq<? AND (turn_id IS NOT NULL OR type='user') ORDER BY seq DESC LIMIT 1",
      ).get(job.sessionID, seq);
      if (row?.turn) turns.add(String(row.turn));
    };
    const put = this.storage.sql.prepare(
      "INSERT INTO opcv2_transcript_header(session_id,message_id,seq,type,turn_id,scalar,generation) VALUES (?,?,?,?,?,?,?) ON CONFLICT(session_id,message_id) DO UPDATE SET seq=excluded.seq,type=excluded.type,turn_id=excluded.turn_id,scalar=excluded.scalar,generation=excluded.generation",
    );
    if (selected) {
      for (
        const old of this.storage.sql.prepare(
          "SELECT turn_id,type,seq FROM opcv2_transcript_header WHERE session_id=? AND message_id IN (SELECT value FROM json_each(?))",
        ).all(job.sessionID, JSON.stringify(selected))
      ) {
        if (old.turn_id) turns.add(String(old.turn_id));
        if (old.type === "idle" || old.type === "user") {
          boundaryTurn(Number(old.seq));
        }
      }
      this.storage.sql.prepare(
        "DELETE FROM opcv2_transcript_header WHERE session_id=? AND message_id IN (SELECT value FROM json_each(?))",
      ).run(job.sessionID, JSON.stringify(selected));
      this.#images.remove(job.sessionID, selected);
    }
    this.#images.replace(job.sessionID, admitted.generation, rows);
    for (const row of rows) {
      if (row.usage && native) turns.add(row.usage.turnID);
      put.run(
        job.sessionID,
        row.id,
        row.seq,
        row.type,
        native ? row.usage?.turnID ?? null : null,
        JSON.stringify({ ...row, images: undefined }),
        admitted.generation,
      );
    }
    if (selected) {
      for (const row of rows) {
        if (row.type === "idle" || row.type === "user") boundaryTurn(row.seq);
      }
    }
    if (!native) {
      for (const row of rows) {
        if (row.type !== "user") continue;
        // Descending acquisition discovers each real prompt after its calls.
        // Rebind only those unanchored calls, never an idle execution group.
        this.storage.sql.prepare(
          "UPDATE opcv2_transcript_header SET turn_id=?,scalar=json_set(scalar,'$.usage.turnID',?) WHERE session_id=? AND type='assistant' AND turn_id IS NULL AND seq>?",
        ).run(row.id, row.id, job.sessionID, row.seq);
        turns.add(row.id);
      }
      if (complete) {
        this.storage.sql.prepare(
          "UPDATE opcv2_transcript_header SET turn_id=message_id,scalar=json_set(scalar,'$.usage.turnID',message_id) WHERE session_id=? AND type='assistant' AND turn_id IS NULL",
        ).run(job.sessionID);
      }
    }
    if (selected) {
      this.storage.sql.prepare(
        "UPDATE opcv2_transcript_scan SET target_offset=? WHERE session_id=?",
      ).run(scan.target_offset + selected.length, job.sessionID);
    } else {this.storage.sql.prepare(
        "UPDATE opcv2_transcript_scan SET after_seq=?,api_cursor=?,complete=?,exhausted=? WHERE session_id=?",
      ).run(
        rows.at(-1)?.seq ?? scan.after_seq,
        next ?? null,
        0,
        complete ? 1 : 0,
        job.sessionID,
      );}
    if (complete && !selected && !scan.targeted) {
      const stale = this.storage.sql.prepare(
        "SELECT message_id,turn_id FROM opcv2_transcript_header WHERE session_id=? AND generation<>? LIMIT ?",
      ).all(job.sessionID, admitted.generation, budget.rows);
      for (const old of stale) {
        if (old.turn_id) turns.add(String(old.turn_id));
      }
      this.storage.sql.prepare(
        "DELETE FROM opcv2_transcript_header WHERE session_id=? AND message_id IN (SELECT value FROM json_each(?))",
      ).run(job.sessionID, JSON.stringify(stale.map((r) => r.message_id)));
      this.#images.remove(
        job.sessionID,
        stale.map((r) => String(r.message_id)),
      );
      complete = stale.length < budget.rows;
      this.storage.sql.prepare(
        "UPDATE opcv2_transcript_scan SET complete=? WHERE session_id=?",
      ).run(0, job.sessionID);
    }
    const pendingTurn = this.storage.sql.prepare(
      "INSERT OR IGNORE INTO opcv2_pending_turn VALUES(?,?)",
    );
    for (const turn of turns) pendingTurn.run(job.sessionID, turn);
    const previous = this.storage.read(job.sessionID);
    // Native sessions initialize their totals to zero even when the provider
    // reports no usage. Only observed constituent usage establishes authority;
    // once known, native totals still include charges outside the reply ledger.
    const usageReported = complete && !!this.storage.sql.prepare(
      "SELECT 1 FROM opcv2_transcript_header WHERE session_id=? AND type='assistant' AND coalesce(json_extract(scalar,'$.usage.cost'),json_extract(scalar,'$.usage.tokens.input'),json_extract(scalar,'$.usage.tokens.output'),json_extract(scalar,'$.usage.tokens.reasoning'),json_extract(scalar,'$.usage.tokens.cache.read'),json_extract(scalar,'$.usage.tokens.cache.write')) IS NOT NULL LIMIT 1",
    ).get(job.sessionID);
    const nativeUsage = usageReported ? record(raw) : {},
      nativeTokens = tokens(nativeUsage.tokens),
      nativeCost = reported(nativeUsage.cost);
    const summaries: Record<string, Derived<UsageSummary>> = {};
    const remove: string[] = [];
    const revision = (previous?.summary.revision ?? 0) + 1;
    const latest = complete
      ? this.storage.sql.prepare(
        "SELECT scalar FROM opcv2_transcript_header WHERE session_id=? AND type='assistant' AND coalesce(json_extract(scalar,'$.usage.tokens.input'),json_extract(scalar,'$.usage.tokens.output'),json_extract(scalar,'$.usage.tokens.reasoning'),json_extract(scalar,'$.usage.tokens.cache.read'),json_extract(scalar,'$.usage.tokens.cache.write')) IS NOT NULL ORDER BY seq DESC LIMIT 1",
      ).get(job.sessionID)
      : undefined;
    const last = latest
      ? JSON.parse(String(latest.scalar)) as ScalarMessage
      : undefined;
    const coveredTurns = complete
      ? this.storage.sql.prepare(
        "SELECT turn_id FROM opcv2_pending_turn WHERE session_id=? ORDER BY turn_id LIMIT ?",
      ).all(job.sessionID, budget.rows).map((row) => String(row.turn_id))
      : scan.targeted
      ? []
      : this.storage.sql.prepare(
        "SELECT p.turn_id FROM opcv2_pending_turn p WHERE p.session_id=? AND EXISTS(SELECT 1 FROM opcv2_transcript_header u WHERE u.session_id=p.session_id AND u.message_id=p.turn_id AND u.type='user' AND u.generation=?) AND NOT EXISTS(SELECT 1 FROM opcv2_transcript_header a WHERE a.session_id=p.session_id AND a.turn_id=p.turn_id AND a.generation<>?) ORDER BY p.turn_id LIMIT ?",
      ).all(
        job.sessionID,
        admitted.generation,
        admitted.generation,
        budget.rows,
      ).map((row) => String(row.turn_id));
    for (const turn of coveredTurns) {
      const covered = this.#coveredTurn(
        job.sessionID,
        turn,
        admitted.generation,
      );
      if (!covered.value.calls) {
        remove.push(turn);
        continue;
      }
      summaries[turn] = knownDerived(
        covered.value,
        `${job.sessionID}/${turn}@${source}`,
        revision,
        covered.terminal,
        this.storage.turn(job.sessionID, turn),
      );
    }
    const remaining = complete &&
      Number(
          this.storage.sql.prepare(
            "SELECT count(*) AS n FROM opcv2_pending_turn WHERE session_id=?",
          ).get(job.sessionID)!.n,
        ) > coveredTurns.length;
    const finished = complete && !remaining;
    const delta: DigestDelta = {
      summary: {
        ...(previous?.summary ?? {}),
        state: finished ? "ready" : "digesting",
        refreshing: !finished,
        stale: false,
        revision: (previous?.summary.revision ?? 0) + 1,
        digestedAt: Date.now(),
        nativeUpdatedAt: millis(raw.time.updated),
        messageCount: finished
          ? this.storage.sql.prepare(
            "SELECT COUNT(*) AS n FROM opcv2_transcript_header WHERE session_id=?",
          ).get(job.sessionID)!.n as number
          : previous?.summary.messageCount,
        total: finished
          ? knownDerived(
            {
              ...this.#summary(job.sessionID),
              cost: nativeCost,
              tokens: nativeTokens,
            },
            `${job.sessionID}@${source}`,
            revision,
            !!raw.time.idle && millis(raw.time.idle) >= millis(raw.time.busy),
            previous?.summary.total,
          )
          : previous?.summary.total ?? { state: "pending" },
        ...(last
          ? {
            last: knownDerived(
              {
                callID: last.id,
                ...(last.agent ? { agent: last.agent } : {}),
                ...(last.model
                  ? {
                    model: {
                      provider: last.model.providerID,
                      model: last.model.id,
                    },
                  }
                  : {}),
                context: last.usage?.tokens ?? tokens(undefined),
              },
              `${job.sessionID}/${last.id}@${source}`,
              revision,
              false,
              previous?.summary.last,
            ),
          }
          : finished
          ? { last: { state: "unavailable" as const } }
          : {}),
      },
      turns: { upsert: summaries, remove },
      deleted: null,
    };
    // A coherent replacement clears source failures in memory as well as on wire.
    delete delta.summary.error;
    if (delta.summary.messageCount === undefined) {
      delete delta.summary.messageCount;
    }
    const covered = this.storage.sql.prepare(
      "DELETE FROM opcv2_pending_turn WHERE session_id=? AND turn_id=?",
    );
    for (const turn of coveredTurns) covered.run(job.sessionID, turn);
    this.storage.sql.prepare(
      "UPDATE opcv2_transcript_scan SET complete=? WHERE session_id=?",
    ).run(finished ? 1 : 0, job.sessionID);
    this.storage.write(entry, delta);
    return { delta, revision, finished };
  }
  #turnTerminal(
    id: string,
    turn: string,
    generation = this.#scan(id)?.generation,
  ): boolean {
    if (generation === undefined) return false;
    return !!this.storage.sql.prepare(
      "SELECT 1 FROM opcv2_transcript_header t WHERE t.session_id=? AND t.generation=? AND t.type='idle' AND t.seq>(SELECT max(seq) FROM opcv2_transcript_header WHERE session_id=? AND turn_id=?) AND NOT EXISTS(SELECT 1 FROM opcv2_transcript_header u WHERE u.session_id=t.session_id AND u.type='user' AND u.seq<t.seq AND u.seq>(SELECT max(seq) FROM opcv2_transcript_header WHERE session_id=? AND turn_id=?)) LIMIT 1",
    ).get(id, generation, id, turn, id, turn);
  }
  /** One covered-turn projection: value, timing and terminal witness together. */
  #coveredTurn(
    id: string,
    turn: string,
    generation = this.#scan(id)?.generation,
  ): { value: UsageSummary; terminal: boolean } {
    const terminal = this.#turnTerminal(id, turn, generation);
    return { value: this.#summary(id, turn, terminal), terminal };
  }
  #summary(id: string, turn?: string, settled = false): UsageSummary {
    const paths = [
      "tokens.input",
      "tokens.output",
      "tokens.reasoning",
      "tokens.cache.read",
      "tokens.cache.write",
      "cost",
    ];
    const numeric = paths.map((path, i) =>
      `sum(json_extract(scalar,'$.usage.${path}')) AS v${i}`
    ).join(",");
    const row = this.storage.sql.prepare(
      `SELECT count(*) AS calls,${numeric},min(json_extract(scalar,'$.usage.time.start')) AS start,CASE WHEN sum(json_extract(scalar,'$.usage.completed')=0 OR json_extract(scalar,'$.usage.time.end') IS NULL)>0 THEN NULL ELSE max(json_extract(scalar,'$.usage.time.end')) END AS end,max(json_extract(scalar,'$.usage.tokens.input')+json_extract(scalar,'$.usage.tokens.cache.read')+json_extract(scalar,'$.usage.tokens.cache.write')) AS peak FROM opcv2_transcript_header WHERE session_id=? AND type='assistant' ${
        turn === undefined ? "" : "AND turn_id=?"
      }`,
    ).get(...(turn === undefined ? [id] : [id, turn]))!;
    const timing = new TurnTimingAccumulator();
    if (turn !== undefined) {
      for (
        const value of this.storage.sql.prepare(
          "SELECT json_extract(scalar,'$.timing') AS timing FROM opcv2_transcript_header WHERE session_id=? AND type='assistant' AND turn_id=? ORDER BY seq",
        ).iterate(id, turn)
      ) {
        if (value.timing) {
          const evidence = JSON.parse(String(value.timing));
          timing.add(settled ? { ...evidence, terminal: true } : evidence);
        }
      }
    }
    return {
      calls: Number(row.calls),
      cost: row.v5 == null ? null : Number(row.v5),
      tokens: {
        input: row.v0 == null ? null : Number(row.v0),
        output: row.v1 == null ? null : Number(row.v1),
        reasoning: row.v2 == null ? null : Number(row.v2),
        cache: {
          read: row.v3 == null ? null : Number(row.v3),
          write: row.v4 == null ? null : Number(row.v4),
        },
      },
      contextPeak: row.peak == null ? null : Number(row.peak),
      ...(turn === undefined ? {} : { timing: timing.result() }),
      ...(row.start == null ? {} : {
        time: {
          start: Number(row.start),
          ...(row.end == null ? {} : { end: Number(row.end) }),
        },
      }),
    };
  }
  async #stored(
    id: string,
    signal: AbortSignal,
    turn?: string,
  ): Promise<ScalarMessage[]> {
    const values: ScalarMessage[] = [];
    let after = -Number.MAX_SAFE_INTEGER;
    for (;;) {
      signal.throwIfAborted();
      const rows = this.storage.sql.prepare(
        `SELECT seq,scalar FROM opcv2_transcript_header WHERE session_id=? AND seq>? ${
          turn === undefined ? "" : "AND turn_id=?"
        } ORDER BY seq LIMIT ?`,
      ).all(
        ...(turn === undefined
          ? [id, after, this.policy.batch]
          : [id, after, turn, this.policy.batch]),
      );
      for (const r of rows) values.push(JSON.parse(String(r.scalar)));
      if (rows.length < this.policy.batch) break;
      after = Number(rows.at(-1)!.seq);
      await this.#yield(signal);
    }
    return values;
  }
  async #ledger(
    id: string,
    signal: AbortSignal,
    turn?: string,
  ): Promise<UsageLedger> {
    const ledger = new UsageLedger(id, [], "reported");
    const settled = turn !== undefined && this.#turnTerminal(id, turn);
    for (const row of await this.#stored(id, signal, turn)) {
      if (row.usage) {
        if (settled && row.timing) {
          const timing = new TurnTimingAccumulator();
          timing.add({ ...row.timing, terminal: true });
          row.usage = {
            ...row.usage,
            completed: true,
            timing: timing.result(),
          };
        }
        ledger.upsert(row.usage);
      }
    }
    return ledger;
  }
  async detail(
    id: string,
    turnID: string,
    signal: AbortSignal,
  ): Promise<TurnUsageSnapshot> {
    await this.#ensure(id, signal);
    while (this.pending(id)) {
      await this.step(
        { sessionID: id, provider: this.identity, updated: 0, revision: 0 },
        {
          rows: this.policy.batch,
          until: performance.now() + this.policy.slicems,
        },
        signal,
      );
      await this.#yield(signal);
    }
    const ledger = await this.#ledger(id, signal, turnID),
      calls = ledger.detail(turnID);
    const labels = this.transcript.tools(id, calls.calls.map((c) => c.id));
    if (labels) {
      for (const row of labels) {
        ledger.tool(row.messageID, row.tool);
      }
    }
    const detail = ledger.detail(
      turnID,
      this.storage.read(id)?.summary.revision ?? 0,
    );
    detail.summary = this.#coveredTurn(id, turnID).value;
    return detail;
  }
  async transcriptMetadata(
    id: string,
    turns: readonly string[],
    signal: AbortSignal,
    cutoff?: string,
    boundary?: import("@otk/harness").DigestBoundary,
    foreground = false,
  ): Promise<TranscriptMetadata> {
    await this.#ensure(id, signal, false, foreground);
    const { metadata: result } = await this.transcript.facts({
      sessionID: id,
      messages: boundary ? [...turns, boundary.messageID] : [...turns],
      cutoff,
      foreground,
    }, signal);
    signal.throwIfAborted();
    return result;
  }
  async #helperStep(
    job: DigestJob,
    budget: DigestBudget,
    signal: AbortSignal,
    execution?: DigestExecution,
  ): Promise<string | undefined> {
    const connection = this.#connection;
    const raw = await this.#ensure(job.sessionID, signal, false),
      source = this.#source;
    if (connection !== this.#connection) return "reconcile";
    let scan = this.#helpers.get(job.sessionID);
    if (!scan || scan.source !== source) {
      const previous = Number(
        this.storage.sql.prepare(
          "SELECT MAX(generation) AS n FROM opcv2_transcript_helper WHERE session_id=?",
        ).get(job.sessionID)?.n ?? 0,
      );
      scan = {
        source,
        generation: Math.max(previous + 1, Date.now()),
        ...(this.#native && this.#helperValidated.has(job.sessionID) &&
            job.messages?.length
          ? { keys: [...new Set(job.messages)], offset: 0 }
          : {}),
      };
      this.#helpers.set(job.sessionID, scan);
    }
    const admitted = scan;
    const selected = scan.keys?.slice(
      scan.offset ?? 0,
      (scan.offset ?? 0) + Math.min(budget.rows, SCAN_ROWS),
    );
    const headers = scan.exhausted ? [] : this.transcript.sqlHeaders(
      job.sessionID,
      scan.before,
      Math.min(budget.rows, SCAN_ROWS),
      selected,
    );
    execution?.rows?.(headers?.length ?? 0);
    const aggregates = headers && this.transcript.helperAggregates(
      job.sessionID,
      selected ?? headers.map((h) => h.id),
    );
    // Stock V2 has no per-session scalar helper API. Do not inflate body pages
    // when the source-proven scalar reader is unavailable.
    if (!headers || !aggregates) {
      this.#helpers.delete(job.sessionID);
      await this.#commitHelper(metadata(raw), {
        state: "unavailable",
        toolCount: null,
      });
      return;
    }
    signal.throwIfAborted();
    if (this.#helpers.get(job.sessionID) !== admitted) return "reconcile";
    this.storage.transaction(() => {
      if (selected) {
        this.storage.sql.prepare(
          "DELETE FROM opcv2_transcript_helper WHERE session_id=? AND message_id IN (SELECT value FROM json_each(?))",
        ).run(job.sessionID, JSON.stringify(selected));
      }
      for (const row of aggregates) {
        this.storage.sql.prepare(
          "INSERT INTO opcv2_transcript_helper(session_id,message_id,part_id,scalar,generation) VALUES (?,?,?,?,?) ON CONFLICT(session_id,message_id,part_id) DO UPDATE SET scalar=excluded.scalar,generation=excluded.generation",
        ).run(
          job.sessionID,
          row.messageID,
          "summary",
          JSON.stringify(row),
          admitted.generation,
        );
      }
    });
    if (selected) admitted.offset = (admitted.offset ?? 0) + selected.length;
    const complete = selected
      ? admitted.offset! >= admitted.keys!.length
      : headers.length < Math.min(budget.rows, SCAN_ROWS);
    admitted.before = headers.at(-1)?.seq;
    if (!complete) return "continue";
    admitted.exhausted = true;
    const stale = selected ? [] : this.storage.sql.prepare(
      "SELECT message_id,part_id FROM opcv2_transcript_helper WHERE session_id=? AND generation<>? LIMIT ?",
    ).all(job.sessionID, admitted.generation, budget.rows);
    this.storage.sql.prepare(
      "DELETE FROM opcv2_transcript_helper WHERE session_id=? AND (message_id,part_id) IN (SELECT json_extract(value,'$.message_id'),json_extract(value,'$.part_id') FROM json_each(?))",
    ).run(job.sessionID, JSON.stringify(stale));
    if (stale.length === budget.rows) return "continue";
    const count = Number(
        this.storage.sql.prepare(
          "SELECT coalesce(sum(json_extract(scalar,'$.toolCount')),0) AS n FROM opcv2_transcript_helper WHERE session_id=?",
        ).get(job.sessionID)!.n,
      ),
      last = this.storage.sql.prepare(
        "SELECT json_extract(scalar,'$.current') AS current FROM opcv2_transcript_helper WHERE session_id=? AND json_type(scalar,'$.current')='object' ORDER BY json_extract(scalar,'$.current.startedAt') DESC,message_id DESC LIMIT 1",
      ).get(job.sessionID),
      tool = last ? record(JSON.parse(String(last.current))) : undefined;
    const helper: HelperProgress & { state: HelperSummary["state"] } = {
      state: "ready",
      toolCount: count,
      ...(tool
        ? {
          current: toolProgress(text(tool.name) ?? "", {}, {
            title: tool.title,
          }, tool.startedAt),
        }
        : {}),
      time: {
        start: millis(raw.time.created),
        ...(raw.time.idle && millis(raw.time.idle) >= millis(raw.time.busy)
          ? { end: millis(raw.time.idle) }
          : {}),
      },
    };
    this.#helpers.delete(job.sessionID);
    this.#helperDirty.delete(job.sessionID);
    this.#helperValidated.add(job.sessionID);
    await this.#commitHelper(metadata(raw), helper);
    return;
  }
  async deleted(
    connection: number,
    id: string,
    revision: number,
    entry?: SessionMetadata,
  ): Promise<void> {
    ids.decode(id);
    if (connection !== this.#connection) return;
    if (entry && entry.id !== id) {
      throw new Error("Deletion metadata identity mismatch");
    }
    if (revision <= (this.#deletions.get(id) ?? -1)) return;
    const saved = this.storage.read(id);
    if (!entry && !saved) return;
    const intent = this.storage.sql.prepare(
      "SELECT 1 FROM opcv2_delete_intents WHERE session_id=? AND connection_generation=?",
    ).get(id, connection);
    if (saved?.deleted && (!intent || saved.deleted.how === "otk")) {
      this.#deletions.set(id, revision);
      return;
    }
    const metadata = entry ?? saved!.metadata;
    const delta: DigestDelta = {
      summary: {
        ...(saved?.summary ?? { state: "ready" }),
        revision: (saved?.summary.revision ?? 0) + 1,
      },
      turns: { upsert: {}, remove: [] },
      deleted: {
        at: saved?.deleted?.at ?? Date.now(),
        how: intent ? "otk" : "provider",
      },
    };
    this.storage.transaction(() => {
      this.invalidate(id, revision);
      this.#images.remove(id);
      if (intent) {
        this.storage.sql.prepare(
          "UPDATE opcv2_delete_intents SET confirmed=1 WHERE session_id=? AND connection_generation=?",
        ).run(id, connection);
      }
      this.storage.write(metadata, delta);
    });
    this.#deletions.set(id, revision);
    await this.storage.publish({
      sessionID: id,
      revision: delta.summary.revision,
      delta,
      ...(!saved ? { metadata } : {}),
    });
  }
  async deleteIntent(
    id: string,
    intent: string,
    phase: "begin" | "confirmed" | "failed",
    connection: number,
  ): Promise<void> {
    ids.decode(id);
    if (connection !== this.#connection) return;
    if (phase === "begin") {
      this.storage.sql.prepare(
        "INSERT INTO opcv2_delete_intents VALUES(?,?,?,?,0) ON CONFLICT(session_id) DO UPDATE SET intent_id=excluded.intent_id,connection_generation=excluded.connection_generation,time=excluded.time,confirmed=0",
      ).run(id, intent, connection, Date.now());
    } else if (phase === "confirmed") {
      const owned = this.storage.sql.prepare(
        "SELECT 1 FROM opcv2_delete_intents WHERE session_id=? AND intent_id=? AND connection_generation=?",
      ).get(id, intent, connection);
      if (!owned) return;
      const previous = this.storage.read(id);
      let delta: DigestDelta | undefined;
      this.storage.transaction(() => {
        this.storage.sql.prepare(
          "UPDATE opcv2_delete_intents SET confirmed=1 WHERE session_id=? AND intent_id=? AND connection_generation=?",
        ).run(id, intent, connection);
        if (previous?.deleted?.how === "provider") {
          delta = {
            summary: {
              ...previous.summary,
              revision: previous.summary.revision + 1,
            },
            turns: { upsert: {}, remove: [] },
            deleted: { ...previous.deleted, how: "otk" },
          };
          this.storage.write(previous.metadata, delta);
        }
      });
      if (delta) {
        await this.storage.publish({
          sessionID: id,
          revision: delta.summary.revision,
          delta,
        });
      }
    } else {
      this.storage.sql.prepare(
        "DELETE FROM opcv2_delete_intents WHERE session_id=? AND intent_id=? AND connection_generation=?",
      ).run(id, intent, connection);
    }
  }
  close(): void {
    this.#closed = true;
    this.#client = undefined;
    this.#provenNative = undefined;
  }
}
