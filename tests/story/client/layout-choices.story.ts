// SPDX-License-Identifier: LGPL-3.0-only
/** The user folds and unfolds a side panel while saves are slow, reloads,
 * uses a second page and has a save refused. The panel always shows the last
 * choice made anywhere, never an older one on its way back.
 *
 * Covers, from the browser specs:
 * - sessions.panel-rail-survives-unconfirmed-save: the choice waiting behind
 *   an unanswered save survives a reload and is saved once.
 * - sessions.layout-own-echo-never-reverts-and-another-tab-applies.
 * - sessions.panel-replay-yields-to-a-newer-tab: an unanswered choice yields
 *   after a reload to a newer one saved elsewhere, without a notice.
 * - sessions.panel-save-rejection-keeps-choice-and-offers-retry: Retry is a
 *   new request for the same choice. */
import { assertEquals, assertNotEquals } from "@std/assert";
import type { OperationReport } from "@otk/client";
import {
  DEFAULT_PREFS,
  LAYOUT_SUPERSEDED,
  type RpcParams,
  type ShellLayoutCommit,
} from "@otk/protocol";
import { manualEnvironment } from "../../support/manual-environment.ts";
import { manualHistory } from "../../support/manual-history.ts";
import { type ClientPage, clientPage } from "../kit/client-page.ts";
import {
  FakeHost,
  type HostCall,
  hostFailure,
  type HostReply,
} from "../kit/fake-host.ts";
import { step, story } from "../kit/story.ts";
import { DEFAULT_TURNS, until } from "../kit/waits.ts";
import { workspace } from "../kit/workspace.ts";

/** The server's saved choice, and which request made it. */
function savedPanel(host: FakeHost) {
  let collapsed = false, order = 0;
  let request: ShellLayoutCommit["request"] = null;
  const save = (value: boolean, by: ShellLayoutCommit["request"]) => {
    collapsed = value;
    order++;
    request = by;
  };
  return {
    collapsed: () => collapsed,
    /** Another page saves a choice. */
    choose: (value: boolean) =>
      save(value, { clientID: "another-page", key: `choice-${order}` }),
    /** Save a page's choice unless a newer one was saved since it was made. */
    apply(call: HostCall): HostReply {
      const { leftCollapsed, expectedLayout } = call.params as RpcParams<
        "layout.patch"
      >;
      if (expectedLayout!.order < order) {
        return { error: hostFailure(LAYOUT_SUPERSEDED) };
      }
      const { clientID, key } = call.ref!;
      save(leftCollapsed!, { clientID, key });
      return { result: {} };
    },
    publish: () =>
      host.push({
        t: "prefs",
        prefs: {
          ...DEFAULT_PREFS,
          shellLayout: {
            ...DEFAULT_PREFS.shellLayout,
            leftCollapsed: collapsed,
          },
        },
        layoutCommits: {
          epoch: "story",
          fields: { leftCollapsed: { order, request } },
        },
      }),
  };
}

Deno.test("a panel keeps the last choice through slow, repeated and refused saves", async () => {
  const environment = manualEnvironment({ now: 1_000 });
  const history = manualHistory();
  const host = new FakeHost({ now: environment.now });
  const server = workspace(host, {
    directory: "/project",
    sessions: [],
    tasks: {},
  });
  const saved = savedPanel(host);
  let page: ClientPage = clientPage({ environment, host, history });

  const shown = () => page.client.resources.shellLayout().leftCollapsed;
  /** Every change of what the panel shows since the last check. */
  let changes: boolean[] = [], last = false;
  const watch = () => {
    last = shown();
  };
  const look = () => {
    if (shown() === last) return;
    changes.push(last = shown());
  };
  /** Let everything settle, looking at the panel after every turn. */
  const panelShows = async (...expected: boolean[]) => {
    for (let turn = 0; turn < DEFAULT_TURNS; turn++) {
      look();
      await Promise.resolve();
    }
    assertEquals(changes, expected);
    changes = [];
  };
  const choose = (collapsed: boolean) => {
    void page.client.resources.layout({ leftCollapsed: collapsed });
    look();
  };
  const saves = () =>
    host.callsTo("layout.patch").map(({ params }) =>
      (params as RpcParams<"layout.patch">).leftCollapsed
    );
  const wait = <T>(read: () => T, awaited: string) =>
    until(read, awaited, {
      observe: () => ({ shown: shown(), saves: saves(), changes }),
      abort: () => host.violation(),
    });
  const connect = async (socket: number) => {
    await page.start();
    await wait(() => host.connected === socket, `welcomed socket ${socket}`);
    server.baseline();
    saved.publish();
  };
  const reload = async (socket: number) => {
    page.close();
    page = clientPage({ environment, host, history });
    await connect(socket);
  };

  await story("choices on two pages, a reload and a refused save", {
    host,
    revisions: () => ({ shown: shown(), saves: saves() }),
    cleanup: [() => page.close()],
  }, [
    step("fold and unfold before the first save is answered", async () => {
      await connect(1);
      watch();
      const first = host.hold("layout.patch", { times: 1 });
      choose(true);
      await wait(() => first.started, "the first save");
      choose(false);
      await panelShows(true, false);
      assertEquals(saves(), [true], "the second choice waits for the first");
    }),
    step("the page reloads after the server saved only the first", async () => {
      const [call] = host.callsTo("layout.patch");
      saved.apply(call);
      const second = host.hold("layout.patch", {
        times: 1,
        reply: saved.apply,
      });
      await reload(2);
      await wait(() => second.started, "the waiting choice's save");
      watch();
      assertEquals(shown(), false, "the saved first choice is not shown");
      second.release();
      await wait(() => saved.collapsed() === false, "the save");
      saved.publish();
      await panelShows();
      assertEquals(saves(), [true, false]);
    }),
    step("a choice made on another page applies", async () => {
      saved.choose(true);
      saved.publish();
      await panelShows(true);
    }),
    step("a refused save keeps the choice and offers Retry", async () => {
      host.on("layout.patch", {
        times: 1,
        reply: { rejected: hostFailure() },
      });
      choose(false);
      await wait(() => page.reports.length, "the refusal's report");
      await panelShows(false);
      assertEquals(saved.collapsed(), true);
      const [report] = page.reports as OperationReport[];
      assertEquals(report.recover?.label, "Retry");
      host.on("layout.patch", { times: 1, reply: saved.apply });
      void report.recover!.run();
      await wait(() => !saved.collapsed(), "the retried save");
      saved.publish();
      await panelShows();
      const [refused, retried] = host.callsTo("layout.patch").slice(-2);
      assertEquals(retried.params, refused.params);
      assertNotEquals(retried.ref?.key, refused.ref?.key);
    }),
    step(
      "a save repeated after a reload yields to a newer choice",
      async () => {
        const lost = host.hold("layout.patch", { times: 1 });
        choose(true);
        await wait(() => lost.started, "the save that is never answered");
        await panelShows(true);
        const before = saves().length;
        lost.close();
        saved.choose(true);
        saved.choose(false);
        await reload(3);
        watch();
        await panelShows();
        assertEquals(shown(), false);
        assertEquals(saves().length, before, "the older choice is not saved");
        assertEquals(page.reports, []);
      },
    ),
  ]);
});
