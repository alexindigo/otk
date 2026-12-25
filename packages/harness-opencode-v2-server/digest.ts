// SPDX-License-Identifier: LGPL-3.0-only
import { parseJson } from "@otk/json";
import type { NativeMetadata } from "./native-metadata.ts";
import type { SessionListInput, SessionListResult } from "./session-lists.ts";
import type { NativeCatalogReaders } from "./catalog-facts.ts";
import type { ImageAttachmentInput } from "./image-reads.ts";

import {
  TurnTimingAccumulator,
  type TurnTimingEvidence,
} from "./native-turn-timing.ts";
import { DigestImages } from "./digest-images.ts";
import {
  isTurnAnchorMessage,
  parseScalarSyntheticSource,
} from "./turn-anchor.ts";
import {
  V2NativeError as HarnessError,
  V2OperationFailure as OperationFailure,
} from "./native-failures.ts";
import type { DatabaseSync } from "node:sqlite";
import type {
  MessagesGetInput,
  MessagesGetResult,
  ReaderReadInput,
  ReaderReportInput,
  SessionFact,
  SessionID,
  SessionIdentitiesInput,
  SessionIdentitiesResult,
  SessionIdentityFact,
} from "@otk/contract";
import {
  type Derived,
  derivedValue,
  type HelperProgress,
  type HelperSummary,
  knownDerived,
} from "./native-derived.ts";
import {
  attachNativeUsageTools,
  collectNativeUsageCalls,
  type DigestDelta,
  type TurnUsageSnapshot,
  type UsageSummary,
} from "./native-usage.ts";
import type { AttachmentPolicy, DigestPolicy } from "./native-policies.ts";
import type { ProjectSeed } from "./project-facts.ts";
import {
  type NativeReadAdmission,
  NativeReadiness,
  type WaitForNativeRead,
} from "./native-readiness.ts";
import {
  type V2Client,
  V2Client as Client,
  V2MissingSession,
} from "./client.ts";
import { discoverV2 } from "./discovery.ts";
import { V2NativeDb } from "./native-db.ts";
import {
  proveTranscriptSession,
  readSqlTranscriptFacts,
  type TranscriptSessionIdentity,
} from "./native-transcript-facts.ts";
import {
  type NativeHeadInput,
  type NativePositionInput,
  queryNativeTranscriptHead,
  queryNativeTranscriptPosition,
} from "./native-transcript-position.ts";
import {
  sessionListFacts,
  sessionListScope,
  V2SessionLists,
} from "./session-lists.ts";
import { metadata, reportedSession, type SessionFacts } from "./metadata.ts";
import { hydratedFacts, sessionFactsSource } from "./hydrated-facts.ts";
import { readSessionActivity, withSessionActivity } from "./recency.ts";
import { opencodeV2SessionID as ids } from "./ids.ts";
import { catalogReaders } from "./catalog-readers.ts";
import { HistoryReader } from "./history.ts";
import {
  coverageAdvance,
  foldEventTail,
  reconcilableDomain,
  reconcileRoute,
  sameScanDomain,
  scanSource,
  scanUpToDate,
  type SequenceCoverage,
} from "./transcript-events.ts";
import { apiImageAttachment, sqlImageAttachment } from "./task-images.ts";
import { Messages, type NativeSession, SCAN_ROWS } from "./messages.ts";
import { millis, record, reported, text, tokens } from "./map.ts";
import { toolProgress } from "./tool-interpretation.ts";
import { DeliveryIndex, type DeliveryPage } from "./delivery-index.ts";
import { type DeliveryWitness, scanDeliveries } from "./delivery.ts";
import {
  type DeliveryObservation,
  DeliveryObservations,
} from "./delivery-observations.ts";
import {
  type NativeTranscriptMetadata,
  type ScalarMessage,
  scalarMessage,
  type TranscriptInput,
  TranscriptReads,
} from "./transcript-reads.ts";
import { nativeMessageFact } from "./transcript-reports.ts";
import {
  retainedRequestMessage,
  V2RequestRetention,
} from "./request-retention.ts";
import { V2ProjectSeeds } from "./project-seeds.ts";
import {
  observedProjectFacts,
  packProjectSeedsPayload,
  reportedProjects,
} from "./project-presentation.ts";
import type { LocalProjectsResult } from "./local-projects.ts";
import type { WorkerSessionFactsBatch } from "./resync-owners.ts";

export interface V2NativeConfig {
  serviceFile: string;
  db: string;
  requestms: number;
  attachments: AttachmentPolicy;
}
/** The native scan only consumes work identity, a row allowance and row accounting. */
interface DigestBoundary {
  messageID: string;
  created: number;
}
interface DigestJob {
  provider: string;
  sessionID: string;
  updated: number;
  revision: number;
  directory?: string;
  backfill?: "high";
  projection?: "helper";
  interruptible?: boolean;
  boundary?: DigestBoundary;
  cursor?: string;
  messages?: string[];
  /** Native durable events reflected once every key above is digested. */
  sequence?: SequenceCoverage;
}
interface DigestBudget {
  rows: number;
  until: number;
}
interface DigestExecution {
  rows?(examined: number): void;
}
interface DigestPublication {
  sessionID: string;
  revision: number;
  delta: DigestDelta;
  metadata?: NativeMetadata;
  replay?: boolean;
}
interface DeliveryRequest {
  sessionID: string;
  revision?: number;
  reason?: string;
  metadata?: NativeMetadata;
  messages?: string[];
  delivery?: { witnesses?: DeliveryWitness[]; refresh?: boolean };
}
type NativeReaders = Partial<
  & NativeCatalogReaders
  & ReturnType<HistoryReader["readers"]>
  & {
    "images.attachment"(
      input: ImageAttachmentInput,
      signal: AbortSignal,
    ): ReturnType<typeof apiImageAttachment>;
    "images.list"(
      input: Parameters<DigestImages["page"]>[0],
      signal: AbortSignal,
    ): Promise<ReturnType<DigestImages["page"]>>;
    "sessions.list"(
      input: SessionListInput,
      signal: AbortSignal,
    ): Promise<SessionListResult>;
  }
>;

export interface V2DigestStorage {
  sql: Pick<DatabaseSync, "prepare">;
  /** The host digest's saved placements (`digest_sessions`), read-only.
   * Provider-owned tables stay in `sql`; absent means one shared database. */
  placements?: Pick<DatabaseSync, "prepare">;
  transaction<T>(run: () => T): T;
  read(
    id: string,
  ): {
    metadata: NativeMetadata;
    summary: DigestDelta["summary"];
    deleted: DigestDelta["deleted"];
    helper?: HelperSummary;
  } | undefined;
  turn(id: string, turn: string): Derived<UsageSummary> | undefined;
  known(): Iterable<
    {
      metadata: NativeMetadata;
      summary: DigestDelta["summary"];
      deleted: DigestDelta["deleted"];
    }
  >;
  write(metadata: NativeMetadata, delta: DigestDelta): void;
  publish(value: DigestPublication): void | Promise<void>;
  /** One credited publication for a bounded set committed together. */
  publishAll?(values: readonly DigestPublication[]): Promise<void>;
  diagnostic(id: string | undefined, error: unknown): void;
}
export interface V2DigestReadiness {
  records?: import("@otk/contract").Storage;
  requestTranscript?(id: string, priority?: "attention" | "background"): void;
  demanded?(metadata: NativeMetadata): void;
  work?(ms: number): void;
  wait?<T>(value: Promise<T>, join?: boolean): Promise<T>;
  ioWait?: WaitForNativeRead;
  admission?: NativeReadAdmission;
  listed?(rows: readonly NativeMetadata[], signal: AbortSignal): Promise<void>;
  prefetchList?(
    input: SessionListInput,
    read: (signal: AbortSignal) => Promise<void>,
  ): void;
}
export function indexBackground(
  config: V2NativeConfig,
): import("@otk/contract").BackgroundIndexCapability {
  return {
    setup(_input, { signal }) {
      signal.throwIfAborted();
      return Promise.resolve({ setup: config });
    },
    reads: [
      "sessions.identities",
      "sessions.list",
      "messages.get",
      "history.entry",
      "history.list",
      "history.attachment",
      "history.attachments",
      "images.list",
      "images.attachment",
      "usage.get",
      "projects.seeds",
      "sessions.facts",
      "transcript.position",
      "transcript.head",
      "transcript.facts",
    ],
  };
}

