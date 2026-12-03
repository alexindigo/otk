// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { CommandHub } from "@otk/client";
import { trigger } from "../components/prompt/autocomplete.ts";
import { registerMentionsPrompt } from "../features/prompt/mentions.ts";
import { registerSlashPrompt } from "../features/prompt/slash.ts";
import { type ComposerBindings, PromptRegistry } from "../registries/prompt.ts";

const cases = [
  ["bare slash", "/", 1, [0, 1, ""], undefined],
  ["command prefix", "/build", 3, [0, 3, "bu"], undefined],
  ["slash after space", " /build", 7, undefined, undefined],
  ["slash mid-word", "path/build", 10, undefined, undefined],
  ["slash after a newline", "previous\n/build", 15, undefined, undefined],
  ["slash after an argument boundary", "/build ", 7, undefined, undefined],
  ["slash in inline code", "`/build", 7, undefined, undefined],
  ["bare mention", "@", 1, undefined, [0, 1, ""]],
  ["mention after space", "use @app", 8, undefined, [4, 8, "app"]],
  ["mention mid-word", "me@example", 10, undefined, undefined],
  ["mention after newline", "use\n@app", 8, undefined, [4, 8, "app"]],
  ["mention directly after a backtick", "`@app", 5, undefined, undefined],
  ["mention after space inside code", "`code @app", 10, undefined, [
    6,
    10,
    "app",
  ]],
  ["after a multiline paste", "pasted\nnotes @src", 17, undefined, [
    13,
    17,
    "src",
  ]],
  [
    "slash on the same line as pasted text",
    "pasted /help",
    12,
    undefined,
    undefined,
  ],
  ["caret before the pasted tail", "@src/file after paste", 4, undefined, [
    0,
    4,
    "src",
  ]],
  [
    "slash with a non-boundary at-sign",
    "/foo@bar",
    8,
    [0, 8, "foo@bar"],
    undefined,
  ],
] as const;

Deno.test("trigger classifies the existing slash and mention boundary cases", () => {
  for (const [label, text, caret, slash, mention] of cases) {
    const token = slash ?? mention;
    assertEquals(
      trigger(text, caret),
      token
        ? {
          kind: slash ? "slash" : "mention",
          start: token[0],
          end: token[1],
          query: token[2],
        }
        : undefined,
      label,
    );
  }
});

Deno.test("composer completion preserves the slash and mention token boundaries", () => {
  const registry = new PromptRegistry();
  registerSlashPrompt(registry);
  registerMentionsPrompt(registry);
  const release: (() => void)[] = [];
  const [slash, mention] = registry.create({
    commands: new CommandHub(),
    own: (dispose: () => void) => release.push(dispose),
    mount: () => {},
    active: () => true,
    props: { connected: true },
  } as unknown as ComposerBindings);
  const token = (
    match: ReturnType<NonNullable<typeof slash.source>["trigger"]>,
  ) => match ? [match.start, match.end, match.query] as const : undefined;
  try {
    for (const [label, text, caret, expectedSlash, expectedMention] of cases) {
      assertEquals(
        token(slash.source!.trigger(text, caret)),
        expectedSlash,
        label,
      );
      assertEquals(
        token(mention.source!.trigger(text, caret)),
        expectedMention,
        label,
      );
    }
  } finally {
    for (const dispose of release) dispose();
  }
});
