// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { inspect, verdict } from "./state-lint.ts";

const path = "packages/ui/components/ListPicker.tsx";
const analyze = (source: string) =>
  inspect(new Map([[path, source]])).filter(({ rule }) =>
    String(rule) === "S20"
  );

Deno.test("S20 rejects action label surgery in help and status sinks", () => {
  for (
    const source of [
      "const render = (props) => <Popover description={props.loading ? `Loading ${props.label.toLowerCase()}...` : undefined} />;",
      'const render = ({label: verb}) => <PickerStatus>{`Loading ${verb.split(" ").slice(1).join(" ")}...`}</PickerStatus>;',
      'const render = (props) => { const actionLabel = props.label; const subject = () => actionLabel.replace(/^Choose /, ""); return <Popover tooltip={`Loading ${subject()}...`} />; };',
    ]
  ) {
    const findings = analyze(source);
    assertEquals(findings.length, 1, source);
    assertEquals(verdict(findings, "report"), 1);
    assertEquals(verdict(findings, "fail"), 1);
  }
});

Deno.test("S20 accepts literals, readiness copy and unchanged shortcut help", () => {
  assertEquals(
    analyze(`
    const copy = { first: "Loading models...", refresh: "Updating agents..." };
    function render(props) {
      const shortcuts = hints.tooltip("model.choose");
      const key = props.label.toLowerCase();
      return <Popover label={props.label} tooltip={shortcuts}>
        <PickerStatus>{copy[props.readiness]}</PickerStatus>
        <p>{props.userContent.split(" ").slice(2).join(" ")}</p>
        <button aria-label={key} />
      </Popover>;
    }
  `),
    [],
  );
});
