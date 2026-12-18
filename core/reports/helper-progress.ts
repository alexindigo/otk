// SPDX-License-Identifier: LGPL-3.0-only
import type {
  ActivityFact,
  MessageFact,
  PartFact,
  SessionID,
} from "@otk/contract";
import {
  type HelperProgress,
  type HelperSummary,
  knownDerived,
} from "@otk/protocol";

export type HelperLink = {
  parent: SessionID;
  messageID: string;
  partID: string;
  child: SessionID;
  order?: { id: string; time: { created: number }; sourceOrder?: number };
};
type Observed = { summary: HelperSummary; facts: string };
type ToolScalar =
  & { callID: string; running: boolean }
  & NonNullable<HelperProgress["current"]>;
type MessageScalars = {
  start?: number;
  end?: number;
  tools: Map<string, ToolScalar>;
};

function toolScalar(part: PartFact | undefined): ToolScalar | undefined {
  const call = part?.call;
  if (!call) return;
  return {
    callID: call.callID,
    running: call.status === "running",
    name: call.kind,
    title: call.title,
    startedAt: call.time.start,
  };
}

/** A linked helper whose facts have not been observed yet is still digesting:
 * its progress is pending, not unavailable. */
export function pendingHelperSummary(): HelperSummary {
  return { state: "digesting", revision: 0, progress: { state: "pending" } };
}

function linkKey(messageID: string, partID: string): string {
  return JSON.stringify([messageID, partID]);
}

export interface ReportedHelperOptions {
  retain(session: SessionID, held: boolean): void;
  publish(link: HelperLink, summary: HelperSummary): void;
}

/** A visible parent link acquires demand but never pulls the child's bodies. */
export class ReportedHelperProgress {
  #links = new Map<SessionID, Map<string, HelperLink>>();
  #progress = new Map<SessionID, Observed>();
  #messages = new Map<SessionID, Map<string, MessageScalars>>();
  #activity = new Map<SessionID, Pick<ActivityFact, "state" | "at">>();
  #unavailable = new Set<SessionID>();
  #batch = new Map<SessionID, boolean>();
  #priorDemand?: Set<SessionID>;

  constructor(readonly options: ReportedHelperOptions) {}

  links(
    parent: SessionID,
    next: readonly HelperLink[],
    scope?: { messageID: string; partID?: string } | "page",
  ): void {
    const links = this.#links.get(parent) ?? new Map<string, HelperLink>();
    if (!links.size && !next.length) return;
    const previous = this.#beginDemandChange();
    const replaced = scope && scope !== "page" && scope.partID !== undefined
      ? links.get(linkKey(scope.messageID, scope.partID))
      : undefined;
    if (scope !== "page") {
      for (const [key, link] of links) {
        if (
          !scope || (link.messageID === scope.messageID &&
            (scope.partID === undefined || scope.partID === link.partID))
        ) links.delete(key);
      }
    }
    for (const link of next) {
      links.set(
        linkKey(link.messageID, link.partID),
        replaced?.order && !link.order
          ? { ...link, order: replaced.order }
          : link,
      );
    }
    if (links.size) this.#links.set(parent, links);
    else this.#links.delete(parent);
    if (previous) this.#changeDemand(previous);
  }

  pruneLinks(parent: SessionID, keep: (link: HelperLink) => boolean): void {
    const links = this.#links.get(parent);
    if (!links) return;
    const previous = this.#beginDemandChange();
    for (const [key, link] of links) {
      if (!keep(link)) links.delete(key);
    }
    if (!links.size) this.#links.delete(parent);
    if (previous) this.#changeDemand(previous);
  }

  #beginDemandChange(): Set<SessionID> | undefined {
    if (!this.#batch.size) return this.#demand();
    this.#priorDemand ??= this.#demand();
  }

