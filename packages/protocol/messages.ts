// SPDX-License-Identifier: LGPL-3.0-only
import type { ContentOp } from "./content.ts";
import type { IndexEntry, IndexOp } from "./index.ts";
import type { Preferences } from "./prefs.ts";
import type { ShellLayoutCommits } from "./preferences/layout.ts";
import type { InboxBaseline, InboxOp } from "./inbox.ts";
import type { CatalogChunk, CatalogPublication } from "./catalogs.ts";
import type { AttachmentPolicy } from "./policies/attachments.ts";
import type { ApprovalSnapshot } from "./approvals.ts";
import type {
  ContentClock,
  MessagePolicy,
  TranscriptDelta,
  TranscriptInvalidation,
  TranscriptPosition,
} from "./transcript.ts";
import { type CapabilityName, legacyCapabilities } from "./capabilities.ts";
import type {
  ClientRequestPolicy,
  RequestControl,
  RequestEvent,
  RequestWindow,
} from "./requests.ts";
export const MAX_CLIENT_FRAME_BYTES: number = 64 * 1024 * 1024;
export function checkClientFrameSize(serialized: string): void {
  if (
    serialized.length >= MAX_CLIENT_FRAME_BYTES ||
    new TextEncoder().encode(serialized).byteLength >= MAX_CLIENT_FRAME_BYTES
  ) {
    throw new Error(
      "Combined request exceeds 64 MiB; remove attachments or shorten the prompt",
    );
  }
}
export type HarnessState =
  | "connecting"
  | "connected"
  | "reconnecting"
  | "unavailable";
export interface HarnessProblem {
  code: string;
  text: string;
}

/** Tolerant readers treat future status values as settled and unavailable. */
export function knownHarnessState(state: string): HarnessState {
  switch (state) {
    case "connecting":
    case "connected":
    case "reconnecting":
      return state;
    default:
      return "unavailable";
  }
}
/** An instance declaration is scoped to one OTK process and never a capability union. */
export interface HarnessInstance {
  id: string;
  kind: string;
  version: string;
  label: string;
  displayName?: string;
  profileID?: string;
  place?: string;
  adapterKind?: string;
  status: HarnessState;
  problem?: HarnessProblem;
  container?: import("./programs.ts").ContainerTemplateStatus & {
    status: import("./programs.ts").ProgramContainerStatus;
    failure?: import("./requests.ts").PublicFailure;
    existingSessionsOnly?: boolean;
  };
  capabilities: readonly CapabilityName[];
  containerTerminal?: import("./terminals.ts").ContainerTerminalStatus;
  /** Changes when the instance is replaced or reconnects to its native service. */
  providerGeneration?: string;
  /** Native is usable, but historical index membership is not yet final. */
  historyPending?: true;
}
export interface HarnessRoster {
  default: string;
  instances: readonly HarnessInstance[];
}
export interface StorageState {
  degraded: boolean;
  problem?: "full" | "io";
  /** Monotone observation-gap identity, retained after recovery. */
  gap: number;
  failure?: import("./requests.ts").PublicFailure;
}
export type ClientFrame =
  | RequestControl
  | {
    t: "hello";
    protocol: number;
    view?: import("./view.ts").ViewLease;
    transcriptResume?: true;
    socketHeartbeat?: true;
    inboxFlow?: true;
    contentHead?: true;
    clientPing?: true;
    compress?: "gzip";
    attentionWatermark?: number;
  }
  | ({ t: "view" } & import("./view.ts").ViewLease)
  | { t: "view.settled"; epoch: number; sessionID: string }
  | {
    t: "transcript.paint-failed";
    witness: import("./transcript-paint.ts").TranscriptPaintWitness;
  }
  | { t: "index.applied"; epoch: number; rev: number }
  | { t: "inbox.applied"; credit: number }
  | { t: "ping"; id: number }
  | { t: "pong" }
  | { t: "subscribe"; sessionID: string; from?: TranscriptPosition }
  | { t: "unsubscribe"; sessionID: string }
  | { t: "resnapshot" };
