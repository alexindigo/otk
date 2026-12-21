// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";
import { areaOf, inspect } from "./state-lint.ts";

const source = (path: string) =>
  Deno.readTextFile(new URL(`../../${path}`, import.meta.url));

Deno.test("reply footer and Work consume their owner projections", () => {
  const path = "packages/ui/components/WorkFixture.tsx";
  const findings = inspect(
    new Map([[
      path,
      `
    import { createSignal } from 'solid-js';
    const sources = () => replyAgents(segments);
    const [now, setNow] = createSignal(Date.now());
    setInterval(() => setNow(Date.now()), 1000);
    return <><MessageFooter><For each={sources()}>{chip}</For></MessageFooter>
      <TimeText time={elapsed(now() - run.start)} />
      <WorkRunList runs={runs.toSorted((a, b) => a.start - b.start)} /></>;
  `,
    ]]),
  );
  assertEquals(findings.map(({ rule, operation }) => [rule, operation]), [
    ["S4", "per-call reply sources in the footer"],
    ["S6", "setInterval"],
    ["S4", "compare or subtract raw time inputs"],
    ["S4", "toSorted Work facts"],
  ]);
  assertEquals(
    inspect(
      new Map([[
        path,
        `
    import type { MessagePresentation } from '@otk/client';
    import type { WorkRuns } from './work-log.ts';
    import type { WorkShown } from '@otk/client';
    function View(props: { readonly presentation: MessagePresentation;
      readonly runs: WorkRuns; readonly shown: WorkShown }) {
      return <><MessageFooter leading={props.presentation.agentSummary?.leading}>
        <For each={props.presentation.agentSummary?.additional} keyed={source => source.agent}>{chip}</For>
        </MessageFooter><WorkStrip runs={props.runs} shown={props.shown} />
        <For each={props.runs.failed} keyed={run => run.key}>{failure}</For></>;
    }
  `,
      ]]),
    ),
    [],
  );
  assertEquals(
    areaOf("packages/ui/components/Reasoning.tsx"),
    "Work/transcript",
  );
  assertEquals(
    areaOf("packages/ui/components/surface/TooltipHost.tsx"),
    "Shared UI",
  );
});

Deno.test("transcript browser effects require the observed node, paired cleanup and typed purpose", async () => {
  const diff = "packages/ui/components/diff-presentation.ts";
  const demand = "packages/ui/highlight/source-demand.ts";
  const worker = "packages/ui/highlight/client.ts";
  const sources = new Map(
    await Promise.all([diff, demand, worker].map(
      async (path) => [path, await source(path)] as const,
    )),
  );
  assertEquals(inspect(sources), []);
  for (
    const [path, before, after, operation] of [
      [
        diff,
        "getComputedStyle(root)",
        "getComputedStyle(document.body)",
        "getComputedStyle",
      ],
      [
        diff,
        "getBoundingClientRect().width",
        "getBoundingClientRect().height",
        "getBoundingClientRect",
      ],
      [
        diff,
        "observer.disconnect()",
        "observer.unobserve(root)",
        "ResizeObserver",
      ],
      [
        demand,
        "resize.disconnect()",
        "intersection.disconnect()",
        "ResizeObserver",
      ],
      [
        demand,
        "intersection.observe(target);\n  const options",
        "intersection.observe(document.body);\n  const options",
        "IntersectionObserver",
      ],
      [
        demand,
        'removeEventListener("scroll", refresh, options)',
        'removeEventListener("scroll", refresh)',
        "addEventListener:scroll",
      ],
      [
        demand,
        'removeEventListener("selectionchange", changed)',
        'removeEventListener("selectionchange", () => {})',
        "addEventListener:selectionchange",
      ],
      [
        worker,
        "if (worker === owner)",
        "if (worker !== owner)",
        "queueMicrotask",
      ],
    ]
  ) {
    const text = sources.get(path)!;
    assertEquals(text.split(before).length, 2, before);
    assert(
      inspect(new Map([[path, text.replace(before, after)]])).some((d) =>
        d.operation === operation
      ),
      operation,
    );
  }
});