  #changeDemand(previous: Set<SessionID>): void {
    const current = this.#demand();
    for (const child of previous) {
      if (!current.has(child)) this.options.retain(child, false);
    }
    for (const child of current) {
      if (!previous.has(child)) this.options.retain(child, true);
    }
  }

  #demand(): Set<SessionID> {
    const result = new Set<SessionID>();
    for (const links of this.#links.values()) {
      for (const link of links.values()) result.add(link.child);
    }
    return result;
  }

  activity(fact: ActivityFact) {
    const { state, at } = fact;
    this.#activity.set(fact.session, { state, at });
    this.#update(fact.session);
  }

  message(session: SessionID, fact: MessageFact) {
    const tools = new Map<string, ToolScalar>();
    for (const part of fact.parts) {
      const call = toolScalar(part);
      if (call) tools.set(part.id, call);
    }
    this.#messageScalars(session).set(fact.id, {
      start: fact.time.firstOutput ?? fact.time.created,
      end: fact.time.completed,
      tools,
    });
    this.#update(session);
  }

  remove(session: SessionID, messageID: string) {
    if (this.#messages.get(session)?.delete(messageID)) this.#update(session);
  }

  part(
    session: SessionID,
    messageID: string,
    part: PartFact | undefined,
    partID: string,
  ) {
    const call = toolScalar(part);
    let message = this.#messages.get(session)?.get(messageID);
    if (call) {
      if (!message) {
        message = { tools: new Map() };
        this.#messageScalars(session).set(messageID, message);
      }
      message.tools.set(partID, call);
    } else if (!message?.tools.delete(partID)) return;
    this.#update(session);
  }

  #messageScalars(session: SessionID): Map<string, MessageScalars> {
    let messages = this.#messages.get(session);
    if (!messages) this.#messages.set(session, messages = new Map());
    return messages;
  }

  releaseSession(session: SessionID): void {
    const previous = this.#demand();
    this.#links.delete(session);
    for (const [parent, links] of this.#links) {
      for (const [key, link] of links) {
        if (link.child === session) links.delete(key);
      }
      if (!links.size) this.#links.delete(parent);
    }
    this.#messages.delete(session);
    this.#activity.delete(session);
    this.#progress.delete(session);
    this.#unavailable.delete(session);
    this.#changeDemand(previous);
  }

  clear() {
    const previous = this.#demand();
    this.#links.clear();
    this.#activity.clear();
    this.#messages.clear();
    this.#progress.clear();
    this.#unavailable.clear();
    this.#changeDemand(previous);
  }

  summary(session: SessionID): HelperSummary | undefined {
    return this.#progress.get(session)?.summary;
  }

  /** The summary a parent shows for its linked helper. */
  display(session: SessionID): HelperSummary | undefined {
    return this.summary(session) ??
      (this.#unavailable.has(session) ? undefined : pendingHelperSummary());
  }

  unavailable(session: SessionID) {
    this.#unavailable.add(session);
    const prior = this.#progress.get(session);
    if (!prior) return;
    this.#publish(session, "unavailable", prior.summary.progress);
  }

  confirm(session: SessionID): void {
    this.#unavailable.delete(session);
    this.#update(session);
  }

  batch(session: SessionID, apply: () => void): void {
    if (this.#batch.has(session)) return apply();
    this.#batch.set(session, false);
    try {
      apply();
    } finally {
      const changed = this.#batch.get(session);
      this.#batch.delete(session);
      if (changed) this.#update(session);
      if (!this.#batch.size && this.#priorDemand) {
        const previous = this.#priorDemand;
        this.#priorDemand = undefined;
        this.#changeDemand(previous);
      }
    }
  }

  #update(session: SessionID) {
    if (this.#batch.has(session)) {
      this.#batch.set(session, true);
      return;
    }
    if (this.#unavailable.has(session)) return;
    const messages = this.#messages.get(session),
      activity = this.#activity.get(session);
    const calls = new Map<string, ToolScalar>();
    let start: number | undefined, end: number | undefined;
    for (const message of messages?.values() ?? []) {
      const { start: created, end: completed } = message;
      if (created !== undefined) start = Math.min(start ?? created, created);
      if (completed !== undefined) end = Math.max(end ?? completed, completed);
      for (const call of message.tools.values()) calls.set(call.callID, call);
    }
    const value: HelperProgress = { toolCount: calls.size };
    if (start !== undefined) {
      value.time = {
        start,
        ...(activity?.state === "ended" && (activity.at ?? end) !== undefined
          ? { end: activity.at ?? end }
          : {}),
      };
    }
    const latest = [...calls.values()].reduce<ToolScalar | undefined>(
      function executing(latest, call) {
        if (!call.running) return latest;
        return !latest ||
            (call.startedAt ?? -Infinity) >= (latest.startedAt ?? -Infinity)
          ? call
          : latest;
      },
      undefined,
    );
    if (latest) {
      value.current = {
        name: latest.name,
        title: latest.title,
        startedAt: latest.startedAt,
      };
    }
    this.#publish(
      session,
      "ready",
      knownDerived(
        value,
        "reported-helper",
        1,
        activity?.state === "ended",
        this.#progress.get(session)?.summary.progress,
      ),
    );
  }

  #publish(
    session: SessionID,
    state: HelperSummary["state"],
    progress: HelperSummary["progress"],
  ) {
    const facts = JSON.stringify({ state, progress });
    const previous = this.#progress.get(session);
    if (previous?.facts === facts) return;
    const summary: HelperSummary = {
      state,
      progress,
      revision: (previous?.summary.revision ?? 0) + 1,
    };
    this.#progress.set(session, { summary, facts });
    for (const links of this.#links.values()) {
      for (const link of links.values()) {
        if (link.child === session) this.options.publish(link, summary);
      }
    }
  }
}
