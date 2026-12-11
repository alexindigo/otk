// SPDX-License-Identifier: LGPL-3.0-only
import type { SessionIdentity } from "./types.ts";
import type { SessionMetadata } from "@otk/protocol";
import type { HistoryReadKinds } from "./history-reads.ts";
import type { ImageReadKinds } from "./image-reads.ts";
import type { ClockReadKinds } from "./clock-reads.ts";
import type { SessionListReadKinds } from "./session-lists.ts";
import type { SessionMetadataReadKinds } from "./session-metadata.ts";
import type {
  AgentReadKinds,
  CommandReadKinds,
  ConfigReadKinds,
  FileReadKinds,
  ModelReadKinds,
  ProjectReadKinds,
  QuestionReadKinds,
  ResourceReadKinds,
  SkillReadKinds,
} from "./catalog-reads.ts";
type IdentityWitness = SessionIdentity & { metadata?: SessionMetadata };

export interface IdentityReadKinds {
  "identity.batch": {
    input: { ids: string[]; persistedFirst?: true; destination?: boolean };
    result: IdentityWitness[];
    chunk: IdentityWitness[];
  };
}
/** Feature contributions share the digest sink's executor and volatile transport. */
export interface ProviderReadKinds
  extends
    IdentityReadKinds,
    SessionListReadKinds,
    SessionMetadataReadKinds,
    HistoryReadKinds,
    ImageReadKinds,
    ClockReadKinds,
    AgentReadKinds,
    CommandReadKinds,
    SkillReadKinds,
    ModelReadKinds,
    ResourceReadKinds,
    FileReadKinds,
    QuestionReadKinds,
    ConfigReadKinds,
    ProjectReadKinds {
  /** Bounded native terminal metadata, independent of body/list/digest demand. */
  "supervision.terminals": {
    input: { after: string };
    result: import("@otk/protocol").SessionMetadata[];
    chunk: import("@otk/protocol").SessionMetadata[];
  };
  /** Exact keys, same positive terminal evidence and source proof as the scan. */
  "supervision.terminalsByID": {
    input: { ids: string[] };
    result: import("@otk/protocol").SessionMetadata[];
    chunk: import("@otk/protocol").SessionMetadata[];
  };
  "supervision.deliveries": {
    input: {
      parentID: string;
      after?: string;
      refresh?: boolean;
      witness?: DeliveryWitness;
    };
    result: DeliveryPage;
    chunk: DeliveryPage;
  };
  /** Durable child/run facts only; never scans parent history or native I/O. */
  "supervision.delivered": {
    input: {
      ids: string[];
      targets?: Record<string, { parentID: string; runID: string }>;
    };
    result: DeliveryScalar[];
    chunk: DeliveryScalar[];
  };
}
/** Exact native record named by a committed delivery event. The adapter owns
 * its interpretation (a V1 part, V2 message, or V2 tool within a message). */
export interface DeliveryWitness {
  id: string;
  call?: string;
}
export interface DeliveryPage {
  updates: {
    id: string;
    delivered: import("@otk/protocol").DeliveredEvidence;
  }[];
  reset?: boolean;
  /** Children whose indexed coverage was withdrawn by native revalidation. */
  invalidated?: string[];
  /** Opaque, source-fenced continuation; absent means this bounded pass ended. */
  after?: string;
}
export interface DeliveryScalar {
  id: string;
  delivered: import("@otk/protocol").DeliveredEvidence;
}
export interface DeliveryScan {
  cursor: string;
  complete: boolean;
  updates: DeliveryScalar[];
  /** Receipt identities whose durable native bound supersedes an older join. */
  revalidated?: readonly string[];
}
export const deliveryReadCodec: ProviderReadCodec<"supervision.deliveries"> = {
  *chunks(value) {
    yield value;
  },
  create() {
    let value: DeliveryPage = { updates: [] };
    return {
      append(chunk) {
        value = chunk;
      },
      finish() {
        return value;
      },
    };
  },
};
export interface ProviderReadOptions {
  /** A demanded catalog reserves native capacity independent of background reads. */
  catalog?: true;
  onAdmitted?(): void;
  optional?: boolean;
  /** The V1 warm-up latch signals consumer demand, not cancellation. */
  warm?: AbortSignal;
  owner: string;
  priority: "user" | "attention" | "visible" | "background";
  signal?: AbortSignal;
}
export interface ProviderReadPort {
  /** This port signals the first acquired native permit, not just queue entry. */
  readonly reportsAdmission?: true;
  read<K extends keyof ProviderReadKinds>(
    kind: K,
    input: ProviderReadKinds[K]["input"],
    options: ProviderReadOptions,
  ): Promise<ProviderReadKinds[K]["result"]>;
  release(owner: string): void;
}
export type ProviderReaders = {
  [K in keyof ProviderReadKinds]?: (
    input: ProviderReadKinds[K]["input"],
    signal: AbortSignal,
  ) => Promise<ProviderReadKinds[K]["result"]>;
};
export interface ProviderReadCodec<K extends keyof ProviderReadKinds> {
  /** Transcript facts reply to a read; they do not queue behind digest output. */
  readonly replyCredit?: true;
  chunks(
    value: ProviderReadKinds[K]["result"],
    rows: number,
  ): Iterable<ProviderReadKinds[K]["chunk"]>;
  create(): {
    append(chunk: ProviderReadKinds[K]["chunk"]): void;
    finish(): ProviderReadKinds[K]["result"];
  };
}
export type ProviderReadCodecs = {
  [K in keyof ProviderReadKinds]?: ProviderReadCodec<K>;
};
/** Shared array framing; each feature selects its own typed contribution. */
export function arrayReadCodec<T>(): {
  chunks(value: T[], rows: number): Iterable<T[]>;
  create(): { append(chunk: T[]): void; finish(): T[] };
} {
  return {
    *chunks(value, rows) {
      for (
        let offset = 0;
        offset < value.length || offset === 0;
        offset += rows
      ) yield value.slice(offset, offset + rows);
    },
    create() {
      const values: T[] = [];
      return {
        append: (chunk) => {
          for (const item of chunk) values.push(item);
        },
        finish: () => values,
      };
    },
  };
}
/** Identity's array codec is selected by composition, never by transport dispatch. */
export const identityReadCodec: ProviderReadCodec<"identity.batch"> = {
  *chunks(value, rows) {
    for (
      let offset = 0;
      offset < value.length || offset === 0;
      offset += rows
    ) yield value.slice(offset, offset + rows);
  },
  create() {
    const values: IdentityWitness[] = [];
    return { append: (chunk) => values.push(...chunk), finish: () => values };
  },
};
