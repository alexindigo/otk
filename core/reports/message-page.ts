// SPDX-License-Identifier: LGPL-3.0-only
import {
  type AgentColor,
  type ClockedContent,
  compareMessages,
  isRealPrompt,
  type LatestPrompt,
  type Message,
  type MessagePage,
  type Part,
  reduceMessage,
  withHelperProgress,
} from "@otk/protocol";
import type {
  MessageFact,
  MessagePageFacts,
  QuestionStepFact,
  SessionAgentFact,
  SessionID,
} from "@otk/contract";
import { questionTurnBoundaries } from "@otk/harness";
import type { HelperLink } from "./helper-progress.ts";

type Questions = MessageFact["questions"];

/** Keep question anchors beside their exact body revision until the page cut. */
export class PageQuestionCut {
  #steps = new Map<string, Questions>();
  #replaced = new Set<string>();

  constructor(
    facts: readonly MessageFact[],
    readonly reported: (message: Message) => Questions,
    readonly native?: readonly QuestionStepFact[],
  ) {
    for (const fact of facts) this.#steps.set(fact.id, fact.questions);
  }

  replace(message: Message): void {
    this.#replaced.add(message.id);
    this.#steps.set(message.id, this.reported(message));
  }

  turns(
    items: readonly Message[],
    native = this.native,
  ): MessagePage["questionTurns"] {
    if (native?.length) {
      const visible = new Set(items.map(function id(item) {
        return item.id;
      }));
      const nativeIDs = new Set(native.map(function id(step) {
        return step.messageID;
      }));
      const retained = native.flatMap((step) => {
        if (!this.#steps.has(step.messageID)) return [step];
        if (!visible.has(step.messageID)) return [];
        if (!this.#replaced.has(step.messageID)) return [step];
        const replacement = this.#steps.get(step.messageID);
        return replacement ? [replacement] : [];
      });
      return questionTurnBoundaries([
        ...retained,
        ...items.flatMap((item) => {
          const step = !nativeIDs.has(item.id) && this.#steps.get(item.id);
          return step ? [step] : [];
        }),
      ]);
    }
    const steps: NonNullable<Questions>[] = [];
    for (const item of items) {
      const step = this.#steps.get(item.id);
      if (step) steps.push(step);
    }
    return questionTurnBoundaries(steps);
  }
}

export function activePagePrompt(
  page?: MessagePageFacts,
): LatestPrompt | undefined {
  const prompt = page?.activePrompt;
  return prompt && {
    id: prompt.messageID,
    agent: prompt.agent,
    model: prompt.model && {
      model: prompt.model.model,
      provider: prompt.model.provider ?? "",
    },
    variant: prompt.variant,
  };
}

export function pageReplyRanges(
  page?: MessagePageFacts,
): MessagePage["turns"] | undefined {
  return page?.replyRanges && Object.fromEntries(page.replyRanges.map(
    function range(boundary) {
      return [boundary.turnID, { boundary }];
    },
  ));
}

export function pageHelperLinks(parent: SessionID, items: readonly Message[]) {
  return items.flatMap(function message(row) {
    const { id, sourceOrder, time: { created } } = row;
    return helperLinks(parent, id, row.parts, {
      id,
      sourceOrder,
      time: { created },
    });
  });
}

export function helperLinks(
  parent: SessionID,
  messageID: string,
  parts: readonly Part[],
  order?: HelperLink["order"],
): HelperLink[] {
  return parts.flatMap(function helperLink(part) {
    const child = helperChild(part);
    return child
      ? [{
        parent,
        messageID,
        partID: part.id,
        child,
        ...(order ? { order } : {}),
      }]
      : [];
  });
}

function helperChild(part: Part): SessionID | undefined {
  return part.kind === "tool" && part.call.tool === "task"
    ? part.call.childSessionID as SessionID | undefined
    : undefined;
}

export function attachPartHelper(
  part: Part,
  summaryFor: (child: SessionID) => MessagePage["helpers"][string] | undefined,
): Part {
  const child = helperChild(part);
  if (!child) return part;
  const summary = summaryFor(child);
  return summary ? withHelperProgress(part, child, summary) : part;
}

/** A racing numbered edit has already updated demand. Do not resurrect it
 * from the acquired page, including when A7 requires leaving its bodies raw. */
export function acquiredHelperLinks(page: MessagePage): HelperLink[] {
  const rows = new Set<string>(), parts = new Map<string, Set<string>>();
  for (const { event } of page.catchup) {
    if (event.op === "message.upsert" && event.message.parts.length) {
      rows.add(event.message.id);
    } else if (event.op === "message.remove") rows.add(event.messageID);
    else if (event.op === "part.upsert" || event.op === "part.remove") {
      let touched = parts.get(event.messageID);
      if (!touched) parts.set(event.messageID, touched = new Set());
      touched.add(event.op === "part.upsert" ? event.part.id : event.partID);
    }
  }
  return pageHelperLinks(page.sessionID as SessionID, page.items).filter(
    function notTouched(link) {
      return !rows.has(link.messageID) &&
        !parts.get(link.messageID)?.has(link.partID);
    },
  );
}

export function attachPageHelpers(
  page: MessagePage,
  summaries: MessagePage["helpers"],
): void {
  page.helpers = summaries;
  page.items = page.items.map(function row(message) {
    return {
      ...message,
      parts: message.parts.map(function childSummary(part) {
        return attachPartHelper(part, function pageSummary(child) {
          return summaries[child];
        });
      }),
    };
  });
}

/** A cold page identifies child references without opening or reading them. */
export function pageHelperSummaries(
  page: MessagePage,
  known: (child: SessionID) => MessagePage["helpers"][string] | undefined,
): void {
  const summaries: MessagePage["helpers"] = {};
  for (
    const { child } of pageHelperLinks(page.sessionID as SessionID, page.items)
  ) {
    summaries[child] = known(child) ?? {
      state: "unavailable",
      revision: 0,
      progress: { state: "unavailable" },
    };
  }
  attachPageHelpers(page, summaries);
}

export function enrichPageTurns(
  page: MessagePage,
  summaries: Partial<
    Record<string, NonNullable<MessagePage["turns"][string]["summary"]>>
  >,
): MessagePage {
  const turns: MessagePage["turns"] = {};
  for (const [id, turn] of Object.entries(page.turns)) {
    const summary = summaries[id];
    turns[id] = summary ? { ...turn, summary } : turn;
  }
  return { ...page, turns };
}

export function pageTurnBoundaries(
  items: readonly Message[],
): MessagePage["turns"] {
  const turns: MessagePage["turns"] = {};
  for (const item of items) {
    if (item.role !== "assistant") continue;
    const turnID = item.replyTo ?? item.id;
    turns[turnID] = {
      boundary: { turnID, complete: false },
    };
  }
  return turns;
}

export function reportedAgentColors(
  visible: ReadonlySet<string> | undefined,
  agents: readonly SessionAgentFact[],
): Record<string, AgentColor> {
  return Object.fromEntries(agents.flatMap(function color({ id, color }) {
    return (visible === undefined || visible.has(id)) && color &&
        (color === "accent" || color === "secondary" || color.startsWith("#"))
      ? [[id, color as AgentColor]]
      : [];
  }));
}

export function pageAgentColors(
  items: readonly Message[],
  agents: readonly SessionAgentFact[],
): Record<string, AgentColor> {
  const visible = new Set(items.flatMap(function agent(message) {
    return "agent" in message && message.agent ? [message.agent] : [];
  }));
  return reportedAgentColors(visible, agents);
}

/** A captured header can predate the native proof of its causal parent. */
export function associatePageCatchup(
  facts: readonly MessageFact[],
  frames: readonly ClockedContent[],
) {
  const parents = new Map<string, string>();
  for (const fact of facts) {
    if (fact.role === "assistant" && fact.replyTo) {
      parents.set(fact.id, fact.replyTo);
    }
  }
  const originals = new WeakMap<Message, Message>();
  const catchup = frames.map(function associate(frame): ClockedContent {
    const { event } = frame;
    if (event.op !== "message.upsert" || event.message.role !== "assistant") {
      return frame;
    }
    const { message } = event;
    const replyTo = parents.get(message.id);
    if (replyTo === undefined) return frame;
    const { runStatus } = message;
    const retarget = runStatus && runStatus.turnID !== replyTo;
    if (message.replyTo === replyTo && !retarget) return frame;
    const corrected = {
      ...message,
      replyTo,
      ...(retarget ? { runStatus: { ...runStatus, turnID: replyTo } } : {}),
    };
    originals.set(corrected, message);
    return { ...frame, event: { ...event, message: corrected } };
  });
  return {
    catchup,
    // A corrected header still represents the original reported revision.
    sourceMessage(message: Message): Message {
      return originals.get(message) ?? message;
    },
  };
}

/** Only the in-stream-owned rows participate in a pull's page baseline. */
export function foldCoveredCatchup(
  items: readonly Message[],
  catchup: MessagePage["catchup"],
  questions?: PageQuestionCut,
): { items: Message[]; prompt?: LatestPrompt } {
  const rows = new Map(items.map(function row(message) {
    return [message.id, message];
  }));
  const covered = new Set(rows.keys());
  for (const { event } of catchup) {
    let id: string;
    if (event.op === "message.upsert") id = event.message.id;
    else if (
      event.op === "message.remove" || event.op === "part.upsert" ||
      event.op === "part.remove"
    ) id = event.messageID;
    else continue;
    if (!covered.has(id)) continue;
    const previous = rows.get(id);
    const result = reduceMessage(previous, event);
    if (
      event.op === "message.upsert" && !event.restart && result !== previous
    ) {
      questions?.replace(event.message);
    }
    if (result) rows.set(id, result);
    else rows.delete(id);
  }
  const final = [...rows.values()];
  const prompt = pagePrompt(final);
  return { items: final, ...(prompt ? { prompt } : {}) };
}

export function pagePrompt(
  items: readonly Message[],
): LatestPrompt | undefined {
  const prompt = items.filter(isRealPrompt).reduce<
    Extract<Message, { role: "user" }> | undefined
  >(
    function latest(previous, current) {
      return !previous || compareMessages(previous, current) < 0
        ? current
        : previous;
    },
    undefined,
  );
  return prompt && {
    id: prompt.id,
    agent: prompt.agent,
    model: prompt.model,
    variant: prompt.variant,
  };
}

export type MessagePageAssembly =
  & Pick<
    MessagePage,
    "session" | "items" | "from" | "clock" | "version" | "catchup"
  >
  & Partial<
    Pick<
      MessagePage,
      "older" | "prompt" | "turns" | "helpers" | "recovering" | "questionTurns"
    >
  >;

/** Assemble a page from normalized bodies and the host's publication cut.
 * Modeled on packages/harness-opencode-v2-server/transcript.ts:2160-2199.
 */
export function buildMessagePage({
  session,
  items,
  from,
  clock,
  version,
  catchup,
  older = null,
  prompt,
  turns = {},
  helpers = {},
  recovering = [],
  questionTurns,
}: MessagePageAssembly): MessagePage {
  return {
    sessionID: session.id,
    session,
    items,
    from,
    clock,
    version,
    catchup,
    older,
    turns,
    helpers,
    recovering,
    ...(prompt === undefined ? {} : { prompt }),
    ...(questionTurns?.length ? { questionTurns } : {}),
  };
}
