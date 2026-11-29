// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { inspect, verdict } from "./state-lint.ts";

const check = (source: string) =>
  inspect(new Map([["packages/ui/components/Fixture.tsx", source]]))
    .filter(({ rule }) => String(rule) === "S11");

Deno.test("S11 blocks placeholder content in every contenteditable subtree", () => {
  for (
    const source of [
      `<div contenteditable data-placeholder="Type here" />`,
      `<div contenteditable="plaintext-only">Type here</div>`,
      `<ScrollRegion contenteditable={p.enabled ? "plaintext-only" : "false"}>
        <Show when={p.empty}><span aria-hidden="true" contenteditable="false">Type here</span></Show>
      </ScrollRegion>`,
      `<div contentEditable={p.enabled}>{p.empty && p.placeholder}</div>`,
      `const attrs = { contenteditable: "true" };
      const hint = <span class="otk-placeholder">{p.text}</span>;
      <div {...attrs}>{hint}</div>;`,
      `import Hint from "./EditorPlaceholder.tsx";
      <div contenteditable="true"><Hint text={p.hint} /></div>;`,
    ]
  ) {
    const findings = check(source);
    assertEquals(findings.length, 1, source);
    assertEquals(verdict(findings, "report"), 1, source);
    assertEquals(verdict(findings, "fail"), 1, source);
  }
});

Deno.test("S11 accepts native hints, a sibling placeholder and owned editable data", () => {
  assertEquals(
    check(`
      <input placeholder="Filter" value={p.query} />;
      <textarea placeholder="Notes" value={p.notes} />;
      <div contenteditable="false">Not an editor</div>;
      <EditorPlaceholder empty={p.draft.input === ""} text={p.placeholder}>
        {(descriptionID) => <div contenteditable="plaintext-only"
          aria-labelledby="label" aria-describedby={descriptionID}>
          <For each={p.draft.segments}>{(segment) => segment.text}</For>
          <span contenteditable="false">{p.chip.label}</span>
        </div>}
      </EditorPlaceholder>;
      <div>
        <div contenteditable="true" aria-placeholder="Enter notes" />
        <span class="otk-placeholder" aria-hidden="true">Enter notes</span>
      </div>;
    `),
    [],
  );
});
