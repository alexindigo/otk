// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertRejects } from "@std/assert";
import type { AssistantMessage } from "@otk/protocol";
import { HeldTranscripts } from "@otk/store";
import { HeldTranscriptWindow } from "../../../core/features/held-transcripts.ts";
import {
  packHeldContent,
  packHeldPage,
  rawHeldContent,
  rawHeldPage,
} from "../../../core/held-transcript-input.ts";
import { openApplicationDurableStore } from "../../../core/storage/durable-store.ts";
import { tempDir, test } from "../../support/resources.ts";

test("held transcript mutations are visible only after commit and cannot restore a retired generation", async function retainAcknowledgedWindow() {
  const writer = await openApplicationDurableStore({
    statePath: await tempDir("worker-held-"),
    busyms: 0,
    reads: (q) => new HeldTranscriptWindow(new HeldTranscripts(q)),
  });
  const session = { instanceID: "host", sessionID: "tstv1-held" };
  const message: AssistantMessage = {
    id: "message",
    sessionID: session.sessionID,
    role: "assistant",
    agent: "fixture",
    model: { provider: "fixture", model: "scripted" },
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created: 1 },
    cost: 0,
    interrupted: false,
    parts: [],
  };
  const page = packHeldPage(rawHeldPage({ items: [message], older: null }));
  try {
    const loading = writer.execute({
      name: "heldTranscript.newest",
      input: { session, page, generation: 0 },
    });
    assertEquals(writer.read.messages(session), []);
    await loading;
    assertEquals(writer.read.messages(session), [message]);

    const removal = rawHeldContent({
      op: "message.remove",
      messageID: message.id,
    })!;
    await writer.execute({
      name: "heldTranscript.content",
      input: { session, existing: true, operation: packHeldContent(removal) },
    });
    assertEquals(writer.read.messages(session), []);
    await writer.execute({
      name: "heldTranscript.newest",
      input: { session, page, generation: 0 },
    });
    await assertRejects(() =>
      writer.execute({
        name: "heldTranscript.content",
        input: { session, existing: true, operation: "not JSON" },
      })
    );
    assertEquals(writer.read.messages(session), [message]);

    const deleting = writer.execute({
      name: "heldTranscript.lifetime",
      input: { session, deleted: true },
    });
    assertEquals(writer.read.messages(session), [message]);
    assertEquals(writer.read.directory.generation(session), 0);
    assertEquals((await deleting).value, { state: "deleted", generation: 1 });
    assertEquals(writer.read.messages(session), []);
    await writer.execute({
      name: "heldTranscript.lifetime",
      input: { session, deleted: false },
    });
    await writer.execute({
      name: "heldTranscript.newest",
      input: { session, page, generation: 0 },
    });
    assertEquals(writer.read.messages(session), []);
    assertEquals(writer.read.directory.generation(session), 2);
    await writer.execute({
      name: "heldTranscript.newest",
      input: { session, page, generation: 2 },
    });
    await writer.execute({
      name: "heldTranscript.invalidate",
      input: { session, repair: { kind: "message", messageID: message.id } },
    });
    assertEquals(writer.read.messages(session), []);
  } finally {
    await writer.close();
  }
});
