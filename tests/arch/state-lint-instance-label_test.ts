// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { inspect, verdict } from "./state-lint.ts";

Deno.test("D85: reject routing identity used as the instance label", () => {
  for (
    const text of [
      `function Row(props) { return <span>{props.instance.id}</span> }`,
      `function Row(props) { const id = props.instanceID; return <span aria-label={id} /> }`,
      `function Row(session) { return <span>{session.owner}</span> }`,
      `function Row(instance) { return <RowLabel label={instance.label} /> }`,
    ]
  ) {
    const failures = inspect(new Map([["packages/ui/Row.tsx", text]]))
      .filter(({ rule }) => rule === "S24");
    assertEquals(failures.length, 1, text);
    assertEquals(verdict(failures), 1, text);
  }
});

Deno.test("D85: admit owner-projected names and allow ID in identity and tooltip only", () => {
  const source = `import { instanceLabel as label } from "@otk/protocol";
  function Row(props) {
    return <button title={props.instance.id} data-key={props.instance.id}
      aria-label={label(props.instance)} onClick={() => props.choose(props.instance.id)}>{props.name}</button>;
  }`;
  assertEquals(
    inspect(new Map([["packages/ui/Row.tsx", source]]))
      .filter(({ rule }) => rule === "S24"),
    [],
  );
});
