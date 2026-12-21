// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { createImageDriftChecker } from "../image.ts";

Deno.test("image drift compares the current tag with the image cached per container ID", async () => {
  const calls: (readonly string[])[] = [];
  const ref = "localhost/dev:current";
  const signal = new AbortController().signal;
  let localImage = "old";
  const checker = createImageDriftChecker((args, options) => {
    calls.push(args);
    assertEquals(options?.signal, signal);
    const image = args[0] === "image" ? localImage : args[4];
    return Promise.resolve({ code: 0, stdout: `${image}\n`, stderr: "" });
  });
  assertEquals(await checker.drifted("old", ref, signal), false);
  localImage = "new";
  assertEquals(await checker.drifted("old", ref, signal), true);
  assertEquals(await checker.drifted("new", ref, signal), false);
  assertEquals(
    await checker.drifted("new", `${ref}@sha256:abcd`, signal),
    false,
  );
  const inspectTag = ["image", "inspect", "--format", "{{.Id}}", ref];
  assertEquals(calls, [
    ["container", "inspect", "--format", "{{.Image}}", "old"],
    inspectTag,
    inspectTag,
    ["container", "inspect", "--format", "{{.Image}}", "new"],
    inspectTag,
  ]);
});

Deno.test("image drift is unknown on inspection failure and retries a failed container read", async () => {
  let containerReads = 0;
  let tagReads = 0;
  const checker = createImageDriftChecker((args) => {
    if (args[0] === "container") {
      const firstRead = ++containerReads === 1;
      return Promise.resolve({
        code: firstRead ? 125 : 0,
        stdout: "old",
        stderr: "",
      });
    }
    tagReads++;
    if (tagReads === 1) return Promise.reject(new Error("not available"));
    return Promise.resolve({
      code: 0,
      stdout: tagReads === 2 ? "\n" : "new",
      stderr: "",
    });
  });
  for (const expected of [false, false, false, true]) {
    assertEquals(await checker.drifted("container", "image:tag"), expected);
  }
  assertEquals(containerReads, 2);
  assertEquals(tagReads, 3);
});

Deno.test("overlapping drift checks share the first container image read", async () => {
  const inspection = Promise.withResolvers<void>();
  let containerReads = 0;
  const checker = createImageDriftChecker(async (args) => {
    if (args[0] === "container") {
      containerReads++;
      await inspection.promise;
    }
    return { code: 0, stdout: "same", stderr: "" };
  });
  const checks = [
    checker.drifted("same-container", "first:tag"),
    checker.drifted("same-container", "second:tag"),
  ];
  inspection.resolve();
  assertEquals(await Promise.all(checks), [false, false]);
  assertEquals(containerReads, 1);
});
