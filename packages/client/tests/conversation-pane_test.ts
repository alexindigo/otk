// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertStrictEquals } from "@std/assert";
import type { Selection } from "../session.ts";
import { conversationPane, type ShellNavigation } from "../shell-navigation.ts";

const session: Selection = { sidecarId: "local", sessionID: "s1" };

Deno.test("the conversation is the pane's session or waiting creation", () => {
  const waiting = { id: "w1" } as NonNullable<
    ReturnType<ShellNavigation["pane"]>["waiting"]
  >;
  const shown = (pane: ReturnType<ShellNavigation["pane"]>) =>
    conversationPane({
      settings: false,
      status: "connected",
      pane: () => pane,
    });
  assertStrictEquals(shown({ session }).session, session);
  assertStrictEquals(shown({ waiting }).waiting, waiting);
  assertEquals(shown({ welcome: true }), {
    session: undefined,
    waiting: undefined,
  });
});

Deno.test("Settings, first-run setup and sign-in cover the conversation", () => {
  const read = (
    settings: boolean,
    status: Parameters<typeof conversationPane>[0]["status"],
  ) =>
    conversationPane({ settings, status, pane: () => ({ session }) }).session;
  assertEquals(read(true, "connected"), undefined);
  assertEquals(read(false, "setup required"), undefined);
  assertEquals(read(false, "login required"), undefined);
  for (const status of ["connecting", "reconnecting", undefined] as const) {
    assertStrictEquals(read(false, status), session, `${status} keeps it`);
  }
});
