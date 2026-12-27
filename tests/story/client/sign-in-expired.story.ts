// SPDX-License-Identifier: LGPL-3.0-only
/** OTK no longer accepts the browser's sign-in while the user is working. They
 * mistype the password, sign in, and continue where they were.
 *
 * Browser assertions this covers (P8 may trim them from the browser specs):
 * - transport/auth `transport.password-login`: a wrong password is refused and
 *   the page keeps asking; the right one connects.
 * - transport/server-discovery
 *   `transport.failed-login-session-check-retains-reconnect-not-a-stale-cookie-diagnosis`:
 *   when the check after an accepted sign-in gets no answer, the page
 *   reconnects by itself and never blames the browser's cookies.
 */
import { assertEquals, assertRejects } from "@std/assert";
import { HttpReadFailure, RequestFailure, type Selection } from "@otk/client";
import type { OutboxPrompt } from "@otk/protocol";
import { manualEnvironment } from "../../support/manual-environment.ts";
import { manualHistory } from "../../support/manual-history.ts";
import { clientPage } from "../kit/client-page.ts";
import { composer } from "../kit/composer.ts";
import { FakeHost, hostFailure } from "../kit/fake-host.ts";
import { step, story } from "../kit/story.ts";
import { drain, outcome, until } from "../kit/waits.ts";
import { workspace } from "../kit/workspace.ts";

const target: Selection = { sidecarId: "local", sessionID: "tstv1-signed-out" };

Deno.test("an expired sign-in keeps the user's work and sends it after signing in", async () => {
  const environment = manualEnvironment({ now: 1_000 });
  const history = manualHistory();
  const host = new FakeHost({ now: environment.now, authType: "password" });
  const server = workspace(host, {
    directory: "/project",
    sessions: [{ id: target.sessionID }],
    tasks: { task: [target.sessionID] },
    opened: [target.sessionID],
  });
  host.on("login", {
    reply: (call) => {
      const { password } = call.params as { password: string };
      if (password !== "secret") {
        return { error: hostFailure("auth.credentials") };
      }
      host.setSignedIn(true);
      return { result: { ok: true } };
    },
  });
  host.on("session.outbox.enqueue", {
    reply: (call) => ({
      result: {
        messageID: (call.params as OutboxPrompt).messageID,
        state: { phase: "admitted" },
      },
    }),
  });

  const page = clientPage({ environment, host, history });
  const box = composer(() => page, target);
  const login = (password: string) =>
    outcome(
      page.client.sidecars.connection("local").login({
        username: "user",
        password,
      }),
      "the answer to the sign-in",
    );
  const local = () => page.client.sidecars.state.list[0];
  const wait = <T>(read: () => T, awaited: string) =>
    until(read, awaited, {
      observe: () => ({
        server: [local().status, local().error],
        held: box.held(),
        calls: host.calls.map(({ method, status }) => [method, status]),
      }),
      abort: () => host.violation(),
    });
  const connected = async (socket: number) => {
    await wait(() => host.connected === socket, `welcomed socket ${socket}`);
    server.baseline();
  };
  const asked = () => host.calls.filter(({ transport }) => transport === "ws");
  let sentID = "", draftID = "", before = 0;
  /** What the user wrote, and where they are. */
  const assertKept = () => {
    assertEquals(box.held(), [
      { id: sentID, phase: "sending", text: "sent while signed out" },
      { id: draftID, phase: "draft", text: "still typing" },
    ]);
    assertEquals(history.location.hash, `#/local/${target.sessionID}`);
    assertEquals(
      page.client.session.state.selection?.sessionID,
      target.sessionID,
    );
    assertEquals(asked().length, before, "nothing is asked before sign-in");
  };

  await story("an expired sign-in", {
    host,
    cleanup: [() => page.close()],
  }, [
    step("work in a session", async () => {
      await page.start();
      await connected(1);
      page.client.navigation.requestOpen(target);
      await wait(() => {
        const { session } = page.client;
        return session.state.selection?.sessionID === target.sessionID &&
          session.state.continuity === "ready" && !session.state.loading;
      }, "the session");
      await drain();
    }),
    step("the sign-in expires and OTK asks for it again", async () => {
      host.setSignedIn(false);
      host.disconnect();
      before = asked().length;
      environment.advance(1_000);
      await wait(() => local().status === "login required", "the sign-in form");
      assertEquals([local().authType, local().error], ["password", undefined]);
      sentID = box.write("sent while signed out");
      assertEquals(
        (await outcome(box.send(), "the browser to take it")).kind,
        "accepted",
      );
      draftID = box.write("still typing");
      assertKept();
    }),
    step("a wrong password is refused and changes nothing else", async () => {
      await assertRejects(() => login("wrong"), RequestFailure);
      assertEquals(local().status, "login required");
      environment.advance(60_000);
      await drain();
      assertEquals(host.connections.length, 1, "the page waits for the user");
      assertKept();
    }),
    step("the check after the right password gets no answer", async () => {
      host.loseNext("session");
      await assertRejects(() => login("secret"), HttpReadFailure);
      assertEquals([local().status, local().error], [
        "reconnecting",
        undefined,
      ]);
      assertKept();
    }),
    step(
      "the page reconnects by itself and sends the prompt once",
      async () => {
        // The second attempt in a row waits twice as long.
        environment.advance(2_000);
        await connected(2);
        await wait(() => box.held().length === 1, "the receipt");
        const [call, ...repeats] = host.callsTo("session.outbox.enqueue");
        assertEquals(repeats, []);
        assertEquals((call.params as OutboxPrompt).messageID, sentID);
        assertEquals(box.held(), [
          { id: draftID, phase: "draft", text: "still typing" },
        ]);
        assertEquals(local().status, "connected");
        assertEquals(host.callsTo("login").length, 2);
      },
    ),
  ]);
});
