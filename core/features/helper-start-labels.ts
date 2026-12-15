// SPDX-License-Identifier: LGPL-3.0-only
import type {
  ClockedContent,
  ContentOp,
  Message,
  MessagePage,
  ModelRef,
  Part,
} from "@otk/protocol";

type Scope = { instance?: string; directory?: string };
type Resolve = (model: ModelRef, scope: Scope) => string | undefined;
type Label = (model: ModelRef) => string | undefined;

function projectRows<T>(rows: T[], project: (row: T) => T): T[] {
  let projected: T[] | undefined;
  for (let i = 0; i < rows.length; i++) {
    const row = project(rows[i]);
    if (!projected && row !== rows[i]) projected = rows.slice(0, i);
    projected?.push(row);
  }
  return projected ?? rows;
}

function projectPart(part: Part, label: Label): Part {
  if (part.kind !== "external") return part;
  const failure = part.failure, facts = failure?.facts;
  const helperStart = facts?.helperStart;
  if (!failure || !helperStart) return part;
  const modelLabel = label(helperStart.model);
  return modelLabel === undefined ? part : {
    ...part,
    failure: {
      ...failure,
      facts: { ...facts, helperStart: { ...helperStart, modelLabel } },
    },
  };
}

function projectMessage(message: Message, label: Label): Message {
  const parts = projectRows(message.parts, (part) => projectPart(part, label));
  return parts === message.parts ? message : { ...message, parts };
}

function projectEvent(event: ContentOp, label: Label): ContentOp {
  if (event.op === "part.upsert") {
    const part = projectPart(event.part, label);
    if (part !== event.part) return { ...event, part };
  } else if (event.op === "message.upsert") {
    const message = projectMessage(event.message, label);
    if (message !== event.message) return { ...event, message };
  }
  return event;
}

function projectEvents(
  events: ClockedContent[],
  label: Label,
): ClockedContent[] {
  return projectRows(events, (row) => {
    const event = projectEvent(row.event, label);
    return event === row.event ? row : { ...row, event };
  });
}

/** Delivery decoration never enters the content owner, durable window or replay buffer. */
export class HelperStartLabels {
  constructor(readonly resolve: Resolve) {}

  #labels(scope: Scope): Label {
    // Catchup and the page can carry the same fact; look it up once per delivery.
    let labels: Map<string, string | undefined> | undefined;
    return (model) => {
      labels ??= new Map();
      const key = JSON.stringify([model.provider, model.model]);
      if (!labels.has(key)) labels.set(key, this.resolve(model, scope));
      return labels.get(key);
    };
  }

  page(page: MessagePage): MessagePage {
    const label = this.#labels({
      instance: page.session.owner,
      directory: page.session.directory,
    });
    const items = projectRows(page.items, (row) => projectMessage(row, label));
    const catchup = projectEvents(page.catchup, label);
    return items === page.items && catchup === page.catchup
      ? page
      : { ...page, items, catchup };
  }

  messages(scope: Scope, items: Message[]): Message[] {
    const label = this.#labels(scope);
    return projectRows(items, (row) => projectMessage(row, label));
  }

  event(scope: () => Scope, event: ContentOp): ContentOp {
    return projectEvent(event, (model) => this.resolve(model, scope()));
  }

  events(scope: Scope, events: ClockedContent[]): ClockedContent[] {
    return projectEvents(events, this.#labels(scope));
  }
}
