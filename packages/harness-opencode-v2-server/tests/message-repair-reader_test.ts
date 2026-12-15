// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertRejects } from "@std/assert";
import type {
  MessagesGetInput,
  MessagesGetResult,
  SessionID,
} from "@otk/contract";
import { IndexStore } from "../../../core/index/store.ts";
import { tempDir, test } from "../../../tests/support/resources.ts";
import { v2TerminalReader } from "../../../tests/support/v2-terminal-reader.ts";
import { parseSourceRef } from "../native-source.ts";
import { requestOutcome } from "../classify.ts";
import { V2RequestRetention } from "../request-retention.ts";

test("managed messages.get carries an exact body and keeps SQL context, cutoff and keyed absence", async function managedMessageRepair() {
  const root = await tempDir("managed-message-repair-");
  const serviceFile = `${root}/service.json`;
  const { db, digest } = v2TerminalReader(root, serviceFile, new IndexStore());
  const { signal } = new AbortController();
  const sessionID = "ses_one";
  const id = `opcv2-${sessionID}` as SessionID;
  const messageID = "msg_repair";
  const body = "Exact repair body \u2014 ".repeat(4096);
  const path = `/api/session/${sessionID}`;
  const messagePath = `${path}/message/`;
  const requests: string[] = [];
  let cutoff: string | undefined;
  const server = Deno.serve(
    { hostname: "127.0.0.1", port: 0, onListen() {} },
    function respond(request) {
      const pathname = new URL(request.url).pathname;
      if (pathname === "/api/info") {
        return Response.json({ version: "2.2.6", pid: 42 });
      }
      if (pathname === "/api/project") {
        return Response.json([{ id: "p", canonical: "/fixture" }]);
      }
      requests.push(pathname);
      if (pathname === path) {
        return Response.json({
          data: {
            id: sessionID,
            title: "Repair",
            projectID: "p",
            location: { directory: "/fixture" },
            time: { created: 1, updated: 2 },
            revert: cutoff ? { messageID: cutoff } : undefined,
          },
        });
      }
      if (pathname === `${messagePath}${messageID}`) {
        return Response.json({
          data: {
            id: messageID,
            type: "user",
            text: body,
            time: { created: 1 },
          },
        });
      }
      if (pathname.startsWith(messagePath)) {
        return Response.json({
          _tag: "MessageNotFoundError",
          sessionID: pathname.endsWith("msg_missing") ? sessionID : "ses_other",
          messageID: pathname.slice(messagePath.length),
        }, { status: 404 });
      }
      return new Response(null, { status: 503 });
    },
  );
  async function read(key: string) {
    const result = await digest.readMember({
      member: "messages.get",
      input: { id, messageID: key } satisfies MessagesGetInput,
    }, signal);
    assert(result.served);
    return result.value as MessagesGetResult;
  }
  try {
    db.exec(`
      CREATE TABLE session_part(message_id TEXT, session_id TEXT,
        ordinal INTEGER, type TEXT, call_id TEXT, data TEXT);
      INSERT INTO project VALUES ('p','/fixture');
      INSERT INTO session_v2 VALUES
        ('ses_one','p','/fixture',NULL,1,2,NULL,NULL,'Repair');
      INSERT INTO session_message VALUES
        ('msg_selected','ses_one','agent-switched',10,4,4,'{"agent":"guide"}'),
        ('msg_repair','ses_one','user',12,1,1,'{}');
    `);
    await Deno.writeTextFile(
      serviceFile,
      JSON.stringify({
        url: `http://127.0.0.1:${server.addr.port}`,
        version: "2.2.6",
        pid: 42,
      }),
    );
    const { message } = await read(messageID);
    assert(message);
    assertEquals(message.id, messageID);
    assertEquals(message.sourceOrder, 12);
    assertEquals(message.agent, "guide");
    assertEquals(message.origin, undefined);
    assertEquals(message.correlation, messageID);
    assert(message.source?.ref);
    assertEquals(parseSourceRef(message.source.ref).origin, "message");
    const [part] = message.parts;
    assert(part.kind === "text");
    assertEquals(part.text, body);
    assertEquals(requests.splice(0), [`${messagePath}${messageID}`, path]);

    cutoff = messageID;
    assertEquals(await read(messageID), {});
    assertEquals(requests.splice(0), [`${messagePath}${messageID}`, path]);

    assertEquals(await read("msg_missing"), {});
    assertEquals(requests.splice(0), [`${messagePath}msg_missing`]);
    const error = await assertRejects(() => read("msg_wrong_scope"));
    assert(error instanceof Error && "outcome" in error && "code" in error);
    assertEquals(error.outcome, "unavailable");
    assertEquals(error.code, "native.unavailable");
    assertEquals(requests, [`${messagePath}msg_wrong_scope`]);
    requests.length = 0;

    const ledger = new V2RequestRetention(() => digest.adapterStorage);
    const requestID = "form_one";
    const settledID = `request:${requestID}`;
    await ledger.put({
      id: requestID,
      sessionID: id,
      outcome: requestOutcome(
        {
          type: "form.cancelled",
          created: 2,
          data: { id: requestID, sessionID },
        },
        id,
        requestID,
        undefined,
      ),
      position: { after: 12, rank: 1, basis: "stream" },
    });
    const { message: settled } = await read(settledID);
    assert(settled);
    assertEquals(settled.id, settledID);
    assertEquals(settled.sourceOrder, 12.5);
    assertEquals(settled.parts[0].activity?.title, "Form cancelled");
    assertEquals(await read("request:missing"), {});
    await ledger.cutoff(id, 12);
    assertEquals(await read(settledID), {});
    assertEquals(requests, []);
  } finally {
    await digest.stop();
    await server.shutdown();
    db.close();
  }
});
