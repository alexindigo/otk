// SPDX-License-Identifier: LGPL-3.0-only
import { testPublication } from "../../../tests/support/transcript-publication.ts";
import { assertEquals } from "@std/assert";
import { Transcript } from "../transcript.ts";
import { cfg } from "../../../tests/support/config.ts";

Deno.test("V2 unfinished text and reasoning precede their first viewer without body reads", async () => {
  const id = "opcv2-ses_unviewed", messageID = "msg_unviewed";
  const publication = testPublication(cfg().messages);
  const transcript = new Transcript({
    publication,
    client() {
      throw new Error("Unviewed native events must perform no body reads");
    },
    policy: cfg().messages,
    content() {
      assertEquals(
        publication.subscribed(id),
        true,
        "Unviewed source must not publish content",
      );
    },
    diagnostic() {},
    invalidated() {},
  });
  try {
    for (const kind of ["text", "reasoning"] as const) {
      const data = {
        sessionID: "ses_unviewed",
        assistantMessageID: messageID,
        ordinal: 0,
      };
      await transcript.event({ type: `session.${kind}.started`, data });
      await transcript.event({
        type: `session.${kind}.delta`,
        data: { ...data, delta: `Unviewed ${kind}` },
      });
      const source = publication.source(
        `${messageID}:${kind}:0`,
        id,
        messageID,
      );
      assertEquals(source, `Unviewed ${kind}`);
    }
    transcript.subscriptions(id, 1);
    publication.checkpoint(id);
    const projected = publication.overlay({
      id: messageID,
      sessionID: id,
      role: "assistant",
      time: { created: 1 },
      agent: "build",
      model: { provider: "fake", model: "scripted" },
      cost: null,
      tokens: {
        input: null,
        output: null,
        reasoning: null,
        cache: { read: null, write: null },
      },
      interrupted: false,
      parts: [],
    });
    assertEquals(projected.parts.length, 2);
    assertEquals(JSON.stringify(projected).includes("Unviewed text"), false);
    assertEquals(
      JSON.stringify(projected).includes("Unviewed reasoning"),
      true,
    );
    transcript.subscriptions(id, 0);
    await transcript.event({
      type: "session.text.ended",
      data: {
        sessionID: "ses_unviewed",
        assistantMessageID: messageID,
        ordinal: 0,
        text: "Unviewed text",
      },
    });
    assertEquals(publication.size, 1);
    await transcript.event({
      type: "session.step.ended",
      data: { sessionID: "ses_unviewed", assistantMessageID: messageID },
    });
    assertEquals(publication.size, 0);
  } finally {
    await transcript.stop();
  }
});

Deno.test("V2 acquired live source survives viewer replacement without acquiring unviewed bodies", async () => {
  const id = "opcv2-ses_retained",
    message = "msg_retained",
    part = `${message}:text:0`;
  const publication = testPublication(cfg().messages);
  const transcript = new Transcript({
    publication,
    client() {
      throw new Error("No background native reads");
    },
    policy: cfg().messages,
    content() {},
    diagnostic() {},
    invalidated() {},
  });
  try {
    transcript.subscriptions(id, 1);
    await transcript.event({
      type: "session.step.started",
      data: {
        sessionID: "ses_retained",
        assistantMessageID: message,
        agent: "build",
        model: { providerID: "fake", id: "scripted" },
      },
    });
    await transcript.event({
      type: "session.text.started",
      data: {
        sessionID: "ses_retained",
        assistantMessageID: message,
        ordinal: 0,
      },
    });
    await transcript.event({
      type: "session.text.delta",
      data: {
        sessionID: "ses_retained",
        assistantMessageID: message,
        ordinal: 0,
        delta: "prefix ",
      },
    });
    transcript.subscriptions(id, 0);
    await transcript.event({
      type: "session.text.delta",
      data: {
        sessionID: "ses_retained",
        assistantMessageID: message,
        ordinal: 0,
        delta: "suffix",
      },
    });
    transcript.subscriptions(id, 1);
    assertEquals(publication.source(part, id, message), "prefix suffix");
    assertEquals(publication.part(id, message, part)?.blocks, []);
    transcript.subscriptions(id, 0);
    await transcript.event({
      type: "session.text.ended",
      data: {
        sessionID: "ses_retained",
        assistantMessageID: message,
        ordinal: 0,
        text: "prefix suffix",
      },
    });
    await transcript.event({
      type: "session.step.ended",
      data: { sessionID: "ses_retained", assistantMessageID: message },
    });
    assertEquals(publication.size, 0);
  } finally {
    await transcript.stop();
  }
});
