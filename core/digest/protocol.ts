// SPDX-License-Identifier: LGPL-3.0-only
import type { DigestPolicy, DigestScope, DirtySession } from "@otk/harness";
import type {
  DigestDelta,
  SessionMetadata,
  TurnUsageSnapshot,
} from "@otk/protocol";
import type { DigestNativeConfig } from "./providers.ts";
import type { TranscriptMetadata } from "@otk/harness";
import type { ProviderReadKinds, ProviderReadOptions } from "@otk/harness";
import type { PublicFailure } from "@otk/protocol";
import type { DeliveryReceiptFact } from "@otk/contract";

/** Missing key retains evidence; null is a named A10 withdrawal. */
export type ReaderDeliveries = Record<string, {
  receipt: DeliveryReceiptFact | null;
  existingOnly?: true;
}>;
export type ProviderReadCommand = {
  [K in keyof ProviderReadKinds]: {
    t: "read";
    owner: string;
    kind: K;
    input: ProviderReadKinds[K]["input"];
    priority: ProviderReadOptions["priority"];
    optional?: boolean;
    promotable?: boolean;
    catalog?: true;
    reportAdmission?: true;
  };
}[keyof ProviderReadKinds];
export type ProviderReadResult = {
  [K in keyof ProviderReadKinds]: {
    t: "read.result";
    kind: K;
    part: number;
    last: boolean;
    value: ProviderReadKinds[K]["chunk"];
    replyCredit?: true;
  };
}[keyof ProviderReadKinds];
export interface DigestPressure {
  queued: number;
  active: number;
  sliceMs: number;
  nativeReads?: Record<string, number>;
  nativeActive?: number;
  publicationWaiting?: number;
  heldCredits?: number;
  sliceReads?: Record<string, number>;
  headerRows?: { limit: number; rows: number }[];
}
export interface DigestWorkerValue {
  sessionID: string;
  revision: number;
  part: number;
  last: boolean;
  snapshot?: true;
  delta: DigestDelta;
}
export type ToWorker =
  & { run: string; id: number }
  & (
    | {
      t: "start";
      instance?: string;
      provider: string;
      generation?: number;
      managedReader?: true;
      readerMembers?: readonly string[];
      statePath: string;
      native: DigestNativeConfig;
      policy: DigestPolicy;
      since: number;
      connection?: number;
      diagnostics?: boolean;
      storageRecovery?: true;
    }
    | { t: "catalog"; connection: number }
    | { t: "reader.connecting"; connection: number }
    | { t: "reader.ready" }
    | { t: "reader.disconnected" }
    | { t: "reader.storage.changed" }
    | { t: "retained.list"; input: import("@otk/protocol").SessionListInput }
    | { t: "projects"; connection: number; directory?: string }
    | {
      t: "projects.evidence";
      input: import("@otk/harness").ProjectEvidenceRequest;
    }
    | { t: "hydrate"; sessions: string[]; retained?: boolean; turns?: boolean }
    | ProviderReadCommand
    | { t: "read.cancel" }
    | { t: "read.promote" }
    | { t: "dirty"; connection: number; sessions: DirtySession[] }
    | {
      t: "deleted";
      connection: number;
      sessions: {
        sessionID: string;
        revision: number;
        metadata?: SessionMetadata;
      }[];
    }
    | (DigestScope & {
      t: "scope";
      owner: string;
      released?: boolean;
    })
    | { t: "interactive"; owner: string; active: boolean }
    | { t: "requested"; elapsed: number }
    | { t: "detail"; sessionID: string; turnID: string }
    | {
      t: "transcript";
      sessionID: string;
      turns: string[];
      cutoff?: string;
      foreground?: boolean;
    }
    | {
      t: "transcript.coverage";
      sessionID: string;
      connection: number;
      priority: "attention" | "background";
      boundary?: import("@otk/harness").DigestBoundary;
    }
    | { t: "discovery.project"; directory: string; active: boolean }
    | {
      t: "deleteIntent";
      sessionID: string;
      intent: string;
      phase: "begin" | "confirmed" | "failed";
      connection: number;
    }
    | { t: "credit"; publications: number; workms?: number }
    | { t: "read.credit"; workms?: number }
    | { t: "cancel"; request: number }
    | { t: "native.acquire"; lane: import("@otk/harness").NativeReadLane }
    | { t: "native.release"; request: number }
    | { t: "stop" }
  );
export type FromWorker =
  & { run: string; id: number }
  & (
    | { t: "accepted" }
    | { t: "reader.changed" }
    | { t: "reader.initial.complete"; connection: number }
    | {
      t: "projects";
      projects: import("@otk/harness").ProjectSeed[];
      hints?: string[];
      part: number;
      last: boolean;
    }
    | { t: "native.granted" }
    | { t: "read.admitted" }
    | {
      t: "projects.evidence";
      evidence: import("@otk/harness").ProjectEvidence;
    }
    | ProviderReadResult
    | {
      t: "read.failure";
      outcome: "rejected" | "unavailable";
      failure: PublicFailure;
    }
    | { t: "transcript"; sessionID: string; metadata: TranscriptMetadata }
    | {
      t: "catalog";
      connection: number;
      entries: SessionMetadata[];
      part: number;
      last: boolean;
      authoritative: boolean;
      terminalInventory?: true;
      readerDeliveries?: ReaderDeliveries;
      hints?: string[];
    }
    | ({ t: "digest" } & DigestWorkerValue)
    | { t: "digests"; values: DigestWorkerValue[] }
    | { t: "progress"; values: import("@otk/protocol").ProgressFacts[] }
    | { t: "storage"; state: import("@otk/store").StorageStatus }
    | {
      t: "detail";
      sessionID: string;
      part: number;
      last: boolean;
      turnID: string;
      revision: number;
      summary?: TurnUsageSnapshot["summary"];
      aggregation?: TurnUsageSnapshot["aggregation"];
      calls: TurnUsageSnapshot["calls"];
    }
    | { t: "retained.list"; items: SessionMetadata[] }
    | ({ t: "pressure" } & DigestPressure)
    | {
      t: "error";
      scope: "session" | "worker";
      sessionID?: string;
      message: string;
    }
    | { t: "stopped"; error?: string }
  );
