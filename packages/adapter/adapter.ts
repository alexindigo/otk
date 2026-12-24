// SPDX-License-Identifier: LGPL-3.0-only
import type {
  AuthCapability,
  McpCapability,
  OptionCapability,
  QuotaCapability,
  RequestCapability,
  RevertCapability,
  SessionActionsCapability,
  SessionCapabilities,
  SessionStoreCapability,
  TaskCapability,
  TranscriptWatchCapability,
  TurnCapability,
} from "./capabilities.ts";
import type { AdapterCall, ReadCall } from "./errors.ts";
import type { AdapterSink } from "./events.ts";

export type AdapterSettings = Readonly<Record<string, unknown>>;

export interface AdapterContext {
  readonly instanceID: string;
  readonly settings: AdapterSettings;
  /** Stable OTK-owned sink; each start() binds it to that call's startToken. */
  readonly sink: AdapterSink;
}

export interface AdapterHealth {
  readonly status: "present" | "missing" | "unknown";
  readonly runtimeVersion?: string;
  readonly reason?: string;
}

export interface StartResult {
  readonly runtimeVersion?: string;
  /** Opaque identity of the underlying native store, so OTK can deduplicate
   *  instances that point at one shared store. */
  readonly storeID?: string;
  readonly capabilities: SessionCapabilities;
}

export interface AdapterInstance {
  /** Starts one start lifetime; the instance may be started again after stop(). */
  start(call: AdapterCall): Promise<StartResult>;
  /** Ends the start named by `call.startToken`; idempotent. */
  stop(call: ReadCall): Promise<void>;
  readonly sessions: SessionStoreCapability;
  readonly transcripts?: Partial<TranscriptWatchCapability>;
  readonly turns?: Partial<TurnCapability>;
  readonly options?: OptionCapability;
  readonly requests?: RequestCapability;
  readonly tasks?: TaskCapability;
  readonly sessionActions?: SessionActionsCapability;
  readonly revert?: RevertCapability;
  readonly auth?: AuthCapability;
  readonly quota?: QuotaCapability;
  readonly mcp?: McpCapability;
}

export interface AdapterRegistration {
  readonly apiVersion: 1;
  readonly kind: string;
  readonly displayName: string;
  readonly description: string;
  readonly settingsSchema?: Readonly<Record<string, unknown>>;
  check?(
    settings: AdapterSettings,
    signal: AbortSignal,
  ): Promise<AdapterHealth>;
  create(context: AdapterContext): AdapterInstance;
}
