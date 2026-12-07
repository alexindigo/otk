// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { inspect, verdict } from "./state-lint.ts";

function notices(view: string, css = "") {
  return inspect(
    new Map([
      ["packages/ui/Fixture.tsx", view],
      ["packages/ui/Fixture.css", css],
      [
        "packages/ui/exports.ts",
        'export { default as Feedback } from "./ProgressStatus.tsx";',
      ],
      [
        "packages/ui/ProgressStatus.tsx",
        "export default function ProgressStatus() { return null; }",
      ],
    ]),
  ).filter(({ rule }) => rule === "S10");
}

Deno.test("S10 reports conditional notices, auto tracks and layout modifiers", () => {
  const diagnostics = notices(
    `
    import { Show as Maybe } from "solid-js";
    import { Feedback as Alias } from "./exports.ts";
    import "./Fixture.css";
    const chrome = (props) => <footer class={["footer", {"has-status": props.busy}]}>
      <Maybe when={props.busy}><div class="auto" role="status">{props.description}</div></Maybe>
      <p role="note" hidden={!props.busy}>Status</p>
      {props.busy ? <Alias text={props.description}/> : null}
      <section class="body"><div role="status">{props.busy && props.description}</div></section>
    </footer>;
  `,
    ".footer.has-status { flex-basis: 100%; } .auto { height: auto; }",
  );
  assertEquals(diagnostics.map(({ operation }) => operation), [
    "conditional layout class has-status",
    "conditional mount or branch",
    "reactive hidden attribute",
    "conditional mount or branch",
    "reactive notice content",
  ]);
  assertEquals(verdict(diagnostics, "fail"), 0);
});

Deno.test("S10 accepts reserved statuses, records, an action slot and clipped announcements", () => {
  const diagnostics = notices(
    `
    import { Show } from "solid-js";
    import Record from "./components/RecordRow.tsx";
    import Slot from "./components/ActionSlot.tsx";
    import Toast from "./components/Toast.tsx";
    import "./Fixture.css";
    const view = (props) => <main>
      <div class="track"><Show when={props.busy}><span role="status">Loading sessions</span></Show></div>
      <Record>{props.failed && <p role="alert">Native tool outcome</p>}</Record>
      <Slot><button>Send</button>{props.busy && <span role="status">Working</span>}</Slot>
      <Toast>{props.failed && <p role="alert">Failure</p>}</Toast>
      <p class="clipped" role="status">{props.busy ? "Ready" : ""}</p>
    </main>;
  `,
    ".track { block-size: var(--row-size); } .clipped { position: absolute; clip-path: inset(50%); }",
  );
  assertEquals(diagnostics, []);
});
