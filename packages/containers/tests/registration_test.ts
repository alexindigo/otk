// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertRejects } from "@std/assert";
import { join } from "@std/path";
import { register, RegistrationMismatch } from "../registration.ts";

Deno.test("bundled registration records the admitted version and verifies it on reattach", async () => {
  const directory = await Deno.makeTempDir();
  const file = join(directory, "service.json");
  const admittedVersion = "2.17.3";
  const args = [
    file,
    "http://127.0.0.1:4096",
    "fixture-password",
    undefined,
    new AbortController().signal,
    60_000,
  ] as const;
  const response = (version: string) => () =>
    Promise.resolve(Response.json({ version, pid: 42 }));
  try {
    const admitted = await register(...args, response(admittedVersion));
    assertEquals(admitted.version, admittedVersion);
    assertEquals(JSON.parse(await Deno.readTextFile(file)), admitted);
    assertEquals(
      await register(...args, response(admittedVersion), true),
      admitted,
    );
    await assertRejects(
      () => register(...args, response("2.17.4"), true),
      RegistrationMismatch,
      `must be ${admittedVersion}`,
    );
    assertEquals(JSON.parse(await Deno.readTextFile(file)), admitted);
  } finally {
    await Deno.remove(directory, { recursive: true });
  }
});

Deno.test("bundled registration fails on the first incompatible version response", async () => {
  const directory = await Deno.makeTempDir();
  const file = join(directory, "service.json");
  const abort = new AbortController();
  let probes = 0;
  try {
    await assertRejects(
      () =>
        register(
          file,
          "http://127.0.0.1:4096",
          "fixture-password",
          undefined,
          abort.signal,
          60_000,
          () => {
            if (++probes > 1) abort.abort();
            return Promise.resolve(
              Response.json({ version: "1.19.3", pid: 42 }),
            );
          },
        ),
      RegistrationMismatch,
      "must be 2.x",
    );
    assertEquals(probes, 1);
    await assertRejects(() => Deno.stat(file), Deno.errors.NotFound);
  } finally {
    await Deno.remove(directory, { recursive: true });
  }
});
