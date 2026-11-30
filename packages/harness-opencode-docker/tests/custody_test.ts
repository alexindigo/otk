// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertRejects } from "@std/assert";
import { join } from "@std/path";
import { bindLegacyOther, legacyOtherCustody } from "../mod.ts";

Deno.test("legacy custody is explicit, idempotent and exclusive", async () => {
  const home = await Deno.makeTempDir();
  const owner = join(home, "owner"), rival = join(home, "rival");
  const control = join(home, ".local/share/otk/instances/other/otk");
  const env = { HOME: home };
  try {
    assertEquals(await legacyOtherCustody(owner, env), "absent");
    await Promise.all(
      [owner, rival, control].map((path) =>
        Deno.mkdir(path, { recursive: true })
      ),
    );
    assertEquals(await legacyOtherCustody(owner, env), "unbound");
    const [a, b] = await Promise.allSettled([
      bindLegacyOther(owner, env),
      bindLegacyOther(rival, env),
    ]);
    assertEquals(
      [a, b].filter(({ status }) => status === "fulfilled").length,
      1,
    );
    const [won, lost] = a.status === "fulfilled"
      ? [owner, rival]
      : [rival, owner];
    const witness = join(control, "custody.json");
    const before = await Deno.stat(witness);
    await bindLegacyOther(won, env);
    assertEquals((await Deno.stat(witness)).ino, before.ino);
    assertEquals(await legacyOtherCustody(won, env), "owned");
    assertEquals(await legacyOtherCustody(lost, env), "foreign");
    await assertRejects(
      () => bindLegacyOther(lost, env),
      Error,
      "another OTK state directory",
    );
    await Deno.writeTextFile(witness, "{}");
    assertEquals(await legacyOtherCustody(won, env), "unbound");
    await assertRejects(() => bindLegacyOther(won, env));
  } finally {
    await Deno.remove(home, { recursive: true });
  }
});