type PreparedV2 = {
  client: V2Client;
  db: V2NativeDb | undefined;
  source: string;
  projects: Awaited<
    ReturnType<import("./client.ts").OpenCodeClient["project"]["list"]>
  >;
};
type ReaderSource = {
  native: V2NativeDb;
  connection: number;
  registration: string;
  source: string;
};
type TerminalScan = ReaderSource & {
  after: string;
  ids: Set<SessionID>;
  seen: Set<string>;
  ancestors: Set<string>;
  terminals?: NativeMetadata[];
  parents: Set<string>;
  deliveryAfter?: string;
  terminalsDone: boolean;
  indexedAfter?: string;
  revokedAfter?: string;
  preferDelivery?: boolean;
};
type DeliveryWork = {
  witnesses: Map<string, DeliveryWitness>;
  refresh: boolean;
  observations?: string[];
  after?: string;
  retired?: true;
  preferHistory?: boolean;
};
type ReaderDeliveryPage = DeliveryPage & { retiredParent?: string };
/** The same worker/scheduler/native permission as V1; no second SQL owner. */
export class OpencodeV2DigestSink {
  readonly identity = "opencode-v2-server";
  readonly readers: NativeReaders;
  readonly #transcripts: OpencodeV2TranscriptDigestSink;
  readonly #lists = new V2SessionLists();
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
  #terminalScan?: TerminalScan;
  #deliverySource?: ReaderSource;
  #deliveryWork = new Map<string, DeliveryWork>();
  readonly #deliveryObservations = new DeliveryObservations(
    () => this.readiness.records,
  );
  #projects?: Awaited<
    ReturnType<import("./client.ts").OpenCodeClient["project"]["list"]>
  >;
  #stableProjects?: PreparedV2["projects"];
  readonly #projectSeeds = new V2ProjectSeeds();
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
            undefined,
            { reason: "The native history source could not be confirmed." },
          );
        }
        return this.#native.db;
      },
      config.attachments,
      () => this.#wait(new Promise<void>((resolve) => setTimeout(resolve, 0))),
    );
    this.readers = {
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
            input,
            config.attachments.maxbytes,
            signal,
          );
        },
      }),
      ...this.#transcripts.readers,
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
  #deliveryIndex(limit = this.policy.publishrows): DeliveryIndex {
    return new DeliveryIndex(
      this.storage.sql,
      "opcv2_delivery",
      (run) => this.storage.transaction(run),
      limit,
      (children) => this.#rememberRevocations(children),
    );
  }
  #rememberRevocations(children: readonly string[]): void {
    const upsert = this.storage.sql.prepare(
      "INSERT OR IGNORE INTO opcv2_delivery_revoked(child_id) VALUES(?)",
    );
    for (const child of children) upsert.run(child);
  }
  #deliveryPage(
    native: V2NativeDb,
    input: {
      parentID: string;
      after?: string;
      refresh?: boolean;
      witness?: DeliveryWitness;
      retired?: true;
    },
    limit = this.policy.publishrows,
  ): ReaderDeliveryPage {
    const parent = native.db.prepare(
      "SELECT time_updated FROM session_v2 WHERE id=?",
    ).get(ids.decode(input.parentID));
    const index = this.#deliveryIndex(limit);
    const stored = this.storage.sql.prepare(
      "SELECT source FROM opcv2_delivery_scan WHERE parent_id=?",
    ).get(input.parentID);
    if (
      stored && (!parent || input.retired || stored.source !== native.identity)
    ) {
      const { invalidated, done } = index.retireParent(input.parentID);
      return {
        updates: [],
        invalidated,
        ...((!parent || input.retired) && { retiredParent: input.parentID }),
        ...(!done || parent && !input.retired ? { after: "retire" } : {}),
      };
    }
    if (!parent || input.retired) return { updates: [] };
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
      (cursor) => scanDeliveries(native.db, input.parentID, cursor, limit),
    );
  }

  observeDelivery(dirty: DeliveryRequest): void {
    const { sessionID, delivery } = dirty;
    const work = this.#observeDelivery(
      sessionID,
      delivery?.witnesses ?? [],
      delivery?.refresh === true || !delivery,
    );
    this.#deliveryWork.set(sessionID, work);
  }

  #observeDelivery(
    parentID: string,
    witnesses: readonly DeliveryWitness[],
    refresh: boolean,
  ): DeliveryWork {
    const work = this.#deliveryWork.get(parentID) ?? {
      witnesses: new Map(),
      refresh: false,
    };
    for (const witness of witnesses) {
      const key = JSON.stringify([witness.id, witness.call]);
      if (
        work.witnesses.has(key) || work.witnesses.size < this.policy.maxpending
      ) {
        work.witnesses.set(key, witness);
      } else work.refresh = true;
    }
    work.refresh ||= refresh;
    return work;
  }

  async #loadDeliveryObservations(
    limit: number,
    signal: AbortSignal,
  ): Promise<boolean> {
    if (this.#deliveryWork.size) return false;
    const records = await this.#deliveryObservations.pending(limit, signal);
    signal.throwIfAborted();
    const invalid: string[] = [];
    for (const { key, observation } of records) {
      if (!observation) invalid.push(key);
      else this.#queueDeliveryObservation(key, observation);
    }
    await this.#deliveryObservations.retire(invalid, signal);
    return records.length > 0;
  }

  #queueDeliveryObservation(key: string, item: DeliveryObservation): void {
    const work = this.#observeDelivery(
      item.parentID,
      item.witness ? [item.witness] : [],
      !!item.refresh,
    );
    (work.observations ??= []).push(key);
    this.#deliveryWork.set(item.parentID, work);
  }

  async #proveReaderSource(
    cut: ReaderSource,
    signal: AbortSignal,
    sourceChanged: () => void,
  ): Promise<void> {
    try {
      const registration = await this.#io(
        signal,
        () => Deno.readTextFile(this.config.serviceFile),
      );
      this.#check(signal, cut.connection);
      if (
        cut.native !== this.#native || cut.source !== this.#source ||
        registration !== cut.registration || !this.#projects ||
        !cut.native.prove(this.#projects)
      ) throw new Error("V2 reader source changed");
    } catch (error) {
      signal.throwIfAborted();
      sourceChanged();
      throw error;
    }
  }

  async readerDeliveryScan(
    limit: number,
    signal: AbortSignal,
    sourceChanged: () => void,
  ): Promise<{ report?: ReaderReportInput; done: boolean }> {
    const loaded = await this.#loadDeliveryObservations(limit, signal);
    if (!this.#deliveryWork.size) return { done: !loaded };
    let cut = this.#deliverySource;
    if (cut) await this.#proveReaderSource(cut, signal, sourceChanged);
    else {
      const connection = this.#connection;
      const { db, source } = await this.#prepare(signal);
      this.#check(signal, connection);
      // No verified SQL source is not negative evidence. A later wake retries.
      if (!db) return { done: true };
      cut = this.#deliverySource = {
        native: db,
        source,
        connection,
        registration: this.#registration!,
      };
    }
    return await this.#scanDeliveryWork(cut, limit, signal, sourceChanged);
  }

  async #scanDeliveryWork(
    cut: ReaderSource,
    limit: number,
    signal: AbortSignal,
    sourceChanged: () => void,
  ): Promise<{ report?: ReaderReportInput; done: boolean }> {
    const { native } = cut;
    const next = this.#deliveryWork.entries().next();
    if (next.done) return { done: true };
    const [parentID, work] = next.value;
    const witness =
      !work.preferHistory || (!work.refresh && work.after === undefined)
        ? work.witnesses.entries().next().value
        : undefined;
    const refresh = !witness && work.after === undefined && work.refresh;
    const page = this.#deliveryPage(native, {
      parentID,
      retired: work.retired,
      ...(witness ? { witness: witness[1] } : { after: work.after, refresh }),
    }, limit);
    this.#deliveryWork.delete(parentID);
    work.preferHistory = !!witness;
    if (witness) {
      if (page.after === undefined) work.witnesses.delete(witness[0]);
      if (!page.updates.length && !page.invalidated?.length) {
        work.refresh = true;
      }
    } else {
      if (refresh && (page.reset || page.after === undefined)) {
        work.refresh = false;
      }
      work.after = page.after;
    }
    const pending = work.witnesses.size || work.after !== undefined ||
      work.refresh;
    if (pending) {
      this.#deliveryWork.set(parentID, work);
    } else if (work.observations?.length) {
      const affected = [
        ...new Set([
          ...page.updates.map(({ id }) => id),
          ...(page.invalidated ?? []),
        ]),
      ];
      if (affected.length) {
        this.storage.transaction(() => this.#rememberRevocations(affected));
      }
      await this.#deliveryObservations.retire(work.observations, signal);
      await this.#proveReaderSource(cut, signal, sourceChanged);
    }
    return {
      done: this.#deliveryWork.size === 0 && !work.observations?.length,
      report: { sessions: this.#deliveryFacts(native, page) },
    };
  }

  /** Terminal history is a positive, source-proven cut, not a session census. */
  async readerInitialScan(
    limit: number,
    signal: AbortSignal,
    sourceChanged: () => void,
  ): Promise<{ report?: ReaderReportInput; done: boolean }> {
    let cut = this.#terminalScan;
    if (!cut) {
      const connection = this.#connection;
      const { db, source } = await this.#prepare(signal, {
        refresh: true,
        terminals: true,
      });
      this.#check(signal, connection);
      if (!db) {
        if (this.#candidate) {
          throw new OperationFailure(
            "unavailable",
            "native.unavailable",
            undefined,
            { reason: "The native project source could not be confirmed." },
          );
        }
        return { done: true };
      }
      cut = this.#terminalScan = {
        native: db,
        connection,
        registration: this.#registration!,
        source,
        after: "",
        ids: new Set(),
        seen: new Set(),
        ancestors: new Set(),
        parents: new Set(),
        terminalsDone: false,
        indexedAfter: "",
        revokedAfter: "",
      };
      this.#deliverySource = {
        native: db,
        source,
        connection,
        registration: cut.registration,
      };
    }
    const { native } = cut;
    try {
      await this.#proveReaderSource(cut, signal, sourceChanged);
    } catch (error) {
      signal.throwIfAborted();
      this.#terminalScan = undefined;
      throw error;
    }

    let rows: NativeMetadata[];
    if (cut.preferDelivery && !cut.ancestors.size) {
      await this.#loadDeliveryObservations(limit, signal);
      await this.#proveReaderSource(cut, signal, sourceChanged);
    }
    if (cut.preferDelivery && this.#deliveryWork.size && !cut.ancestors.size) {
      cut.preferDelivery = false;
      return {
        ...await this.#scanDeliveryWork(cut, limit, signal, sourceChanged),
        done: false,
      };
    }
    cut.preferDelivery = true;
    if (cut.ancestors.size) {
      const keys: string[] = [];
      for (const id of cut.ancestors) {
        cut.ancestors.delete(id);
        cut.seen.add(id);
        keys.push(id);
        if (keys.length === limit) break;
      }
      rows = native.lookup(keys);
    } else if (cut.terminals) {
      rows = native.lookup(cut.terminals.map(({ id }) => id));
      cut.terminals = undefined;
      return {
        done: false,
        report: { sessions: this.#terminalFacts(native, rows) },
      };
    } else if (!cut.terminalsDone) {
      rows = native.terminals(cut.after, limit);
      for (const row of rows) cut.ids.add(row.id as SessionID);
      cut.after = rows.at(-1)?.id ?? cut.after;
      cut.terminalsDone = rows.length < limit;
    } else {
      const parentID = cut.parents.values().next().value;
      if (!parentID) {
        if (cut.indexedAfter !== undefined) {
          const parents = this.storage.sql.prepare(
            "SELECT parent_id,source FROM opcv2_delivery_scan WHERE parent_id>? ORDER BY parent_id LIMIT ?",
          ).all(cut.indexedAfter, limit);
          for (const row of parents) {
            const parentID = String(row.parent_id);
            if (
              row.source !== native.identity || !native.db.prepare(
                "SELECT 1 FROM session_v2 WHERE id=?",
              ).get(ids.decode(parentID))
            ) {
              this.observeDelivery({
                sessionID: parentID,
                revision: 0,
                reason: "delivery",
              });
            }
          }
          cut.indexedAfter = parents.length === limit
            ? String(parents.at(-1)!.parent_id)
            : undefined;
          if (parents.length) return { done: false };
        }
        if (cut.revokedAfter !== undefined) {
          const revoked = this.storage.sql.prepare(
            "SELECT child_id FROM opcv2_delivery_revoked WHERE child_id>? ORDER BY child_id LIMIT ?",
          ).all(cut.revokedAfter, limit).map(({ child_id }) =>
            String(child_id)
          );
          cut.revokedAfter = revoked.length === limit
            ? revoked.at(-1)
            : undefined;
          if (revoked.length) {
            return {
              done: false,
              report: {
                sessions: this.#deliveryFacts(native, {
                  updates: [],
                  invalidated: revoked,
                }),
              },
            };
          }
        }
        this.#terminalScan = undefined;
        return {
          done: true,
          report: {
            complete: {
              scope: { kind: "terminals" },
              ids: [...cut.ids],
              authority: "current",
            },
          },
        };
      }
      const page = this.#deliveryPage(native, {
        parentID,
        after: cut.deliveryAfter,
      }, limit);
      cut.deliveryAfter = page.after;
      if (page.after === undefined) cut.parents.delete(parentID);
      return {
        done: false,
        report: { sessions: this.#deliveryFacts(native, page) },
      };
    }
    for (const row of rows) cut.seen.add(row.id);
    for (const row of rows) {
      if (!row.parentID) continue;
      if (!cut.seen.has(row.parentID)) cut.ancestors.add(row.parentID);
      if (row.activity?.terminal) cut.parents.add(row.parentID);
    }
    if (rows.length && cut.ancestors.size && !cut.terminals) {
      // Resolve independent ancestor rows before exposing a new terminal child.
      cut.terminals = rows;
      return { done: false };
    }
    return {
      done: false,
      report: { sessions: this.#terminalFacts(native, rows) },
    };
  }

  #deliveryFacts(
    native: V2NativeDb,
    page: ReaderDeliveryPage,
  ) {
    const revoked = new Set(page.invalidated);
    const children = new Set([...page.updates.map(({ id }) => id), ...revoked]);
    return children.size
      ? this.#terminalFacts(
        native,
        native.lookup([...children]),
        revoked,
        page.retiredParent,
      )
      : [];
  }

  #terminalFacts(
    native: V2NativeDb,
    rows: readonly NativeMetadata[],
    revoked = new Set<string>(),
    retired?: string,
  ): SessionFact[] {
    const children = rows.flatMap(({ id, parentID, activity }) =>
      parentID && parentID !== retired && activity?.terminal ? [id] : []
    );
    const targets = Object.fromEntries(
      rows.flatMap(({ id, parentID, activity }) =>
        parentID && parentID !== retired && activity?.runID
          ? [[id, { parentID, runID: activity.runID }]] as const
          : []
      ),
    );
    const delivered = new Map(
      this.#deliveryIndex().facts(
        children,
        targets,
        native.identity,
      ).map((fact) => [fact.id, fact.delivered]),
    );
    return [
      ...rows.map((row) => {
        const proof = delivered.get(row.id);
        const receipt = proof && row.parentID &&
            proof.parentID === row.parentID &&
            proof.terminal === row.activity?.terminal &&
            (!row.activity?.runID || proof.runID === row.activity.runID)
          ? proof
          : undefined;
        const withdraw = revoked.delete(row.id);
        return reportedSession({
          ...row,
          ...(receipt || withdraw
            ? { activity: { ...row.activity, delivered: receipt } }
            : {}),
        });
      }),
      ...[...revoked].map((id): SessionFact => ({
        id: id as SessionID,
        activity: {
          session: id as SessionID,
          state: "idle",
          withdrawn: ["delivered"],
        },
      })),
    ];
  }
  /** Source-proven native IDs shared by the V1 and migrated V2 stores. */
  async upgradeProof(
    wanted: readonly string[],
    signal: AbortSignal,
  ): Promise<string[]> {
    await this.#prepare(signal);
    if (!this.#native) {
      throw new OperationFailure(
        "unavailable",
        "native.unavailable",
        undefined,
        { reason: "The native upgrade source could not be confirmed." },
      );
    }
    const result: string[] = [];
    const keys = [...new Set(wanted)];
    for (let at = 0; at < keys.length; at += this.policy.batch) {
      this.#check(signal);
      result.push(
        ...this.#native.upgrade(keys.slice(at, at + this.policy.batch)),
      );
      await this.#yield(signal);
    }
    return result;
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
      throw new OperationFailure("unavailable", "native.unavailable", error, {
        reason: "The native terminal inventory could not be read.",
      });
    }
  }
  connection(value: number): void {
    if (value < this.#connection) return;
    if (value === this.#connection) return;
    this.#connection = value;
    this.#deliverySource = undefined;
    this.#deliveryWork.clear();
    this.#transcripts.connection(value);
    this.#resetDiscovery();
    this.#lists.reset();
    this.#source = undefined;
    this.#closeCandidate();
  }
  #preparedReaders(readers: NativeReaders): NativeReaders {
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
            { reason: "The native read could not be completed." },
          );
        }
      }]),
    ) as NativeReaders;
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
    options: boolean | { refresh?: boolean; terminals?: boolean } = {},
  ): Promise<PreparedV2> {
    const { refresh = false, terminals = false } = typeof options === "boolean"
      ? { refresh: options }
      : options;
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
  #list(
    input: SessionListInput,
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
  async listSessions(
    input: import("@otk/contract").SessionsListInput,
    signal: AbortSignal,
  ): Promise<import("@otk/contract").SessionsListResult> {
    const page = await this.readers["sessions.list"]!(
      sessionListScope(input),
      signal,
    );
    return sessionListFacts(page);
  }
  async getMessage(
    input: MessagesGetInput,
    signal: AbortSignal,
  ): Promise<MessagesGetResult> {
    ids.decode(input.id);
    const connection = this.#connection;
    if (input.messageID.startsWith("request:")) {
      signal.throwIfAborted();
      const message = await retainedRequestMessage(
        new V2RequestRetention(() => this.readiness.records),
        input.id,
        input.messageID,
      );
      this.#check(signal, connection);
      return message ? { message: nativeMessageFact(message) } : {};
    }
    const prepared = await this.#prepare(signal);
    const result = await this.#transcripts.getMessage(input, signal, {
      client: prepared.client,
      native: prepared.db,
    });
    this.#check(signal, connection);
    if (prepared.source !== this.#source || prepared.db !== this.#native) {
      throw new Error("V2 message repair source changed");
    }
    return result;
  }

  async identities(
    { ids: wanted }: SessionIdentitiesInput,
    signal: AbortSignal,
  ): Promise<SessionIdentitiesResult> {
    const connection = this.#connection,
      { client } = await this.#prepare(signal);
    const items: SessionIdentityFact[] = [], keys = [...new Set(wanted)];
    keys.forEach(ids.decode);
    for (let at = 0; at < keys.length; at += this.policy.batch) {
      this.#check(signal, connection);
      const batch = keys.slice(at, at + this.policy.batch);
      if (this.#native) items.push(...this.#native.identities(batch));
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
            items.push({
              id: key,
              workspace: { kind: "directory", path: row.location.directory },
              ...(row.parentID
                ? { parentID: ids.encode(row.parentID) as SessionID }
                : {}),
            });
          } catch (error) {
            if (!(error instanceof V2MissingSession)) throw error;
          }
        }}
      await this.#yield(signal);
    }
    this.#check(signal, connection);
    return { items };
  }
  /** Commit one bounded metadata page, then publish its new identities once. */
  readonly #pendingCacheForgets = new Set<string>();
  async #flushCacheForgets(signal: AbortSignal): Promise<void> {
    if (
      !this.#pendingCacheForgets.size || !this.readiness.records ||
      !this.#client
    ) {
      return;
    }
    const cache = hydratedFacts(
      this.readiness.records,
      sessionFactsSource(this.#client.service),
    );
    for (const id of [...this.#pendingCacheForgets]) {
      try {
        await cache.forget(id, signal);
        this.#pendingCacheForgets.delete(id);
      } catch (error) {
        signal.throwIfAborted();
        this.storage.diagnostic(id, error);
        break;
      }
    }
  }
  async #remember(
    rows: readonly NativeMetadata[],
    signal: AbortSignal,
    apiFacts: readonly SessionFacts[] = [],
  ): Promise<void> {
    this.#check(signal);
    await this.#flushCacheForgets(signal);
    if (this.readiness.records && this.#client && rows.length) {
      const facts = (this.#native?.facts(rows.map((row) => row.id)) ?? apiFacts)
        .filter((row) => !this.#pendingCacheForgets.has(ids.encode(row.id)));
      if (facts.length) {
        try {
          await hydratedFacts(
            this.readiness.records,
            sessionFactsSource(this.#client.service),
          ).remember(facts, signal);
        } catch (error) {
          signal.throwIfAborted();
          this.storage.diagnostic(undefined, error);
        }
      }
    }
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
  ): Promise<NativeMetadata[]> {
    const connection = this.#connection,
      { client } = await this.#prepare(signal);
    const pending = [...new Set(wanted)],
      seen = new Set<string>(),
      result: NativeMetadata[] = [];
    pending.forEach(ids.decode);
    while (pending.length) {
      this.#check(signal, connection);
      const keys = pending.splice(0, this.policy.batch).filter((id) =>
        !seen.has(id)
      );
      keys.forEach((id) => seen.add(id));
      const rows = this.#native ? this.#native.lookup(keys) : [];
      const facts: SessionFacts[] = [];
      if (!this.#native) {
        for (const key of keys) {
          try {
            const raw = await readSessionActivity(
              client,
              ids.decode(key),
              signal,
              "background",
            );
            facts.push(raw);
            rows.push(metadata(raw));
          } catch (error) {
            if (!(error instanceof V2MissingSession)) {
              throw error;
            }
          }
        }
      }
      this.#check(signal, connection);
      await this.#remember(rows, signal, facts);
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
      { client, db, projects: reported } = await this.#prepare(signal, true);
    const projects = await this.#projectSeeds.read(
      {
        client,
        reported,
        read: db ? (select) => select(db) : undefined,
        identity: "opencode-v2:" + this.config.db,
        batch: this.policy.batch,
        check: () => {
          this.#check(signal, connection);
          if (
            db && (this.#native !== db || db.identity !== db.fileIdentity())
          ) {
            throw new Error("Native project source changed");
          }
        },
        yieldTurn: () => this.#yield(signal),
        diagnostic: (error) => this.storage.diagnostic(undefined, error),
      },
      signal,
      directory,
      publish,
    );
    return { projects };
  }
  readContract(
    request: ReaderReadInput,
    signal: AbortSignal,
  ): Promise<unknown> | undefined {
    if (request.member === "projects.seeds") {
      const { directory } = (request.input ?? {}) as { directory?: string };
      return this.readProjectSeeds(signal, directory).then(
        packProjectSeedsPayload,
      );
    }
    if (request.member === "sessions.facts") {
      const { ids: wanted } = (request.input ?? {}) as {
        ids?: readonly string[];
      };
      return this.readSessionFacts(wanted ?? [], signal);
    }
    if (request.member === "transcript.position") {
      return this.#readTranscriptPosition(
        request.input as NativePositionInput,
        signal,
      );
    }
    if (request.member === "transcript.head") {
      return this.#readTranscriptHead(request.input as NativeHeadInput, signal);
    }
    if (request.member === "transcript.facts") {
      return this.#readTranscriptFacts(
        request.input as {
          input: TranscriptInput;
          raw: TranscriptSessionIdentity;
        },
        signal,
      );
    }
    return undefined;
  }
  async #transcriptSource(signal: AbortSignal) {
    const connection = this.#connection;
    const { client, db } = await this.#prepare(signal);
    this.#check(signal, connection);
    if (!db) return;
    const check = () => {
      this.#check(signal, connection);
      if (this.#native !== db || db.identity !== db.fileIdentity()) {
        throw new Error("V2 native transcript source changed");
      }
    };
    const sql = db.db;
    function readSQL<T>(read: (sql: V2NativeDb["db"]) => T): T {
      check();
      try {
        return read(sql);
      } finally {
        check();
      }
    }
    return {
      client,
      readSQL,
      check,
      source:
        `sql:${db.identity}:${client.service.endpoint.url}:${client.service.pid}`,
      yieldRead: () => this.#yield(signal, connection),
    };
  }
  async #readTranscriptPosition(
    input: NativePositionInput,
    signal: AbortSignal,
  ) {
    const source = await this.#transcriptSource(signal);
    if (!source) return { native: false };
    const sessionID = ids.decode(input.sessionID);
    const seq = source.readSQL((sql) =>
      queryNativeTranscriptPosition(sql, { ...input, sessionID })
    );
    return { native: true, seq };
  }
  async #readTranscriptHead(input: NativeHeadInput, signal: AbortSignal) {
    const source = await this.#transcriptSource(signal);
    if (!source) return { native: false, head: null };
    const sessionID = ids.decode(input.sessionID);
    const head = source.readSQL((sql) =>
      queryNativeTranscriptHead(sql, { ...input, sessionID })
    );
    return { native: true, head };
  }
  async #readTranscriptFacts(
    { input, raw }: { input: TranscriptInput; raw: TranscriptSessionIdentity },
    signal: AbortSignal,
  ) {
    const source = await this.#transcriptSource(signal);
    if (!source || ids.decode(input.sessionID) !== raw.id) {
      return { native: false };
    }
    const proven = source.readSQL((sql) => {
      try {
        proveTranscriptSession(sql, raw);
        return true;
      } catch {
        return false;
      }
    });
    if (!proven) return { native: false };
    const reads = new TranscriptReads(
      new Messages(() => source.client),
      () => undefined,
      source.yieldRead,
      () => source.source,
    );
    const facts = await readSqlTranscriptFacts(
      reads,
      source.readSQL,
      input,
      raw,
      signal,
    );
    source.check();
    return facts ? { native: true, facts } : { native: false };
  }
  async readProjectSeeds(
    signal: AbortSignal,
    directory?: string,
  ): Promise<LocalProjectsResult> {
    const { projects } = await this.projects(signal, undefined, directory);
    return {
      ...reportedProjects(projects),
      observed: observedProjectFacts(projects),
    };
  }
  async readSessionFacts(
    wanted: readonly string[],
    signal: AbortSignal,
  ): Promise<WorkerSessionFactsBatch> {
    const connection = this.#connection;
    const { db } = await this.#prepare(signal);
    this.#check(signal, connection);
    if (!db) return { native: false, items: [] };
    const pending = [...new Set(wanted)];
    pending.forEach(ids.decode);
    const seen = new Set<string>();
    const items: SessionFacts[] = [];
    while (pending.length) {
      this.#check(signal, connection);
      if (this.#native !== db || db.identity !== db.fileIdentity()) {
        throw new Error("Native session source changed");
      }
      const keys = pending.splice(0, this.policy.batch).filter((id) =>
        !seen.has(id)
      );
      if (!keys.length) continue;
      for (const id of keys) seen.add(id);
      const rows = db.facts(keys);
      for (const row of rows) {
        items.push(row);
        if (row.parentID) {
          const parent = ids.encode(row.parentID);
          if (!seen.has(parent)) pending.push(parent);
        }
      }
      if (pending.length) await this.#yield(signal, connection);
    }
    this.#check(signal, connection);
    return { native: true, items };
  }
  catalog(
    signal: AbortSignal,
  ): Promise<{ entries: NativeMetadata[]; authoritative: boolean }> {
    this.#check(signal);
    return Promise.resolve({ entries: [], authoritative: false });
  }
  async discover(
    signal: AbortSignal,
    items = this.policy.batch,
    sourceChanged?: () => void,
  ): Promise<{ entries: NativeMetadata[]; complete: boolean }> {
    this.#check(signal);
    if (!this.#activeDirectories.size) return { entries: [], complete: true };
    const connection = this.#connection,
      { client } = await this.#prepare(signal);
    const revision = this.#discoveryRevision;
    if (this.#discoveryComplete) return { entries: [], complete: true };
    const directories = [...this.#activeDirectories],
      limit = Math.min(200, items);
    let rows: NativeMetadata[],
      apiFacts: readonly SessionFacts[] = [],
      complete: boolean,
      nextCursor: string | undefined;
    if (this.#native) {
      if (this.#native.fileIdentity() !== this.#native.identity) {
        sourceChanged?.();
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
      apiFacts = page.data.filter((row) =>
        this.#activeDirectories.has(row.location.directory)
      );
      rows = apiFacts.map(metadata);
      complete = !next;
      nextCursor = next;
    }
    this.#check(signal, connection);
    if (revision !== this.#discoveryRevision) {
      return { entries: [], complete: false };
    }
    await this.#remember(rows, signal, apiFacts);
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
  /** Hands over every argument, so none can be dropped on the way. */
  invalidate(
    ...change: Parameters<OpencodeV2TranscriptDigestSink["invalidate"]>
  ): void {
    this.#lists.invalidate();
    this.#transcripts.invalidate(...change);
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
    boundary?: DigestBoundary,
    foreground?: boolean,
  ): Promise<NativeTranscriptMetadata> {
    return this.#transcripts.transcriptMetadata(
      id,
      turns,
      signal,
      cutoff,
      boundary,
      foreground,
    );
  }
  async deleted(
    connection: number,
    id: string,
    revision: number,
    metadata?: NativeMetadata,
  ): Promise<void> {
    if (connection === this.#connection) {
      this.#deliveryWork.set(id, {
        witnesses: new Map(),
        refresh: true,
        retired: true,
      });
      this.storage.transaction(() => {
        this.storage.sql.prepare("DELETE FROM opcv2_delivery WHERE child_id=?")
          .run(id);
        this.storage.sql.prepare(
          "DELETE FROM opcv2_delivery_revoked WHERE child_id=?",
        ).run(id);
      });
    }
    await this.#transcripts.deleted(connection, id, revision, metadata);
    if (
      connection === this.#connection && this.#client && this.readiness.records
    ) {
      this.#pendingCacheForgets.add(id);
      try {
        await hydratedFacts(
          this.readiness.records,
          sessionFactsSource(this.#client.service),
        ).forget(id, this.#lifetime.signal);
        this.#pendingCacheForgets.delete(id);
      } catch (error) {
        if (!this.#lifetime.signal.aborted) {
          this.storage.diagnostic(id, error);
        }
      }
    }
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
  /** Highest native message seq the marks below were taken with. */
  head_seq: number | null;
  /** Native event_sequence the digest reflects; NULL is unknown. */
  event_seq: number | null;
}
/** Selected by the application's one worker: no serving-isolate SQLite owner. */
export class OpencodeV2TranscriptDigestSink {
  readonly #images: DigestImages;
  readonly identity = "opencode-v2-server";
  readonly readers: NativeReaders;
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
    };
  }
  async getMessage(
    { id, messageID }: MessagesGetInput,
    signal: AbortSignal,
    prepared: Awaited<ReturnType<V2DigestSource["prepare"]>>,
  ): Promise<MessagesGetResult> {
    let sql: DatabaseSync | undefined;
    const reads = new TranscriptReads(
      new Messages(() => prepared.client),
      () => sql,
      this.transcript.yieldRead,
    );
    try {
      const message = await reads.readRepair(
        id,
        messageID,
        signal,
        async () => {
          // Prove the keyed scalar source and fetch the current revert cutoff
          // only after acquiring a body. Do not run session/collection reads on
          // a proven keyed miss.
          const raw = await this.#ensure(id, signal, false, prepared);
          sql = this.#native;
          return raw.revert?.messageID;
        },
      );
      return message ? { message: nativeMessageFact(message) } : {};
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof V2MissingSession) {
        const facts = {
          ...error.facts,
          sessionAbsent: true as const,
        };
        throw new OperationFailure("rejected", error.code, error, facts);
      }
      throw error;
    }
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
    repair?: Awaited<ReturnType<V2DigestSource["prepare"]>>,
    foreground = false,
  ): Promise<NativeSession> {
    if (this.#closed) throw new Error("V2 transcript digest is stopped");
    const connection = this.#connection;
    const { client, native } = repair ?? await this.source.prepare(signal);
    const version = native?.dataVersion();
    const cached = this.#sessionProofs.get(id);
    if (
      !repair && native && cached?.native === native &&
      cached.version === version
    ) {
      this.source.check(signal);
      if (connection !== this.#connection) {
        throw new Error("V2 transcript source changed");
      }
      this.#client = client;
      this.#provenNative = native;
      this.#source = scanSource(native, this.#connection);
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
      proveTranscriptSession(native.db, raw);
      this.#provenNative = native;
      this.#source = scanSource(native, this.#connection);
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
      // Header/body reads still require the exact data-version proof above.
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
  ): Promise<NativeMetadata[]> {
    const rows: NativeMetadata[] = [];
    for (const id of new Set(keys)) {
      const raw = await this.#ensure(id, signal), entry = metadata(raw);
      this.#seed(entry);
      rows.push(entry);
      await this.#yield(signal);
    }
    return rows;
  }
  #seed(entry: NativeMetadata): void {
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
  ): Promise<{ entries: NativeMetadata[]; authoritative: boolean }> {
    return Promise.resolve({ entries: [], authoritative: false });
  }
  projects(
    _signal: AbortSignal,
    _publish?: (
      rows: ProjectSeed[],
    ) => Promise<void>,
    _directory?: string,
  ): Promise<{ projects: ProjectSeed[] }> {
    return Promise.resolve({ projects: [] });
  }
  discover(
    _signal: AbortSignal,
  ): Promise<{ entries: NativeMetadata[]; complete: boolean }> {
    return Promise.resolve({ entries: [], complete: true });
  }
  discoveryProject(_directory: string, _active: boolean): void {}
  /** A complete scan is pending only when its domain changed or, with native
   * sequences, the session's durable sequence moved past its mark. */
  pending(id: string): boolean {
    const scan = this.#scan(id);
    if (!scan?.complete) return true;
    const native = this.source.native();
    return !scanUpToDate(scan, {
      source: native && scanSource(native, this.#connection),
      connection: this.#connection,
      nativeSeq: native && scan.source?.startsWith("sql:")
        ? this.#nativeSeq(native, id)
        : undefined,
    });
  }
  #nativeSeq(native: V2NativeDb, id: string): number | undefined {
    if (!native.eventSequences) return;
    const key = ids.decode(id);
    return native.eventSequence([key]).get(key);
  }
  #scan(id: string): Scan | undefined {
    return this.storage.sql.prepare(
      "SELECT generation,revision,complete,exhausted,source,after_seq,api_cursor,targeted,target_offset,head_seq,event_seq FROM opcv2_transcript_scan WHERE session_id=?",
    ).get(id) as unknown as Scan | undefined;
  }
  /** Keys (or event coverage) target an exhausted scan. Without keys an
   * exhausted SQL scan keeps its cursor and marks and reconciles at its next
   * step; anything else restarts the scan. */
  invalidate(
    id: string,
    revision = 0,
    messages?: readonly string[],
    sequence?: SequenceCoverage,
  ): void {
    const scan = this.#scan(id);
    const next = Math.max(revision, (scan?.revision ?? 0) + 1);
    this.#sessionProofs.delete(id);
    const keyed = !!messages && (messages.length > 0 || !!sequence);
    if (keyed && scan?.exhausted) {
      this.storage.sql.prepare(
        "UPDATE opcv2_transcript_scan SET revision=?,complete=0,targeted=1,target_offset=0 WHERE session_id=?",
      ).run(next, id);
      return;
    }
    if (!keyed && scan?.exhausted && reconcilableDomain(scan.source)) {
      this.storage.sql.prepare(
        "UPDATE opcv2_transcript_scan SET revision=?,complete=0 WHERE session_id=?",
      ).run(next, id);
      return;
    }
    this.storage.sql.prepare(
      "INSERT INTO opcv2_transcript_scan(session_id,revision) VALUES (?,?) ON CONFLICT(session_id) DO UPDATE SET revision=excluded.revision,complete=0,exhausted=0,source=NULL,after_seq=NULL,api_cursor=NULL,targeted=0,target_offset=0,head_seq=NULL,event_seq=NULL",
    ).run(id, next);
  }
  /** Native rows past the head mark plus replies the digest holds open. */
  #tailKeys(id: string, headSeq: number | null): string[] | undefined {
    const native = this.#native;
    if (!native) return;
    const fresh = native.prepare(
      "SELECT id FROM session_message WHERE session_id=? AND seq>? ORDER BY seq LIMIT ?",
    ).all(ids.decode(id), headSeq ?? -1, SCAN_ROWS).map((row) =>
      String(row.id)
    );
    const open = this.storage.sql.prepare(
      "SELECT message_id FROM opcv2_transcript_header WHERE session_id=? AND type='assistant' AND json_extract(scalar,'$.completed') IS NULL LIMIT ?",
    ).all(id, SCAN_ROWS).map((row) => String(row.message_id));
    if (fresh.length >= SCAN_ROWS || open.length >= SCAN_ROWS) return;
    return [...new Set([...fresh, ...open])];
  }
  /** Keys that bring an exhausted scan from its marks to `nativeSeq`, or
   * undefined when only a rewind can (unknown marks, gaps, unmapped events). */
  #reconcileKeys(
    id: string,
    scan: Scan,
    nativeSeq: number,
  ): string[] | undefined {
    const native = this.source.native();
    const route = reconcileRoute(scan.event_seq, nativeSeq);
    if (!native || route === "rewind") return;
    const keys = new Set<string>();
    if (route === "events") {
      const after = scan.event_seq!;
      if (!native.eventLog || nativeSeq - after > SCAN_ROWS) return;
      const effects = foldEventTail(
        native.eventTail(ids.decode(id), after, nativeSeq - after),
        after,
        nativeSeq,
      );
      if (!effects) return;
      for (const key of effects.ids) keys.add(key);
      for (const to of effects.reverts) {
        const removed = this.#revertKeys(id, to);
        if (!removed) return;
        for (const key of removed) keys.add(key);
      }
    }
    const tail = this.#tailKeys(id, scan.head_seq);
    if (!tail) return;
    for (const key of tail) keys.add(key);
    return keys.size < SCAN_ROWS ? [...keys] : undefined;
  }
  /** Digested messages from a committed revert's boundary onward. */
  #revertKeys(id: string, to: string): string[] | undefined {
    const boundary = this.storage.sql.prepare(
      "SELECT seq FROM opcv2_transcript_header WHERE session_id=? AND message_id=?",
    ).get(id, to);
    if (!boundary) return;
    const keys = this.storage.sql.prepare(
      "SELECT message_id FROM opcv2_transcript_header WHERE session_id=? AND seq>=? ORDER BY seq LIMIT ?",
    ).all(id, Number(boundary.seq), SCAN_ROWS).map((row) =>
      String(row.message_id)
    );
    return keys.length < SCAN_ROWS ? keys : undefined;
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
  async #commit(entry: NativeMetadata, delta: DigestDelta): Promise<void> {
    this.storage.transaction(() => this.storage.write(entry, delta));
    await this.storage.publish({
      sessionID: entry.id,
      revision: delta.summary.revision,
      delta,
      metadata: entry,
    });
  }
  async #commitHelper(
    entry: NativeMetadata,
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
    // The native durable sequence is read before the session and any row, so
    // the marks never claim a change those reads could have missed.
    const sampled = this.source.native() ??
      (await this.source.prepare(signal)).native;
    const sampledSeq = sampled && this.#nativeSeq(sampled, job.sessionID);
    const raw = await this.#ensure(job.sessionID, signal),
      entry = metadata(raw),
      source = this.#source;
    if (connection !== this.#connection) return "reconcile";
    // The durable scan is the fence; scan creation/reset joins the step's one
    // transaction instead of committing before native reads.
    const stored = this.#scan(job.sessionID);
    let scan: Scan | undefined = stored, persist = false;
    const proven = this.#native ? this.source.native() : undefined;
    // A sample of a replaced database says nothing about this one.
    if (proven && proven !== sampled) return "reconcile";
    const nativeSeq = proven && sampledSeq;
    // An exhausted SQL scan in its domain catches up from its marks: lost fine
    // keys, untargeted invalidation and a moved native sequence all reconcile
    // instead of rewinding when the marks prove which messages changed.
    const reconcile = !!scan && nativeSeq !== undefined && !!scan.exhausted &&
      sameScanDomain(scan.source, source) &&
      (scan.complete
        ? !scanUpToDate(scan, { source, connection, nativeSeq })
        : !scan.targeted || !job.messages);
    let caughtUp = reconcile
      ? this.#reconcileKeys(job.sessionID, scan!, nativeSeq!)
      : undefined;
    if (reconcile && !caughtUp) {
      this.#sessionProofs.delete(job.sessionID);
      scan = { ...scan!, source: null };
    }
    // Fine keys belong to the admitted job, not durable authority. Coalescing or
    // restart can retire them; an exhausted cursor cannot then certify refresh.
    // Selected replacement requires SQL, never an unrelated opaque API page.
    if (
      !reconcile && scan?.targeted && (!job.messages || !this.#native)
    ) {
      this.#sessionProofs.delete(job.sessionID);
      scan = { ...scan, revision: scan.revision + 1, source: null };
    }
    if (!scan || !sameScanDomain(scan.source, source)) {
      caughtUp = undefined;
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
        head_seq: null,
        event_seq: nativeSeq ?? null,
      };
      persist = true;
    }
    if (scan.complete && !caughtUp) return;
    const admitted = caughtUp
      ? { ...scan, targeted: 1, target_offset: 0 }
      : { ...scan };
    const keyed = caughtUp ??
      (scan.targeted && job.messages ? job.messages : undefined);
    const selected = caughtUp ?? keyed?.slice(
      scan.target_offset,
      scan.target_offset + Math.min(budget.rows, SCAN_ROWS),
    );
    // A keyed job that finishes its list certifies its event coverage, after
    // also re-reading rows past the head mark and replies held open.
    let advance = !caughtUp && selected &&
        scan.target_offset + selected.length >= keyed!.length
      ? coverageAdvance(scan.event_seq, job.sequence)
      : caughtUp
      ? nativeSeq
      : undefined;
    let replaced = selected;
    if (advance !== undefined && !caughtUp) {
      const tail = this.#tailKeys(job.sessionID, scan.head_seq);
      const joined = tail && [...new Set([...selected!, ...tail])];
      if (joined && joined.length < SCAN_ROWS) replaced = joined;
      else advance = undefined;
    }
    let rows = scan.exhausted && !replaced?.length
        ? []
        : this.transcript.sqlHeaders(
          job.sessionID,
          scan.after_seq ?? undefined,
          replaced ? SCAN_ROWS : Math.min(budget.rows, SCAN_ROWS),
          replaced,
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
        ([
          "after_seq",
          "api_cursor",
          "targeted",
          "target_offset",
          "head_seq",
          "event_seq",
        ] as const)
          .some((key) => current?.[key] !== stored?.[key]) ||
        this.storage.read(job.sessionID)?.deleted
      ) return undefined;
      if (persist) {
        this.storage.sql.prepare(
          "INSERT INTO opcv2_transcript_scan(session_id,generation,source,revision,event_seq) VALUES (?,?,?,?,?) ON CONFLICT(session_id) DO UPDATE SET generation=excluded.generation,source=excluded.source,revision=excluded.revision,after_seq=NULL,api_cursor=NULL,complete=0,exhausted=0,targeted=0,target_offset=0,head_seq=NULL,event_seq=excluded.event_seq",
        ).run(
          job.sessionID,
          admitted.generation,
          source,
          admitted.revision,
          admitted.event_seq,
        );
      }
      const result = this.#apply(
        caughtUp ? { ...job, messages: caughtUp } : job,
        budget,
        raw,
        entry,
        source,
        admitted,
        rows!,
        replaced,
        next,
        native,
        selected?.length,
      );
      this.#mark(job.sessionID, rows!, !!selected, advance, !!caughtUp);
      return result;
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
  /** Durable marks join the step's transaction. A generation raises its head
   * mark; a certified keyed or reconcile step also moves the event mark. */
  #mark(
    id: string,
    rows: readonly ScalarMessage[],
    keyed: boolean,
    advance: number | undefined,
    reconciled: boolean,
  ): void {
    if (!this.#native || (keyed && advance === undefined)) return;
    const head = rows.reduce((max, row) => Math.max(max, row.seq), -1);
    this.storage.sql.prepare(
      "UPDATE opcv2_transcript_scan SET head_seq=max(coalesce(head_seq,-1),?),event_seq=coalesce(?,event_seq) WHERE session_id=?",
    ).run(head, advance ?? null, id);
    if (reconciled) {
      this.storage.sql.prepare(
        "UPDATE opcv2_transcript_scan SET targeted=0,target_offset=0 WHERE session_id=?",
      ).run(id);
    }
  }
  /** One synchronous step body inside the caller's transaction. */
  #apply(
    job: DigestJob,
    budget: DigestBudget,
    raw: NativeSession,
    entry: NativeMetadata,
    source: string,
    scan: Scan,
    rows: ScalarMessage[],
    selected: string[] | undefined,
    next: string | undefined,
    native: boolean,
    consumed = selected?.length ?? 0,
  ): { delta: DigestDelta; revision: number; finished: boolean } {
    const admitted = scan;
    let complete = selected
      ? scan.target_offset + consumed >= job.messages!.length
      : !!scan.exhausted ||
        (native ? rows.length < Math.min(budget.rows, SCAN_ROWS) : !next);
    const turns = new Set<string>();
    const boundaryTurn = (seq: number) => {
      const row = this.storage.sql.prepare(
        "SELECT coalesce(turn_id,message_id) AS turn FROM opcv2_transcript_header WHERE session_id=? AND seq<? AND (turn_id IS NOT NULL OR type='user' OR (type='synthetic' AND json_extract(scalar,'$.syntheticSource') IN ('subagent','shell'))) ORDER BY seq DESC LIMIT 1",
      ).get(job.sessionID, seq);
      if (row?.turn) turns.add(String(row.turn));
    };
    const put = this.storage.sql.prepare(
      "INSERT INTO opcv2_transcript_header(session_id,message_id,seq,type,turn_id,scalar,generation) VALUES (?,?,?,?,?,?,?) ON CONFLICT(session_id,message_id) DO UPDATE SET seq=excluded.seq,type=excluded.type,turn_id=excluded.turn_id,scalar=excluded.scalar,generation=excluded.generation",
    );
    if (selected) {
      for (
        const old of this.storage.sql.prepare(
          "SELECT turn_id,type,seq,scalar FROM opcv2_transcript_header WHERE session_id=? AND message_id IN (SELECT value FROM json_each(?))",
        ).all(job.sessionID, JSON.stringify(selected))
      ) {
        if (old.turn_id) turns.add(String(old.turn_id));
        if (
          old.type === "idle" ||
          isTurnAnchorMessage({
            type: String(old.type),
            syntheticSource: parseScalarSyntheticSource(old.scalar),
          })
        ) {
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
        if (row.type === "idle" || isTurnAnchorMessage(row)) {
          boundaryTurn(row.seq);
        }
      }
    }
    if (!native) {
      for (const row of rows) {
        if (!isTurnAnchorMessage(row)) continue;
        // Descending acquisition discovers each turn anchor after its calls.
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
      ).run(scan.target_offset + consumed, job.sessionID);
    } else {this.storage.sql.prepare(
        "UPDATE opcv2_transcript_scan SET after_seq=?,api_cursor=?,complete=?,exhausted=? WHERE session_id=?",
      ).run(
        rows.at(-1)?.seq ?? scan.after_seq,
        next ?? null,
        0,
        complete ? 1 : 0,
        job.sessionID,
      );}
    // A scan never completes over headers of an older generation, whichever
    // step finishes it: keyed and reconcile steps can interrupt this sweep.
    if (complete) {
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
      ? parseJson(String(latest.scalar)) as ScalarMessage
      : undefined;
    const coveredTurns = complete
      ? this.storage.sql.prepare(
        "SELECT turn_id FROM opcv2_pending_turn WHERE session_id=? ORDER BY turn_id LIMIT ?",
      ).all(job.sessionID, budget.rows).map((row) => String(row.turn_id))
      : scan.targeted
      ? []
      : this.storage.sql.prepare(
        "SELECT p.turn_id FROM opcv2_pending_turn p WHERE p.session_id=? AND EXISTS(SELECT 1 FROM opcv2_transcript_header u WHERE u.session_id=p.session_id AND u.message_id=p.turn_id AND (u.type='user' OR (u.type='synthetic' AND json_extract(u.scalar,'$.syntheticSource') IN ('subagent','shell'))) AND u.generation=?) AND NOT EXISTS(SELECT 1 FROM opcv2_transcript_header a WHERE a.session_id=p.session_id AND a.turn_id=p.turn_id AND a.generation<>?) ORDER BY p.turn_id LIMIT ?",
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
      "SELECT 1 FROM opcv2_transcript_header t WHERE t.session_id=? AND t.generation=? AND t.type='idle' AND t.seq>(SELECT max(seq) FROM opcv2_transcript_header WHERE session_id=? AND turn_id=?) AND NOT EXISTS(SELECT 1 FROM opcv2_transcript_header u WHERE u.session_id=t.session_id AND (u.type='user' OR (u.type='synthetic' AND json_extract(u.scalar,'$.syntheticSource') IN ('subagent','shell'))) AND u.seq<t.seq AND u.seq>(SELECT max(seq) FROM opcv2_transcript_header WHERE session_id=? AND turn_id=?)) LIMIT 1",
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
          const evidence = parseJson<TurnTimingEvidence>(String(value.timing));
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
    turn: string,
  ): Promise<ScalarMessage[]> {
    const values: ScalarMessage[] = [];
    let after = -Number.MAX_SAFE_INTEGER;
    for (;;) {
      signal.throwIfAborted();
      const rows = this.storage.sql.prepare(
        "SELECT seq,scalar FROM opcv2_transcript_header WHERE session_id=? AND seq>? AND turn_id=? ORDER BY seq LIMIT ?",
      ).all(id, after, turn, this.policy.batch);
      for (const r of rows) values.push(parseJson(String(r.scalar)));
      if (rows.length < this.policy.batch) break;
      after = Number(rows.at(-1)!.seq);
      await this.#yield(signal);
    }
    return values;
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
    const settled = this.#turnTerminal(id, turnID);
    const rows = await this.#stored(id, signal, turnID);
    const calls = collectNativeUsageCalls(rows, turnID, settled);
    const labels = this.transcript.tools(id, calls.map((call) => call.id));
    attachNativeUsageTools(calls, labels ?? []);
    return {
      sessionID: id,
      turnID,
      revision: this.storage.read(id)?.summary.revision ?? 0,
      aggregation: "reported",
      summary: this.#coveredTurn(id, turnID).value,
      calls,
    };
  }
  async readTranscriptFacts(
    input: import("./transcript-reads.ts").TranscriptInput,
    signal: AbortSignal,
  ): Promise<import("./transcript-reads.ts").TranscriptFacts> {
    await this.#ensure(
      input.sessionID,
      signal,
      false,
      undefined,
      input.foreground,
    );
    const facts = await this.transcript.facts(input, signal);
    signal.throwIfAborted();
    return facts;
  }
  async transcriptMetadata(
    id: string,
    turns: readonly string[],
    signal: AbortSignal,
    cutoff?: string,
    boundary?: DigestBoundary,
    foreground = false,
  ): Promise<NativeTranscriptMetadata> {
    await this.#ensure(id, signal, false, undefined, foreground);
    // Native facts certify the requested page. The rebuildable usage scan's
    // publication credits and lifetime belong to the digest scheduler, not
    // to the read that owns the transcript cursor.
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
      tool = last ? record(parseJson(String(last.current))) : undefined;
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
    entry?: NativeMetadata,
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
