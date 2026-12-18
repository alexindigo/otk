// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import {
  nextSignInTerminalState,
  type SignInTerminalState,
} from "../terminal/connections.ts";

Deno.test("nextSignInTerminalState tracks connecting, ready, disconnected, and sticky terminal states", () => {
  let state: SignInTerminalState = { kind: "connecting" };

  // Pre-connect disconnected meta keeps connecting.
  state = nextSignInTerminalState(state, { connected: false });
  assertEquals(state, { kind: "connecting" });

  // Connected moves to ready.
  state = nextSignInTerminalState(state, { connected: true });
  assertEquals(state, { kind: "ready" });

  // Disconnect from ready moves to disconnected.
  state = nextSignInTerminalState(state, { connected: false });
  assertEquals(state, { kind: "disconnected" });

  // Reconnect moves back to ready.
  state = nextSignInTerminalState(state, { connected: true });
  assertEquals(state, { kind: "ready" });

  // Exit moves to sticky exited with exitCode.
  const exited = nextSignInTerminalState(state, {
    status: "exited",
    exited: 0,
  });
  assertEquals(exited, { kind: "exited", exitCode: 0 });
  assertEquals(
    nextSignInTerminalState(exited, { connected: false }),
    exited,
  );
  assertEquals(
    nextSignInTerminalState(exited, { connected: true }),
    exited,
  );

  // Non-zero exit via exited field alone.
  assertEquals(
    nextSignInTerminalState({ kind: "connecting" }, { exited: 1 }),
    { kind: "exited", exitCode: 1 },
  );
  assertEquals(
    nextSignInTerminalState({ kind: "ready" }, { status: "exited" }),
    { kind: "exited", exitCode: null },
  );

  // Unavailable is also sticky.
  const unavailable: SignInTerminalState = { kind: "unavailable" };
  assertEquals(
    nextSignInTerminalState(unavailable, { connected: true }),
    unavailable,
  );
  assertEquals(
    nextSignInTerminalState(unavailable, { status: "exited", exited: 0 }),
    unavailable,
  );
});
