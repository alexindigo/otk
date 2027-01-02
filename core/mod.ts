// SPDX-License-Identifier: LGPL-3.0-only
/** OTK application core: backend-neutral services and feature adapters. */
export { ReadAdmission } from "@otk/harness";
export {
  type DiagnosticSink,
  isCancellation,
  latestTerminal,
} from "@otk/protocol";
export * from "./requests/coordinator.ts";
export * from "./requests/types.ts";
export * from "./requests/policies.ts";
export * from "./requests/failures.ts";
export * from "./http/requests.ts";
export * from "./http/bootstrap.ts";
export { type CoreOptions, type CoreServer, startCore } from "./service.ts";
export { InstanceRegistry } from "./instances.ts";
export {
  type RequestLifetime,
  type RpcContext,
  type RpcDefinition,
  RpcRegistry,
} from "./ws/registry.ts";
export { Connections, type FrameSource } from "./ws/connections.ts";
export {
  ARMED_ORDERED_MIN_BYTES,
  ARMED_ORDERED_MIN_OPS,
  armedDeliveryLimits,
  type ArmedWindowRetireReason,
  type ArmPromptOptions,
  BackgroundContentPolicy,
  canCompactUnclockedOrdered,
  classifyContentDelivery,
  classifyResumeDelivery,
  classifySettlementAgainstWindow,
  collapseBridgedContentEvents,
  type CollapsedPartSink,
  collapseLiveContentEvent,
  type ContentDeliveryTier,
  contentEventMessageID,
  type ContentObservationOutcome,
  DEFAULT_SETTLED_WATERMARK_TTL_MS,
  formatContentDeliveryReason,
  invalidateStaleCollapsedParts,
  isFallbackTerminalAssistantOp,
  isHistoricalOrForeignAssistantOp,
  isPromptAdmissionMethod,
  isPromptContinuationMethod,
  isTurnSettlementContentOp,
  lastDeltaMessageID,
  MAX_SETTLED_TURN_IDS,
  PromptResponseRegistry,
  type PromptResponseRegistryOptions,
  type PromptResponseWindow,
  resolveDeliveryTier,
  resolveOrderedLaneBytes,
  resolveOrderedLaneOps,
  type ResumeDeliveryDecision,
  selectGapBridgeEvents,
  SessionContentJournal,
  type SessionContentJournalOptions,
  type SessionRunState,
  type SettledResponseWatermark,
  type SettlementClassification,
  settlementEventTimestamp,
  shouldHoldArmedSubscription,
  shouldResumeSettledResponse,
  shouldRetireArmedWindowOnIdle,
} from "./ws/content-delivery.ts";
export { CollapsedPartCache } from "./features/message-bodies.ts";
export { IndexStore } from "./index/store.ts";
export * from "./config/loader.ts";
export * from "./config/schema.ts";
export { AuthState } from "./auth/state.ts";
export {
  hashPassword,
  LocalAuth,
  timingSafeEqual,
  verifyPassword,
} from "./auth/local.ts";
export { allowedOrigin } from "./auth/middleware.ts";
export { serve } from "./http/server.ts";
export { staticResponse } from "./http/static.ts";
export { object, text } from "./ws/params.ts";
export { MAX_UPLOAD_BYTES, promptParts } from "./features/prompt-parts.ts";
export { register as registerSessions } from "./features/sessions.ts";
export { register as registerSessionActions } from "./features/session-actions.ts";
export { register as registerSessionQueue } from "./features/session-queue.ts";
export { register as registerPrompt } from "./features/prompt.ts";
export { PromptLedger } from "./features/prompt-ledger/ledger.ts";
export { registerStorageReconciliation } from "./features/storage-reconciliation.ts";
export { register as registerShell } from "./features/shell.ts";
export { register as registerCommands } from "./features/commands.ts";
export { register as registerHistory } from "./features/history.ts";
export { register as registerFiles } from "./features/files.ts";
export { registerLocalFiles } from "./features/local-files.ts";
export { LocalFiles } from "./files/local-files.ts";
export { register as registerAgents } from "./features/agents.ts";
export { register as registerModels } from "./features/models.ts";
export { register as registerUsage } from "./features/usage.ts";
export { register as registerSource } from "./features/source.ts";
export { register as registerResources } from "./features/resources.ts";
export { register as registerPermissions } from "./features/permissions.ts";
export { register as registerQuestions } from "./features/questions.ts";
export { FormsFeature, register as registerForms } from "./features/forms.ts";
export { register as registerRevert } from "./features/revert.ts";
export { prefsOptions, register as registerPrefs } from "./features/prefs.ts";
export { register as registerLayout } from "./features/layout.ts";
export {
  frecencyOptions,
  register as registerFrecency,
} from "./features/frecency.ts";
export {
  assertToolSessionInScope,
  HarnessToolDemand,
  resolveSessionToolLocation,
  toolScopeKey,
} from "./tools/demand.ts";
export {
  escapePeerEnvelopeAttribute,
  escapePeerEnvelopeText,
  formatPeerMessageText,
  formatPeerOriginLabel,
  peerMessageIdempotencyFingerprint,
  PeerMessagingFeature,
  peerSentReceipt,
  peerSessionToolDefinitions,
  peerToolError,
  peerToolResult,
  resolvePeerTargetSessionID,
  stripSessionQualifier,
  validatePeerListInput,
  validatePeerSendInput,
} from "./features/peer-messaging.ts";