export type ServerFrame = ServerMessage & {
  epoch?: number;
  inboxCredit?: number;
};
type ServerMessage =
  | RequestEvent
  | import("./plugins.ts").PluginsFrame
  | import("./prompt-outbox.ts").OutboxFrame
  | import("./project-order.ts").ProjectOrderFrame
  | import("./programs.ts").ProgramsFrame
  | import("./programs.ts").ExecutionConflict
  | import("./signing.ts").SigningFrame
  | import("./signing.ts").SigningConflict
  | import("./targets.ts").TargetsFrame
  | import("./local-files.ts").FileRootsChangedFrame
  | import("./session-list.ts").LoadChunk
  | { t: "sessions.changed"; directory: string }
  | { t: "providers.changed"; instance?: string }
  | ({ t: "adapters" } & import("./adapters.ts").AdapterSettingsSnapshot)
  | {
    t: "welcome";
    protocol: number;
    /** This peer acknowledges each installed view after publishing its baselines. */
    viewAcknowledgements?: true;
    transcriptResume?: true;
    transcriptReadOutcomes?: true;
    /** Page reads accept `known` and answer with body digests. */
    transcriptBodyDigests?: true;
    inboxFlow?: true;
    contentHead?: true;
    clientPing?: true;
    messages: MessagePolicy;
    hydrationSettings?: import("./settings.ts").HydrationSettings;
    attachments?: AttachmentPolicy & { uploadbytes: number };
    roster?: HarnessRoster;
    requests: {
      window: RequestWindow;
      policy: ClientRequestPolicy;
      principal: string;
    };
    sidecar: {
      version: string;
      build: string;
      instance: string;
      /** Display name for this OTK server (`[server].name` or OS hostname fallback). */
      name?: string;
      /** Present when `name` came from explicit server config (`[server].name` / `OTK_SERVER_NAME`). */
      nameConfigured?: true;
      harness: {
        kind: string;
        version: string;
        url: string;
        capabilities?: CapabilityName[];
      };
    };
  }
  | {
    t: "harness";
    /** Legacy fields are always the default instance, even for a sibling update. */
    state: HarnessState;
    containerTerminal?: import("./terminals.ts").ContainerTerminalStatus;
    target?: HarnessInstance;
    roster?: HarnessRoster;
  }
  | { t: "view.ready"; epoch: number }
  | { t: "storage"; state: StorageState }
  | { t: "digest.progress"; values: import("./progress.ts").ProgressFacts[] }
  | { t: "ping" }
  | { t: "pong"; id: number }
  /** No delta means the producer cannot prove continuity at the supplied position. */
  | { t: "transcript.resume"; sessionID: string; delta?: TranscriptDelta }
  | { t: "prefs"; prefs: Preferences; layoutCommits?: ShellLayoutCommits }
  | ({ t: "inbox.snapshot" } & InboxBaseline)
  | { t: "inbox.fragment"; inboxCredit: number; data: string; last: boolean }
  /** Authoritative entity-state stream published immediately on one monotonic
   * entityRevision fence, independent of Inbox bulk credit. */
  | {
    t: "inbox.entities";
    generation: string;
    entityRevision: number;
    /** Complete view cut replacing prior leased entities (initial/directory baseline). */
    baseline?: true;
    /** Pure EntityState records upserted in this cut (selection metadata travels in `selection`). */
    entities?: Record<string, import("./entity-state.ts").EntityState>;
    /** Entity keys retired from this socket's view in this cut. */
    remove?: string[];
    /** True for live transitions; omitted for baseline/startup/lease admission. */
    live?: true;
    /** Selection-scoped composerLink/taskKey for the view epoch that produced this frame. */
    selection?: import("./inbox.ts").EntitySelectionFrame;
  }
  | {
    t: "inbox.opened";
    generation: string;
    echoes: OpenedEcho[];
  }
  /** Live, body-free entity verdicts independent of the socket's row lease. */
  | {
    t: "inbox.settlement";
    generation: string;
    revision: number;
    values: import("./supervision.ts").SettlementChange[];
  }
  | {
    t: "inbox.summaries";
    generation: string;
    from: number;
    revision: number;
    summaries: import("./inbox.ts").ProjectSummary[];
    remove?: string[];
  }
  | {
    t: "inbox.patch";
    taskRevision?: number;
    generation: string;
    from: number;
    revision: number;
    ops: InboxOp[];
    /** The ops replay already-known facts for rows newly in this view's
     * lease; consumers treat them as baseline state, not new events. */
    admitted?: true;
  }
  | { t: "catalog.snapshot"; catalog: CatalogPublication }
  | CatalogChunk
  | {
    t: "frecency.patch";
    directory: string;
    revision: number;
    upsert: import("./rpc.ts").FrecencyEntry[];
    remove: string[];
  }
  | { t: "approvals"; approvals: ApprovalSnapshot }
  | {
    t: "forms.pending";
    revision?: number;
    requests: import("./forms.ts").FormRequest[];
  }
  | { t: "approval.activity"; sessions: string[] }
  | { t: "index.snapshot"; rev: number; entries: IndexEntry[]; epoch?: number }
  | {
    t: "index.patch";
    rev: number;
    from?: number;
    ops: IndexOp[];
    epoch?: number;
  }
  | { t: "content"; sessionID: string; event: ContentOp; clock?: ContentClock }
  | ContentHeadFrame
  | { t: "bootstrap.complete" }
  | ({ t: "transcript.invalidated" } & TranscriptInvalidation)
  | {
    t: "error";
    code: string;
    message?: string;
    reason?: "client-outdated";
    protocol?: number;
    build?: string;
  };

export interface ContentHeadFrame {
  t: "content.head";
  sessionID: string;
  clock?: ContentClock;
  messageID?: string;
  updatedAt?: number;
}

export interface OpenedEcho {
  sessionID: string;
  request: Pick<import("./requests.ts").IntentIdentity, "clientID" | "key">;
}

// A missing advertisement uses the compatibility families; an explicit []
// advertises none.
export function welcomeCapabilities(
  frame: Extract<ServerFrame, { t: "welcome" }>,
): readonly CapabilityName[] {
  return frame.sidecar.harness.capabilities ?? legacyCapabilities;
}
