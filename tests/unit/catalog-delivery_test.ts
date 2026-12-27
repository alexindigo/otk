// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import {
  catalogDeliveryPart,
  deliverBehind,
} from "../browser/fixtures/catalog-delivery.ts";

const chunk = (kind: string) => ({ t: "catalog.chunk", kind });
const reply = { t: "request.result" };
const demand = (...kinds: string[]) => ({
  method: "catalogs.demand",
  params: { kinds },
});

Deno.test("a catalog delivery is a kind's chunks and the replies to its demands", () => {
  assertEquals(
    catalogDeliveryPart(chunk("files"), undefined, ["files"]),
    "chunk",
  );
  assertEquals(
    catalogDeliveryPart(reply, demand("models", "files"), ["files"]),
    "reply",
  );
  assertEquals(
    catalogDeliveryPart(chunk("models"), undefined, ["files"]),
    undefined,
  );
  assertEquals(
    catalogDeliveryPart(reply, demand("models"), ["files"]),
    undefined,
  );
  assertEquals(catalogDeliveryPart(chunk("files"), undefined, []), undefined);
  assertEquals(catalogDeliveryPart(reply, demand("files"), []), undefined);
});

Deno.test("without named kinds every catalog delivery counts, and nothing else", () => {
  assertEquals(catalogDeliveryPart(chunk("models"), undefined), "chunk");
  assertEquals(catalogDeliveryPart(reply, demand("models")), "reply");
  assertEquals(
    catalogDeliveryPart(reply, { method: "catalogs.watch" }),
    undefined,
  );
  assertEquals(
    catalogDeliveryPart({ t: "catalog.snapshot" }, undefined),
    undefined,
  );
  assertEquals(catalogDeliveryPart(reply, undefined), undefined);
});

Deno.test("a reply is delivered in its order of arrival behind the held chunks", () => {
  const delivered: string[] = [];
  const entry = (name: string) => ({
    deliver: () => {
      delivered.push(name);
    },
  });
  const held: { deliver(): void }[] = [];
  assertEquals(deliverBehind(held, entry("early").deliver), false);
  held.push(entry("chunk 1"));
  assertEquals(deliverBehind(held, entry("reply 1").deliver), true);
  assertEquals(deliverBehind(held, entry("reply 2").deliver), true);
  held.push(entry("chunk 2"));
  assertEquals(deliverBehind(held, entry("reply 3").deliver), true);
  assertEquals(held.length, 2);
  for (const { deliver } of held) deliver();
  assertEquals(delivered, [
    "chunk 1",
    "reply 1",
    "reply 2",
    "chunk 2",
    "reply 3",
  ]);
});
