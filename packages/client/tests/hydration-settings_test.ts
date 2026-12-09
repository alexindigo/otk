// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";
import { createSidecars } from "@otk/client";
import { PROTOCOL_VERSION } from "@otk/protocol";
import { fixtureMessagePolicy } from "../../../tests/support/message-pages.ts";
import {
  bootstrapFetch,
  fixtureRequests,
} from "../../../tests/support/request-wire.ts";

Deno.test("sidecar uses only the current accepted welcome's hydration settings", async () => {
  const sockets: WebSocket[] = [];
  let welcomes = 0;
  const sidecars = createSidecars((_server, frame) => {
    if (frame.t === "welcome") welcomes++;
  }, {
    storage: null,
    connection: {
      api: new URL("http://example.test/api/"),
      fetcher: bootstrapFetch(),
      socket() {
        const socket = {
          readyState: WebSocket.OPEN,
          send() {},
          close() {},
        } as unknown as WebSocket;
        sockets.push(socket);
        return socket;
      },
    },
  });
  const connection = sidecars.connection("local");
  const value = () => sidecars.state.list[0].hydrationSettings;
  const welcome = (hydrationSettings?: unknown) => {
    const socket = sockets.at(-1)!;
    socket.onopen!(new Event("open"));
    socket.onmessage!(
      new MessageEvent("message", {
        data: JSON.stringify({
          t: "welcome",
          protocol: PROTOCOL_VERSION,
          hydrationSettings,
          messages: fixtureMessagePolicy,
          requests: fixtureRequests(),
          sidecar: {
            build: "test",
            instance: "boot",
            version: "test",
            harness: { kind: "test", version: "1", url: "" },
          },
        }),
      }),
    );
  };
  try {
    assertEquals(value(), undefined);
    await connection.connect();
    const configured = { recentSessionsPerProject: 27, tasksPageSize: 73 };
    welcome(configured);
    assertEquals(value(), configured);
    assertEquals(connection.hydrationSettings, configured);
    assertEquals(welcomes, 1);

    const previousSocket = sockets.at(-1)!;
    const staleMessage = previousSocket.onmessage!;
    const replacement = connection.connect();
    assertEquals(value(), undefined);
    assertEquals(connection.hydrationSettings, undefined);
    staleMessage.call(
      previousSocket,
      new MessageEvent("message", {
        data: "null",
      }),
    );
    await replacement;
    welcome(); // Older peer: no settings, but still a usable welcome.
    assert(connection.connected);
    assertEquals(value(), undefined);
    assertEquals(welcomes, 2);

    await connection.connect();
    welcome({ ...configured, tasksPageSize: 501 });
    assert(connection.connected);
    assertEquals(value(), undefined);
    assertEquals(connection.hydrationSettings, undefined);
    assertEquals(welcomes, 3);
  } finally {
    sidecars.stop();
  }
});
