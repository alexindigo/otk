// SPDX-License-Identifier: LGPL-3.0-only
import { createContext, type Element, useContext } from "solid-js";
import type { LiveClock } from "../components/live-clock.ts";
import type {
  ApprovalPolicy,
  DirectoryCatalogLease,
  EntityFacts,
  EntityIdentity,
  EntityStateStore,
  Feedback,
  FeedbackOwner,
  FrecencyCatalogLease,
  InboxRpc,
  LiveWorkOwner,
  ModelCatalogOwner,
  QuestionResponse,
  ToolCompletionSource,
  TrailModel,
} from "@otk/client";
import type {
  CapabilityName,
  FormAnswer,
  HistoryEntry,
  IndexEntry,
  ModelRef,
  PermissionReply,
  PermissionRequest,
  Preferences,
  PromptPart,
  QuestionRequest,
  RunningShells,
} from "@otk/protocol";

export interface SessionPermissionPolicy extends ApprovalPolicy {
  scope: string;
  ready: boolean;
  unresolved?: string;
  readOnly?: boolean;
  onChoose(choice: boolean | null): Promise<void>;
}

/** Session-scoped data and typed operations, independent of any feature list. */
export interface SessionPorts {
  /** Reactive advertised features; transport loss must not unmount dirty owners. */
  supports(capability: CapabilityName): boolean;
  rpc: InboxRpc["call"];
  /** Reactive identity of the current welcomed transport connection. */
  connectionKey?(): unknown;
  /** Both serving transport and native link are live; unknown is not live. */
  connected?(): boolean;
  /** Request effects can park for native readiness on a live OTK socket. */
  requestConnected?(): boolean;
  onToolCompleted?: ToolCompletionSource;
  modelCatalog?: ModelCatalogOwner;
  directoryCatalog?: DirectoryCatalogLease;
  /** Reactive directory catalog accessor (survives draft slot switches & draft->session). */
  activeDirectoryCatalog?(): DirectoryCatalogLease | undefined;
  /** Unified U10 slotted model catalogs for draft sessions. */
  slottedModels?(): readonly import("@otk/client").SlottedModelCatalog[];
  /** Currently selected adapter slot kind for draft sessions. */
  activeSlot?(): string | undefined;
  frecencyCatalog?: FrecencyCatalogLease;
  bumpFrecency?(path: string): Promise<unknown>;
  permissionPolicy?(): SessionPermissionPolicy | undefined;
  feedback?: FeedbackOwner;
  sessionID(): string;
  /** Name of the captured send destination, supplied by the selection owner. */
  composerTarget?(): { task?: string; session: string };
  mountDraftImageComposer?(
    composer: import("@otk/client").DraftImageComposer,
  ): () => void;
  failureTarget?(): import("@otk/protocol").FailureTarget;
  failureExecutionName?(): string | undefined;
  directory(): Promise<string>;
  entry(id: string): IndexEntry | undefined;
  entityFacts?(identity: EntityIdentity): EntityFacts;
  retainSessionReference?(id: string): () => void;
  entities?(): EntityStateStore;
  status?(id: string): import("@otk/client").InboxStatus | undefined;
  /** Consumer-supplied project/task context for a session's surfaces. */
  location?(id: string): string;
  shells?(): RunningShells | undefined;
  terminalBox?(): import("@otk/client").TerminalBox;
  trail?(): TrailModel | undefined;
  liveWork?: LiveWorkOwner;
  liveClock?: LiveClock;
  /** The session's Prompt Ledger projection: every normal prompt's bubble. */
  ledger?: import("@otk/client").PromptLedgerView;
  stopHelper?(id: string): Promise<void>;
  clearFinished?(task: string): Promise<void>;
  permissions(): PermissionRequest[];
  permissionRecovery?(): Feedback | undefined;
  permissionVisible?(request: PermissionRequest): boolean;
  permissionDock?(): { request?: PermissionRequest; held?: PermissionRequest };
  questions(): QuestionRequest[];
  replyPermission?(input: PermissionReply): Promise<void>;
  replyQuestion?(
    input: { requestID: string; answers?: string[][] },
  ): Promise<void>;
  replyForm?(
    input:
      | { requestID: string; answer: FormAnswer }
      | { requestID: string; message?: string },
  ): Promise<void>;
  questionResponse?(id: string): QuestionResponse | undefined;
  observeQuestionResponse?(listener: () => void): () => void;
  forms?(): readonly import("@otk/protocol").FormRequest[];
  requests?: import("@otk/client").RequestLifetimes;
  prefs(): Preferences;
  dirty(owner: string, value: boolean, input?: string): void;
  act<T>(action: () => Promise<T>): Promise<T>;
  /** A slash command, skill or shell command into the Prompt Ledger, from its
   * composer draft when it has one (addendum 1). Tab persistence and visit do
   * not gate dispatch. */
  send(
    input: import("@otk/protocol").ComposerInput,
    origin?: import("@otk/protocol").RequestOrigin,
    capture?: import("@otk/client").DraftSendCapture,
  ): Promise<import("@otk/client").SendOutcome>;
  history(): Promise<HistoryEntry[]>;
  attachments(parts: PromptPart[]): Promise<PromptPart[]>;
  compact?(model: ModelRef): Promise<void>;
}
const Context = createContext<SessionPorts | null>(null);
export function SessionProvider(
  props: { ports: SessionPorts; children: Element },
): Element {
  return <Context value={props.ports}>{props.children}</Context>;
}
export function useSessionPorts(): SessionPorts {
  const ports = useContext(Context);
  if (!ports) throw new Error("Session provider required");
  return ports;
}
/** Reusable renderers can present explicit facts outside a session surface. */
export function useOptionalSessionPorts(): SessionPorts | undefined {
  return useContext(Context) ?? undefined;
}
