// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { inspect, verdict } from "./state-lint.ts";

const path = {
  directory: "packages/client/directory-catalogs.ts",
  fallback: "packages/client/catalog-resource.ts",
  view: "packages/ui/features/prompt/agents.tsx",
};
const inspectCatalog = (path: string, text: string) =>
  inspect(new Map([[path, text]]));

Deno.test("S16 blocks metadata-only and fallback availability as choice evidence", () => {
  for (
    const [source, text] of [
      [
        path.directory,
        `const state = (current: any) => ({ available: !!current, value: current?.value });`,
      ],
      [
        path.fallback,
        `const present = (conn: any) => { const support = conn.available; return { available: support, value: undefined }; };`,
      ],
      [
        path.fallback,
        `const connect = (state: any, next: any) => { const mirror = state; mirror.available = next.available; };`,
      ],
      [
        path.view,
        `const bind = (owner: any) => { const models = owner.state.models; const { available: canChoose } = models; return <Show when={canChoose}><ListPicker groups={models.value ?? []} /></Show>; };`,
      ],
    ]
  ) {
    const findings = inspectCatalog(source, text);
    assertEquals(verdict(findings), 1, text);
    assertEquals(findings.some(({ rule }) => rule === "S16"), true, text);
  }
});

Deno.test("S16 permits support declarations and separate readout/choice publication", () => {
  assertEquals(
    inspectCatalog(
      path.fallback,
      `
    const c = { connected: true, available: true, key: 'session' };
    const present = (value: unknown) => value === undefined ? { tag: 'first-loading' } : { tag: 'refreshing', value };
  `,
    ),
    [],
  );
  assertEquals(
    inspectCatalog(
      path.view,
      `
    const render = (owner: any) => <ListPicker replaceList={!owner.modelChoices()} groups={owner.modelChoices() ?? []} onOpen={owner.openModels} />;
  `,
    ),
    [],
  );
});
