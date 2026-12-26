// SPDX-License-Identifier: LGPL-3.0-only
/** Prompt recall from transcripts the real `claude` wrote, started by path:
 * see `real-live.ts`. */
import { assertEquals } from "@std/assert";
import { bash, realAdapter, say } from "./adapter-real.ts";
import { call } from "./fixture.ts";

const pixel =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

Deno.test("earlier prompts of all sessions come back, with their attachments", async () => {
  await using otk = await realAdapter(
    ({ result, prompt }) =>
      prompt.includes("run") && !result
        ? bash("sleep 1; echo ok")
        : say("Yes."),
    { permissions: { allow: ["Bash"] } },
  );
  await otk.place.plainClaude("-p", "typed in the terminal");
  const id = await otk.create();
  await otk.send(id, "look at this", {
    parts: [
      { kind: "text", text: "look at this" },
      {
        kind: "file",
        source: "upload",
        mime: "image/png",
        name: "a.png",
        dataBase64: pixel,
      },
    ],
  });
  await otk.until(() => otk.ended(id));
  await otk.send(id, "run it");
  await otk.until(() =>
    otk.of("transcript").some(({ upsert }) =>
      upsert?.parts?.some(({ part }) => part.call?.status === "running")
    )
  );
  await otk.send(id, "and this too", { delivery: "steer" });
  await otk.until(() => otk.ended(id));
  await otk.restart();
  const { history } = otk.adapter.capabilities;
  const workspace = { kind: "directory", path: otk.place.project };
  const { items } = await history!.list!({ workspace }, call());
  assertEquals(items.map(({ input }) => input), [
    "and this too",
    "run it",
    "look at this",
    "typed in the terminal",
  ]);
  const [image] = items[2].parts;
  const ref = { message: image.messageID!, part: image.partID! };
  assertEquals(
    (await history!.attachments!({ refs: [ref] }, call())).items[0].attachment,
    { name: "Image", mime: "image/png", dataBase64: pixel },
  );
  const prompt = (await otk.history(id))[0];
  assertEquals(
    (await history!.entry!({ id, message: prompt.id }, call())).entry,
    items[2],
  );
  // Sent again from the transcript, as the composer does after a recall.
  await otk.send(id, "again", {
    parts: [{ kind: "text", text: "again" }, {
      kind: "file",
      source: "history",
      ...ref,
    }],
  });
  await otk.until(() => otk.ended(id));
  assertEquals(
    (await otk.history(id)).findLast(({ role }) => role === "user")?.parts.map(
      ({ kind }) => kind,
    ),
    ["text", "file"],
  );
});
