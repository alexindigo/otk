// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertStrictEquals } from "@std/assert";
import type { Message, MessagePage } from "@otk/protocol";
import { RequestFailure } from "../failures.ts";
import { createReplyCopySource, exactReplyBody } from "../reply-copy-source.ts";

const reply = {
  id: "one",
  role: "assistant",
  replyTo: "user",
  parts: [],
} as unknown as Extract<Message, { role: "assistant" }>;
const page = (items: Message[]) => ({ items }) as MessagePage;

Deno.test("only an authoritative singleton can be prepared outside paging", () => {
  const boundary = {
    turnID: "user",
    firstID: "one",
    lastID: "one",
    complete: true,
  };
  assertEquals(exactReplyBody("one", boundary), true);
  assertEquals(exactReplyBody("one", { ...boundary, firstID: "other" }), false);
  assertEquals(exactReplyBody("one", { ...boundary, complete: false }), false);
  assertEquals(exactReplyBody("one"), false);
});

Deno.test("preparing one reply joins its exact read and retains only text", async () => {
  let publications = 0;
  const ids: string[] = [];
  const body = Promise.withResolvers<MessagePage>();
  const source = createReplyCopySource((id) => {
    ids.push(id);
    return body.promise;
  }, () => publications++);
  const work = source.prepare(reply, (part) => part.id, () => true);
  assertStrictEquals(
    source.prepare(reply, (part) => part.id, () => true),
    work,
  );
  assertEquals(source.text(reply), undefined);
  body.resolve(
    page([{
      ...reply,
      parts: [{ kind: "text", id: "source", blocks: [], synthetic: false }],
    }]),
  );
  await work;
  assertEquals(ids, ["one"]);
  assertEquals(source.text(reply), "source");
  assertEquals(source.text({ ...reply }), undefined);
  assertEquals(publications, 1);
});

Deno.test("extra bodies, retired replies and unsupported adapters cannot publish text", async () => {
  for (
    const [read, current] of [
      [() => Promise.resolve(page([reply, { ...reply, id: "other" }])), true],
      [() => Promise.resolve(page([reply])), false],
      [() =>
        Promise.reject(
          new RequestFailure({
            code: "unsupported",
            retry: "none",
            diagnosticID: "fixture",
          }),
        ), true],
    ] as const
  ) {
    let publications = 0;
    const source = createReplyCopySource(read, () => publications++);
    await source.prepare(reply, () => "unexpected", () => current);
    assertEquals(source.text(reply), undefined);
    assertEquals(publications, 0);
  }
});
