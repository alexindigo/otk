// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { inspect, verdict } from "./state-lint.ts";

const checks = (path: string, code: string) =>
  inspect(new Map([[path, code]]))
    .filter(({ rule }) => ["S17", "S18", "S19"].includes(rule));

Deno.test("S17 requires an outlet fed by a single task-navigation publication", () => {
  const plus = `<ActionButton action={commands.control("task.session.new")} />`;
  const chrome = (content: string) =>
    checks(
      "packages/ui/components/ProjectTabs.tsx",
      `
    const navigation = () => props.model.taskNavigation();
    const split = () => anotherModel.taskNavigation();
    return <nav>${plus}${content}</nav>;
  `,
    ).filter(({ rule }) => rule === "S17");
  assertEquals(chrome(`<TaskTrail model={trail()} />`).length, 1);
  assertEquals(
    chrome(`<TaskMembers members={trail().crumbs} selected={entry().id} />`)
      .length,
    1,
  );
  assertEquals(
    chrome(
      `<TaskMembers members={navigation().members} selected={split().selected} />`,
    ).length,
    1,
  );
  assertEquals(
    chrome(
      `<TaskMembers members={navigation().members} selected={navigation().selected} />`,
    ),
    [],
  );
  assertEquals(
    checks(
      "packages/ui/components/ProjectTabs.tsx",
      `
    const Page = () => <nav><TaskTrail model={trail()} title={props.model.sessionTitle} /></nav>;
  `,
    ),
    [],
  );
});

Deno.test("S19 rejects 2.195 chrome that reconstructs a crumb's subject verdict", () => {
  const chrome = (body: string) =>
    checks("packages/ui/components/ProjectTabs.tsx", body)
      .filter(({ rule }) => ["S19"].includes(rule));
  assertEquals(
    chrome(`
    const title = (id) => props.session?.id === id ? props.session.title : model.entry(id)?.title ?? "Session";
    return <TaskTrail model={trail()} title={title} />;
  `).length,
    1,
  );
  assertEquals(
    chrome(`
    return <TaskTrail model={trail()} title={props.model.sessionTitle} />;
  `),
    [],
  );
  const crossed = chrome(`
    return <StatusLight state={lamp(selectedSession().lamp)} dependencies={tab().dependencies} />;
  `);
  assertEquals(crossed.length, 1);
  assertEquals(verdict(crossed, "report"), 1);
  assertEquals(
    chrome(`
    return <StatusLight state={lamp(tab().lamp)} dependencies={tab().dependencies} />;
  `),
    [],
  );
});

Deno.test("S17 rejects view-side crumb membership even without a create action", () => {
  const chrome = (members: string) =>
    checks(
      "packages/ui/components/ProjectTabs.tsx",
      `const navigation = () => props.model.taskNavigation();
       return <TaskMembers members={${members}} selected={navigation().selected} />;`,
    );
  assertEquals(chrome("navigation().members"), []);
  const diagnosis = chrome("navigation().members.filter(row => row.opened)");
  assertEquals(diagnosis.map(({ rule }) => rule), ["S17"]);
  assertEquals(verdict(diagnosis, "report"), 1);
});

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
    "packages/client/server-session-rows.ts",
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
      "packages/client/server-session-rows.ts",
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
    const nav = () => props.model.taskNavigation();
    const view = <><Show when={props.createOffer()}>{offer => <ActionButton action={() => {
      const captured = offer().intent;
      return props.onCreateSession(captured);
    }} />}</Show><TaskMembers members={nav().members} selected={nav().selected} /></>;
  `,
    ),
    [],
  );
});
