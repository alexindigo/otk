// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { ExternalToolSignIns } from "../external-tool-signins.ts";

Deno.test("tool snapshots do not join probes and reject a retired result", async () => {
  const first = Promise.withResolvers<"signed-in">();
  const second = Promise.withResolvers<"signed-out">();
  let calls = 0;
  let generation = 1;
  const owner = new ExternalToolSignIns(
    [{
      id: "test",
      name: "Tool",
      description: "Uses this instance",
      probe: () => ++calls === 1 ? first.promise : second.promise,
    }],
    () => generation,
    () => {},
  );
  assertEquals(owner.snapshot("test")?.state, "checking");
  const a = owner.refresh("test");
  assertEquals(owner.refresh("test"), a);
  generation++;
  const b = owner.refresh("test");
  first.resolve("signed-in");
  await a;
  assertEquals(owner.snapshot("test")?.state, "checking");
  second.resolve("signed-out");
  await b;
  assertEquals(owner.snapshot("test")?.state, "signed-out");
});

Deno.test("external tool remembers last-good after a failed refresh", async () => {
  let pass = true;
  const owner = new ExternalToolSignIns(
    [{
      id: "test",
      name: "Tool",
      description: "Uses this instance",
      probe: () =>
        pass ? Promise.resolve("signed-in") : Promise.reject("offline"),
    }],
    () => 1,
    () => {},
  );
  await owner.refresh("test");
  pass = false;
  const refresh = owner.refresh("test");
  assertEquals(owner.snapshot("test")?.state, "checking");
  assertEquals(owner.snapshot("test")?.lastGood, "signed-in");
  await refresh;
  assertEquals(owner.snapshot("test")?.state, "unavailable");
  assertEquals(owner.snapshot("test")?.lastGood, "signed-in");
});
