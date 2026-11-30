// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { inspect, verdict } from "./state-lint.ts";

const checks = (path: string, code: string) =>
  inspect(new Map([[path, code]]))
    .filter(({ rule }) => rule === "S17" || rule === "S18");

Deno.test("S17 rejects the independent selection and the page-only Discovered tree", () => {
  const copied = checks(
    "packages/client/tabs.ts",
    `
    const store = factory({ revision: 0 });
    store.update(draft => { draft.selected = selected; draft.sessionID = chosen; });
  `,
  );
  assertEquals(copied.map(({ rule }) => rule), ["S17", "S17"]);
  const split = checks(
    "packages/client/server-resources.ts",
    `
    const membership = discoveredMembership(entities, scopes);
    const rows = tree.rows([...entries.values()], tasks, dir);
    const page = indexed.rows([...membership.values()], [], dir, query, dirs, undefined, membership);
  `,
  );
  assertEquals(split.map(({ rule }) => rule), ["S17"]);
  assertEquals(verdict(split, "report"), 1);
  assertEquals(
    checks(
      "packages/client/server-resources.ts",
      `
    const membership = discoveredMembership(entities, scopes);
    const snapshot = membership;
    const rows = tree.rows([...snapshot.values(), ...helpers], tasks, dir, query, dirs, order, snapshot);
  `,
    ),
    [],
  );
});

Deno.test("S18 rejects 2.195 task reconstruction and the create-then-attach client", () => {
  const header = checks(
    "packages/ui/components/ProjectTabs.tsx",
    `
    const createSession = ownedAction('task.session.new', () => props.onCreateSession(active()));
  `,
  );
  const orchestration = checks(
    "packages/client/shell-navigation.ts",
    `
    let activeTask;
    async function createIn(task) {
      const created = await rpc.call('session.create', { directory });
      if (task) await rpc.call('tasks.addSession', { id: task.id, sessionID: created.id });
    }
  `,
  );
  assertEquals(header.map(({ rule }) => rule), ["S18"]);
  assertEquals(orchestration.map(({ rule }) => rule), ["S18", "S18"]);
  assertEquals(verdict([...header, ...orchestration], "report"), 1);
  assertEquals(
    checks(
      "packages/ui/components/ProjectTabs.tsx",
      `
    const view = <Show when={props.createOffer()}>{offer => <ActionButton action={() => {
      const captured = offer().intent;
      return props.onCreateSession(captured);
    }} />}</Show>;
  `,
    ),
    [],
  );
});
