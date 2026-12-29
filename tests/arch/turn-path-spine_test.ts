// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";
import {
  type ActivityGroup,
  activitySpans,
  type TranscriptReply,
} from "@otk/client";
import type { Activity, ExternalPart } from "@otk/protocol";
import {
  isTurnPathChainRow,
  projectIntervalStops,
} from "../../packages/ui/components/turn-path.ts";
import { type Rule, rules } from "./styles.ts";

Deno.test("2.417: tool marks share centered masked spine geometry and transparent inline badge styling", async () => {
  const css = await Deno.readTextFile(
    new URL("../../packages/ui/components/TurnPath.css", import.meta.url),
  );
  const sheet = rules(css);
  const declarations = (selector: string) => {
    const rule = sheet.find((rule) => rule.selector === selector);
    assert(rule, `Missing rule: ${selector}`);
    return rule.declarations;
  };
  const row = sheet.find((rule) =>
    rule.selector.includes('data-turn-path-kind^="tool"')
  );
  assert(row);
  assertEquals(
    row.declarations.get("--turn-path-bead-size"),
    "var(--control-size)",
  );
  const geometry = declarations(".otk-turn-path-mark.is-tool-icon");
  const skillGeometry = declarations(".otk-turn-path-mark.is-skill");
  for (const property of ["inline-size", "block-size", "border-radius"]) {
    assertEquals(geometry.get(property), skillGeometry.get(property), property);
  }
  assertEquals(geometry.get("background"), "var(--otk-bg)");
  assertEquals(geometry.get("color"), "var(--otk-fg-2)");
  assertEquals(
    declarations(".otk-turn-path-mark").get("place-items"),
    "center",
  );
  assertEquals(
    declarations(".otk-turn-path-mark>.otk-chrome-icon").get("inline-size"),
    "100%",
  );
  const inline = sheet.find((rule) =>
    rule.selector.includes(".otk-turn-path-mark.is-inline")
  );
  assertEquals(inline?.declarations.get("background"), "transparent");
});

