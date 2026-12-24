// SPDX-License-Identifier: LGPL-3.0-only

export type Brand<K extends string> = string & { readonly __brand: K };

export type SessionID = Brand<"SessionID">;
export type TurnID = Brand<"TurnID">;
export type MessageID = Brand<"MessageID">;
export type PartID = Brand<"PartID">;
export type RequestID = Brand<"RequestID">;
export type TaskID = Brand<"TaskID">;
export type CorrelationID = Brand<"CorrelationID">;
export type OperationID = Brand<"OperationID">;
export type WatchID = Brand<"WatchID">;
export type WorkspaceRef = Brand<"WorkspaceRef">;
