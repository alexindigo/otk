// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertStrictEquals } from "@std/assert";
import type {
  ContentOp,
  ExternalPart,
  Message,
  MessagePage,
  PublicFailure,
} from "@otk/protocol";
import { HelperStartLabels } from "../../../core/features/helper-start-labels.ts";

const model = { provider: "openai", model: "gpt-6.2-sol" };
const failure: PublicFailure = {
  code: "helper.failure",
  retry: "none",
  diagnosticID: "helper/part",
  facts: { helperStart: { model }, reason: "No route" },
};
const part: ExternalPart = {
  kind: "external",
  id: "part",
  name: "helper",
  failure,
};
const message: Message = {
  id: "message",
  sessionID: "tstv1-one",
  role: "context",
  time: { created: 1 },
  parts: [part],
};
const event = { op: "part.upsert", messageID: message.id, part } as const;
const clock = { epoch: "first", seq: 1 };
const page: MessagePage = {
  sessionID: message.sessionID,
  session: {
    id: message.sessionID,
    owner: "container",
    directory: "/work",
    title: "Test",
    projectID: "project",
    time: { created: 1, updated: 1 },
    archived: false,
  },
  version: { generation: 1, revision: 1 },
  items: [message],
  from: clock,
  clock,
  older: null,
  catchup: [{ clock, event }],
  recovering: [],
  turns: {},
  helpers: {},
};

Deno.test("helper-start labels decorate page bodies, numbered catchup, live and held without mutating raw content", () => {
  const calls: unknown[] = [];
  const labels = new HelperStartLabels((model, scope) => {
    calls.push([model, scope]);
    return "GPT-6.2 Sol";
  });
  const scope = { instance: "container", directory: "/work" };
  const decorated = {
    ...part,
    failure: {
      ...failure,
      facts: {
        ...failure.facts,
        helperStart: { model, modelLabel: "GPT-6.2 Sol" },
      },
    },
  };
  const decoratedMessage = { ...message, parts: [decorated] };
  const decoratedEvent = { ...event, part: decorated };
  const raw = structuredClone(page);
  const shown = labels.page(page);
  assertEquals(shown, {
    ...page,
    items: [decoratedMessage],
    catchup: [{ clock, event: decoratedEvent }],
  });
  assertEquals(calls, [[model, scope]]);
  assertEquals(labels.event(() => scope, event), decoratedEvent);
  assertEquals(
    labels.event(() => scope, { op: "message.upsert", message }),
    { op: "message.upsert", message: decoratedMessage },
  );
  assertEquals(labels.events(scope, page.catchup), shown.catchup);
  assertEquals(labels.messages(scope, page.items), shown.items);
  assertEquals(page, raw);
});

Deno.test("ordinary failures do not consult model catalogs and unresolved helpers retain their facts", () => {
  let reads = 0;
  const labels = new HelperStartLabels(() => {
    reads++;
    return undefined;
  });
  const unrelated: ContentOp = {
    ...event,
    part: { ...part, failure: { ...failure, facts: { reason: "Other" } } },
  };
  const scope = { instance: "container", directory: "/work" };
  assertStrictEquals(labels.event(() => scope, unrelated), unrelated);
  assertEquals(reads, 0);
  assertStrictEquals(labels.page(page), page);
  assertEquals(reads, 1);
});
