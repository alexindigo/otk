// SPDX-License-Identifier: LGPL-3.0-only
/** The parts every revert story shares: a page with a reverted session and
 * another one, what the user does there, and what the client owners show. Pass
 * nothing about the outcome; stories script the host and assert. */
import { assert } from "@std/assert";
import type { Selection } from "@otk/client";
import { manualEnvironment } from "../../support/manual-environment.ts";
import { manualHistory } from "../../support/manual-history.ts";
import { type ClientPage, clientPage } from "./client-page.ts";
import { composer } from "./composer.ts";
import { conversation, REVERT_CAPABILITIES } from "./conversation.ts";
import { FakeHost } from "./fake-host.ts";
import { outcome, until } from "./waits.ts";
import { workspace } from "./workspace.ts";

const directory = "/project";

export function revertPage(name: string) {
  const target: Selection = { sidecarId: "local", sessionID: `tstv1-${name}` };
  const other: Selection = {
    sidecarId: "local",
    sessionID: `tstv1-${name}-other`,
  };
  const environment = manualEnvironment({ now: 1_000 });
  const history = manualHistory();
  const host = new FakeHost({
    now: environment.now,
    capabilities: REVERT_CAPABILITIES,
  });
  const sessions = [target.sessionID, other.sessionID];
  const server = workspace(host, {
    directory,
    sessions: sessions.map((id) => ({ id })),
    tasks: { task: sessions },
    opened: sessions,
  });
  const talk = conversation(host, { sessionID: target.sessionID, directory });
  const open = () => clientPage({ environment, host, history });
  let page: ClientPage = open();
  let sockets = 0;

  const wait = <T>(read: () => T, awaited: string) =>
    until(read, awaited, {
      observe: () => ({
        phase: page.client.revert.state.phase,
        shown: shown(),
        composer: typed(),
        reports: page.reports,
        calls: host.calls.slice(-12).map(({ method, status }) => [
          method,
          status,
        ]),
      }),
      abort: () => host.violation(),
    });
  const shown = () =>
    page.client.session.state.content.messages.map(({ id }) => id);
  const typed = (session = target) =>
    page.client.drafts.current(`${session.sidecarId}/${session.sessionID}`)
      .input;
  const view = async (session: Selection) => {
    page.client.navigation.requestOpen(session);
    await wait(() => {
      const { state } = page.client.session;
      return state.selection?.sessionID === session.sessionID &&
        state.continuity === "ready" && !state.loading;
    }, `${session.sessionID} on screen`);
  };
  const connect = async () => {
    const socket = ++sockets;
    await wait(() => host.connected === socket, `welcomed socket ${socket}`);
    server.baseline();
  };

  return {
    target,
    other,
    environment,
    host,
    /** The conversation as the server holds it. */
    talk,
    get page() {
      return page;
    },
    get client() {
      return page.client;
    },
    composer: composer(() => page, target),
    otherComposer: composer(() => page, other),
    wait,
    /** Messages of the session on screen. */
    shown,
    /** The composer's text for a session; the reverted one by default. */
    typed,
    view,
    /** Load the page and open the session. */
    async start() {
      await page.start();
      await connect();
      await view(target);
    },
    async reload() {
      page.close();
      page = open();
      await page.start();
      await connect();
      await view(target);
    },
    close: () => page.close(),
    /** Ask to revert to a prompt; nothing is sent before it is confirmed. */
    async ask(messageID: string) {
      await outcome(page.client.revert.revertTo(messageID), "the review");
      assert(
        page.client.revert.state.phase === "confirming",
        `reverting to ${messageID} asks for a confirmation`,
      );
    },
    /** Wait for the revert strip to reach a phase. */
    phase: (phase: string) =>
      wait(
        () => page.client.revert.state.recordState?.phase === phase,
        `a ${phase} revert`,
      ),
    /** How often the page asked the server for this. */
    count: (method: string) => host.callsTo(method).length,
  };
}
