// SPDX-License-Identifier: LGPL-3.0-only
import type {
  ExternalActivityFact,
  MessageFact,
  OutcomeTimeFact,
  PartFact,
  PublicFailureFact,
  TokenFact,
} from "@otk/contract";
import type { AgentColor } from "./catalog-facts.ts";
import type { mapTool } from "./tool-interpretation.ts";

type Model = { provider: string; model: string };
type ModelSelection = { agent?: string; model?: Model; variant?: string };

type ActivityLink = { sessionID: string; label: string };
type ActivityEntity = { label: string; sessionID?: string };
export type ActivityParameter =
  & Pick<
    NonNullable<ExternalActivityFact["parameters"]>[number],
    "key" | "label" | "value"
  >
  & { child?: ActivityLink; entity?: ActivityEntity };
export type ActivityState = NonNullable<ExternalActivityFact["state"]>;
export type Activity =
  & Omit<ExternalActivityFact, "child" | "entity" | "parameters">
  & {
    child?: ActivityLink;
    entity?: ActivityEntity;
    parameters?: ActivityParameter[];
  };

type PartIdentity = Pick<PartFact, "id" | "source">;
export type TextIdentity =
  & PartIdentity
  & (
    | { kind: "text"; synthetic: boolean }
    | { kind: "reasoning"; title?: string; time: NonNullable<PartFact["time"]> }
  );
type TextPart = TextIdentity & {
  text?: string;
  /** Only used when direct fixtures borrow the host's replay state. */
  stream?: { generation: number; mode: "appendable" | "replace" };
};
export type ExternalPart =
  & PartIdentity
  & Pick<PartFact, "runAttempt" | "content" | "data">
  & {
    kind: "external";
    name: string;
    activity?: Activity;
    failure?: PublicFailureFact;
  };
export type NativePart =
  | TextPart
  | ExternalPart
  | (
    & PartIdentity
    & (
      | { kind: "meta" }
      | { kind: "agent"; name: string }
      | { kind: "unknown"; label: string }
      | { kind: "tool"; call: ReturnType<typeof mapTool> }
      | {
        kind: "step";
        phase: "start" | "finish";
        tokens?: TokenFact<number>;
        cost?: number;
      }
      | {
        kind: "compaction";
        status?: "queued" | "running" | "completed" | "failed";
      }
      | (Pick<PartFact, "url" | "picture" | "path" | "range"> & {
        kind: "file";
        name: string;
        mime: string;
      })
    )
  );

export type RunStatus =
  & { turnID: string; at: number }
  & (
    | { state: "running" | "done" }
    | { state: "retrying"; attempt: number; cause: string }
    | { state: "failed"; cause: string; failure?: PublicFailureFact }
  );

type MessageIdentity = Pick<MessageFact, "id" | "source" | "sourceOrder"> & {
  sessionID: string;
  parts: NativePart[];
  time: { created: number };
};
export type Message =
  & MessageIdentity
  & (
    | (ModelSelection & {
      role: "user";
      agentColor?: AgentColor;
      origin?:
        | "synthetic"
        | "system"
        | "skill"
        | "shell"
        | "compaction"
        | "external";
      inbox?: { delivery: "queue" | "steer" };
    })
    | {
      role: "assistant";
      replyTo?: string;
      terminal?: boolean;
      outcomeTime?: OutcomeTimeFact;
      agent: string;
      agentColor?: AgentColor;
      model: Model;
      runStatus?: RunStatus;
      time: { created: number; completed?: number; lastOutput?: number };
      tokens: TokenFact;
      cost: number | null;
      error?: { kind: string; message: string };
      interrupted: boolean;
    }
    | {
      role: "context";
      outcomeTime?: OutcomeTimeFact;
      replyTo?: string;
      inbox?: { delivery: "queue" | "steer" };
      runStatus?: RunStatus;
      revert?: { messageID: string };
    }
  );

export type LatestPrompt = { id: string } & ModelSelection;