Deno.test("2.417: StopGlyph routes all tool marks to existing shared glyphs without browser imports in fast tests", async () => {
  const source = await Deno.readTextFile(
    new URL("../../packages/ui/components/TurnPath.tsx", import.meta.url),
  );
  for (
    const [kind, icon] of [
      ["tool-shell", "TerminalIcon"],
      ["tool-read", "FileIcon"],
      ["tool-edit", "PencilIcon"],
      ["tool-search", "SearchIcon"],
      ["tool-fetch", "FetchIcon"],
      ["tool-delegate", "DelegateIcon"],
      ["tool-todo", "TasksIcon"],
      ["tool-question", "QuestionIcon"],
      ["tool", "ToolIcon"],
      ["skill", "SkillIcon"],
    ]
  ) {
    assert(
      source.includes(
        `<Match when={props.kind === "${kind}"}>\n        <${icon} />`,
      ),
      `${kind} must use ${icon}`,
    );
  }
  assert(source.includes('"is-tool-icon": isToolTurnPathKind(props.kind)'));
  assert(source.includes("<StopGlyph kind={props.kind} />"));
  const fast = await Deno.readTextFile(
    new URL("../../packages/ui/tests/turn-path_test.ts", import.meta.url),
  );
  assert(!/from\s+["'][^"']*\.tsx["']/.test(fast));
  assert(!/import\s*\(\s*["'][^"']*\.tsx["']/.test(fast));
});

function movesOnPress({ selector, declarations }: Rule): boolean {
  return /:active\b/.test(selector) && (
    /\b(?:scale|translate)(?:[xyz]|3d)?\(/i.test(
      declarations.get("transform") ?? "",
    ) || declarations.has("scale") || declarations.has("translate")
  );
}

Deno.test("press feedback leaves turn-path rails and tree guides in place", async () => {
  async function sheet(path: string) {
    const css = await Deno.readTextFile(
      new URL(`../../packages/ui/${path}`, import.meta.url),
    );
    return rules(css);
  }

  const activeButtons = (await sheet("theme.css")).filter((rule) =>
    /^button\b/.test(rule.selector) && /:active\b/.test(rule.selector) &&
    (rule.declarations.has("transform") || movesOnPress(rule))
  );
  assertEquals(
    activeButtons.map(({ declarations }) => declarations.get("transform")),
    ["var(--button-active-transform,scale(.98))"],
    "The theme must provide press feedback with a component-owned opt-out",
  );

  for (
    const [name, control] of [
      ["Disclosure", ".otk-disclosure-button"],
      ["TurnPath", ".otk-turn-path-bead"],
      ["TurnPathFold"],
    ]
  ) {
    const componentRules = await sheet(`components/${name}.css`);
    if (control) {
      const owners = componentRules.filter((rule) =>
        rule.selector === control && !rule.condition &&
        rule.declarations.has("--button-active-transform")
      );
      assertEquals(
        owners.map(({ declarations }) =>
          declarations.get("--button-active-transform")
        ),
        ["none"],
        `${name}.css must opt ${control} out of the theme's press transform`,
      );
    }
    assertEquals(
      componentRules.filter(movesOnPress).map(({ selector }) => selector)
        .filter((selector) =>
          /\bbutton\b|\.(?:otk-disclosure-button|otk-turn-path-pin|otk-turn-path-bead)(?![\w-])/
            .test(selector)
        ),
      [],
      `${name}.css must not move spine or disclosure controls on press`,
    );
  }
});

function record(
  id: string,
  summaryKind: string,
  activity: Partial<Activity> = {},
  part: Partial<ExternalPart> = {},
): TranscriptReply {
  const parts: ExternalPart[] = [{
    kind: "external",
    id: `${id}:record`,
    name: `native/${summaryKind}`,
    activity: {
      kindLabel: summaryKind,
      summary: { kind: summaryKind, noun: summaryKind, plural: summaryKind },
      title: summaryKind,
      category: "record",
      layout: "row",
      tone: "normal",
      ...activity,
    },
    ...part,
  }];
  return {
    key: id,
    firstID: id,
    lastID: id,
    messageIDs: [id],
    message: {
      id,
      sessionID: "session",
      role: "context",
      time: { created: 1 },
      parts,
    },
    segments: [{ messageID: id, parts }],
    revision: 1,
  };
}

function assertSpine(
  group: ActivityGroup,
  replies: Record<string, TranscriptReply>,
) {
  assert(group.interval && !group.silent);
  const projected = new Map<string, string>();
  const stops = projectIntervalStops(group, replies, (member, stop) => {
    projected.set(member, stop);
  });
  assert(stops.length > 0);
  assertEquals([...projected.keys()], group.members);
  const stopIDs = new Set(stops.map(({ id }) => id));
  for (const stop of projected.values()) assert(stopIDs.has(stop));
  assert(isTurnPathChainRow({ key: group.key, group, replies }));
}

function project(records: readonly TranscriptReply[]) {
  const replies = Object.fromEntries(
    records.map((reply) => [reply.key, reply]),
  );
  const projection = activitySpans(records.map((reply) => reply.key), replies);
  return { replies, projection };
}

// Exercise admitted producer vocabulary and arbitrary native tags through the
// real interval owner, without importing adapters into the shared UI.
for (
  const [kind, activity] of [
    ["permission", {}],
    ["skill", {}],
    ["subagent", {}],
    ["subagent-failure", { tone: "error" }],
    ["shell", {}],
    ["system", {}],
    ["execution", {}],
    ["question", {}],
    ["form", {}],
    ["context", {}],
    ["error", { tone: "error" }],
    ["native-event", {}],
    ["future-unknown-record", {}],
  ] as const
) {
  Deno.test(`turn-path spine admits ${kind} context records`, () => {
    const { replies, projection } = project([record(kind, kind, activity)]);
    const [key] = projection.keys;
    assertSpine(projection.groups[key], replies);
  });
}

Deno.test("turn-path spine projects every admitted member of mixed intervals", () => {
  const system = record("system", "system");
  const helper = record("helper", "subagent");
  const completion = record("done", "execution", {
    completion: { placement: "footer" },
  });
  const grant = record("grant", "permission");
  const error = record("error", "execution", { tone: "error" });
  const pending = {
    ...record("pending", "permission", {
      state: {
        key: "pending",
        label: "Pending",
        facts: { active: true, terminal: false },
      },
    }),
    pending: true,
  };
  const unknown = record("unknown", "future-unknown-record", {}, {
    activity: undefined,
  });
  for (
    const records of [
      [system, helper],
      [system, completion, helper],
      [grant, helper, system],
      [error, system],
      [pending, helper, unknown],
    ]
  ) {
    const { replies, projection } = project(records);
    assertEquals(projection.keys.length, 1);
    assertSpine(projection.groups[projection.keys[0]], replies);
  }
});

Deno.test("dedicated boundaries, retry evidence and silent completion do not become spine intervals", () => {
  const { replies, projection } = project([
    record("switch", "model-switched", { layout: "boundary" }),
    record("compact", "compaction", { layout: "boundary" }),
    record("retry", "retry", {}, { runAttempt: true }),
    record("done", "execution", { completion: { placement: "footer" } }),
  ]);
  assertEquals(projection.keys, ["switch", "compact", "activity:done"]);
  assertEquals(projection.boundaries.switch, ["switch"]);
  assertEquals(projection.boundaries.compact, ["compact"]);
  assertEquals(
    projectIntervalStops(projection.groups["activity:done"], replies),
    [],
  );
  for (const key of ["switch", "compact"]) {
    assertEquals(isTurnPathChainRow({ key, isBoundary: true, replies }), false);
  }
});
