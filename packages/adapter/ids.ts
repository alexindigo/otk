// SPDX-License-Identifier: LGPL-3.0-only

declare const opaque: unique symbol;
type ID<Kind extends string> = string & { readonly [opaque]: Kind };

export type SessionID = ID<"session">;
export type TurnID = ID<"turn">;
export type MessageID = ID<"message">;
export type PartID = ID<"part">;
export type RequestID = ID<"request">;
export type TaskID = ID<"task">;
export type CorrelationID = ID<"correlation">;
export type OperationID = ID<"operation">;
export type WatchID = ID<"watch">;
export type WorkspaceRef = string;
