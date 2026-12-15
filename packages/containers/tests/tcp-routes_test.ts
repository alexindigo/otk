// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertThrows } from "@std/assert";
import { OperationFailure } from "@otk/protocol";
import {
  callbackDestination,
  InstanceTcpRelays,
  planOpenCodeRoute,
  tcpConnector,
} from "../tcp-routes.ts";

Deno.test("route preserves the OAuth redirect host and port for loopback HTTP only", () => {
  const url = (target: string) =>
    `https://login.example/?redirect_uri=${encodeURIComponent(target)}`;
  assertEquals(callbackDestination(url("http://localhost:52678/callback")), {
    host: "localhost",
    port: 52678,
  });
  assertEquals(callbackDestination(url("http://127.0.0.1/callback")), {
    host: "127.0.0.1",
    port: 80,
  });
  assertEquals(callbackDestination(url("https://localhost/callback")), {
    host: "localhost",
    port: 443,
  });
  assertEquals(callbackDestination(url("http://[::1]:1455/callback")), {
    host: "::1",
    port: 1455,
  });
  assertEquals(
    callbackDestination(url("http://localhost.example:52678/callback")),
    undefined,
  );
  assertEquals(
    callbackDestination(url("ftp://localhost:1455/callback")),
    undefined,
  );
  assertEquals(callbackDestination("https://login.example/device"), undefined);
  assertThrows(
    () => callbackDestination(url("not an absolute URL")),
    OperationFailure,
  );
});

Deno.test("relay reserves both addresses as one port and releases both in every close path", async () => {
  const ipv4 = "127.0.0.1", ipv6 = "::1";
  const free = Deno.listen({ hostname: ipv6, port: 0 });
  const { port } = free.addr;
  const destination = { host: "localhost", port };
  const a = new InstanceTcpRelays("otk-oc-a", () => "pasta", () => "a");
  const b = new InstanceTcpRelays("otk-oc-b", () => "pasta", () => "b");
  const host = new InstanceTcpRelays("otk-oc-host", () => "host", () => "host");
  try {
    const occupied = assertThrows(() => a.open(destination), OperationFailure);
    assertEquals(
      occupied.facts?.reason?.includes(`port ${port} is already in use`),
      true,
    );
    assertEquals(host.open(destination).relayed, false);
    // Failure on the second bind must not leak the first listener or its claim.
    const rolledBack = Deno.listen({ hostname: ipv4, port });
    try {
      const occupiedV4 = assertThrows(
        () => a.open(destination),
        OperationFailure,
      );
      assertEquals(
        occupiedV4.facts?.reason?.includes(`port ${port} is already in use`),
        true,
      );
    } finally {
      rolledBack.close();
    }
  } finally {
    free.close();
  }
  const handle = a.open(destination);
  try {
    const collision = assertThrows(
      () => b.open({ host: ipv6, port }),
      OperationFailure,
    );
    assertEquals(collision.facts?.reason?.includes("by otk-oc-a"), true);
    for (const hostname of [ipv4, ipv6]) {
      assertThrows(
        () => Deno.listen({ hostname, port }),
        Deno.errors.AddrInUse,
      );
    }
  } finally {
    a.close(handle);
  }
  // Deno's pending accepts can retain closing listeners until they settle.
  await new Promise((resolve) => setTimeout(resolve, 0));
  b.open(destination);
  b.stop();
  await new Promise((resolve) => setTimeout(resolve, 0));
  for (const hostname of [ipv4, ipv6]) Deno.listen({ hostname, port }).close();
});

Deno.test("OpenCode API plans a direct IPv4 bind or lets Podman allocate the host port", () => {
  assertEquals(planOpenCodeRoute("host", () => 41414), {
    port: 41414,
    containerPort: undefined,
    args: ["serve", "--hostname", "127.0.0.1", "--port", "41414"],
  });
  assertEquals(
    planOpenCodeRoute("pasta", () => {
      throw new Error("Podman must allocate");
    }),
    {
      port: 0,
      containerPort: 4096,
      args: ["serve", "--hostname", "0.0.0.0", "--port", "4096"],
    },
  );
});

Deno.test("in-container connector keeps resolver order, falls back, and never looks up literals", async () => {
  const cases = `
from unittest.mock import patch

v6 = (socket.AF_INET6, socket.SOCK_STREAM, socket.IPPROTO_TCP, '', ('::1', 1455, 0, 0))
v4 = (socket.AF_INET, socket.SOCK_STREAM, socket.IPPROTO_TCP, '', ('127.0.0.1', 1455))
for addresses in ([v6, v4], [v4, v6]):
    events = []
    class Socket:
        def __init__(self, family, kind, proto):
            self.family = family
        def settimeout(self, value):
            pass
        def connect(self, address):
            events.append(address)
            if address == addresses[0][-1]:
                raise ConnectionRefusedError()
        def close(self):
            events.append(('close', self.family))
    with patch.object(socket, 'getaddrinfo', return_value=addresses) as resolve:
        with patch.object(socket, 'socket', Socket):
            conn = connect_target('localhost', 1455, 5)
        resolve.assert_called_once_with('localhost', 1455, socket.AF_UNSPEC,
                                        socket.SOCK_STREAM, socket.IPPROTO_TCP, 0)
    assert conn.family == addresses[1][0]
    assert events == [addresses[0][-1], ('close', addresses[0][0]), addresses[1][-1]]

for addr in (v4, v6):
    host = addr[-1][0]
    with patch.object(socket, 'getaddrinfo', return_value=[addr]) as resolve:
        assert resolve_candidates(host, 1455) == [addr]
        resolve.assert_called_once_with(host, 1455, socket.AF_UNSPEC,
                                        socket.SOCK_STREAM, socket.IPPROTO_TCP,
                                        socket.AI_NUMERICHOST)
`;
  // Load the embedded production code without running its stdin/stdout bridge.
  const python = `scope = {'__name__': 'test'}\nexec(${
    JSON.stringify(tcpConnector)
  }, scope)\nexec(${JSON.stringify(cases)}, scope)`;
  const result = await new Deno.Command("python3", { args: ["-c", python] })
    .output();
  assertEquals(result.code, 0, new TextDecoder().decode(result.stderr));
});
