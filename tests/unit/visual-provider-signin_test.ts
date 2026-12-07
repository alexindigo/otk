// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { visualCtaProvider } from "../support/visual-cta-provider.ts";

Deno.test("provider sign-in scene isolates one fake method without changing existing fixtures", async () => {
  let offered: "key" | "oauth" | undefined;
  const port = visualCtaProvider(Date.now() + 60_000, () => offered);
  const methods = async () =>
    (await port.list({}))[0].methods.map((m) => m.kind);
  assertEquals(await methods(), ["key", "oauth"]);
  offered = "key";
  assertEquals(await methods(), ["key"]);
  offered = "oauth";
  assertEquals(await methods(), ["oauth"]);
});
