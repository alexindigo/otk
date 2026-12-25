// SPDX-License-Identifier: LGPL-3.0-only
import type {
  AuthCapability,
  McpCapability,
  OptionCapability,
  QuotaCapability,
  RequestCapability,
  RevertCapability,
  SessionActionsCapability,
  SessionStoreCapability,
  SessionTreeCapability,
  TaskCapability,
  TranscriptWatchCapability,
  TurnCapability,
} from "./capabilities.ts";
import type { AdapterCall, ReadCall } from "./errors.ts";
import type { AdapterSink } from "./events.ts";
import type { SessionCapabilities } from "./facts.ts";
import type {
  AdapterHookHost,
  HookControlCapability,
  HookManifest,
} from "./hooks.ts";
import type { AdapterSettings } from "./open.ts";

export interface AdapterContext {
  readonly instanceID: string;
  readonly settings: AdapterSettings;
  /** Stable OTK-owned sink; each start() binds it to that call's startToken. */
  readonly sink: AdapterSink;
  /** Stable like the sink; absent when OTK decides no hooks. */
  readonly hooks?: AdapterHookHost;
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
  readonly hooks?: HookManifest;
}

export interface AdapterInstance {
  /** Starts one start lifetime; the instance may be started again after stop(). */
  start(call: AdapterCall): Promise<StartResult>;
  /** Ends the start named by `call.startToken`; idempotent. */
  stop(call: ReadCall): Promise<void>;
  readonly sessions: SessionStoreCapability;
  readonly transcripts?: TranscriptWatchCapability;
  readonly turns?: TurnCapability;
  readonly requests?: RequestCapability;
  readonly options?: OptionCapability;
  readonly tasks?: TaskCapability;
  readonly actions?: SessionActionsCapability;
  readonly revert?: RevertCapability;
  readonly tree?: SessionTreeCapability;
  readonly auth?: AuthCapability;
  readonly quota?: QuotaCapability;
  readonly mcp?: McpCapability;
  readonly hooks?: HookControlCapability;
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
