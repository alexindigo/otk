// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertRejects } from "@std/assert";
import {
  classifyAdbHostRequest,
  createAdbBrokerProxy,
  encodeAdbFrame,
  readAdbBytes,
  readAdbFrame,
  writeAdbBytes,
} from "../mod.ts";
import {
  closeFake,
  FakeAdbServer,
  fakeAdbTransportId,
} from "../../../tests/support/fake-adb.ts";

const decoder = new TextDecoder();
const encoder = new TextEncoder();
const forwardingDenied =
  "ADB host port forwarding is not allowed by OTK broker";

async function exchange(path: string, command: string): Promise<string> {
  const conn = await Deno.connect({ transport: "unix", path });
  try {
    await writeAdbBytes(conn, encodeAdbFrame(command));
    return await drain(conn);
  } finally {
    closeFake(conn);
  }
}

async function drain(conn: Deno.Conn): Promise<string> {
  let output = "";
  const buffer = new Uint8Array(1024);
  while (true) {
    const n = await conn.read(buffer);
    if (n === null) return output;
    output += decoder.decode(buffer.subarray(0, n));
  }
}

async function select(
  conn: Deno.Conn,
  serial: string,
  modern: boolean,
): Promise<void> {
  await writeAdbBytes(
    conn,
    encodeAdbFrame(
      modern ? `host:tport:serial:${serial}` : `host:transport:${serial}`,
    ),
  );
  assertEquals(decoder.decode(await readAdbBytes(conn, 4)), "OKAY");
  if (modern) assertEquals(await readAdbBytes(conn, 8), fakeAdbTransportId);
}

async function selectedExchange(
  path: string,
  serial: string,
  modern: boolean,
  command: string,
): Promise<string> {
  const conn = await Deno.connect({ transport: "unix", path });
  try {
    await select(conn, serial, modern);
    await writeAdbBytes(conn, encodeAdbFrame(command));
    return await drain(conn);
  } finally {
    closeFake(conn);
  }
}

async function openService(
  path: string,
  serial: string,
  modern: boolean,
  service: string,
): Promise<Deno.Conn> {
  const conn = await Deno.connect({ transport: "unix", path });
  try {
    await select(conn, serial, modern);
    await writeAdbBytes(conn, encodeAdbFrame(service));
    assertEquals(decoder.decode(await readAdbBytes(conn, 4)), "OKAY");
    return conn;
  } catch (error) {
    closeFake(conn);
    throw error;
  }
}

function assertDenied(
  response: string,
  command: string,
  reason?: string,
): void {
  assert(response.startsWith("FAIL"), command);
  assertEquals(
    response.length,
    8 + parseInt(response.slice(4, 8), 16),
    command,
  );
  if (reason) assertEquals(response.slice(8), reason, command);
}

function forwardingCommands(): string[] {
  const commands = [
    "forward",
    "killforward",
    "list-forward",
    "killforward-all",
  ];
  for (
    const local of [
      "tcp:0",
      "tcp:65535",
      "tcp:65536",
      "tcp:-1",
      "tcp:bad",
      "local:/host/file",
      "localfilesystem:/host/file",
      "localabstract:name",
      "localreserved:name",
    ]
  ) {
    commands.push(
      `forward:${local};tcp:7`,
      `forward:norebind:${local};tcp:7`,
      `killforward:${local}`,
    );
  }
  for (
    const remote of [
      "localabstract:name",
      "jdwp:123",
      "dev:/dev/foo",
      "dev-raw:/dev/foo",
      "vsock:3:1234",
      "host:kill",
      "HOST:version",
      "reverse:forward:tcp:7;tcp:22",
      "tcp:65536",
      "",
    ]
  ) commands.push(`forward:tcp:0;${remote}`);
  return commands;
}

function forwardingRequests(): string[] {
  return [
    "",
    "host:",
    "host-any:",
    "host-usb:",
    "host:any:",
    "host-serial:A:",
    "host-serial:B:",
    "host-serial:net:5555:",
  ].flatMap((prefix) =>
    forwardingCommands().flatMap((command) => [
      prefix + command,
      (prefix + command).toUpperCase(),
    ])
  );
}

Deno.test("all initial forward/list/remove forms deny before any upstream I/O", async () => {
  const root = await Deno.makeTempDir({ prefix: "a-" });
  let connects = 0;
  const proxy = await createAdbBrokerProxy({
    socketPath: root + "/a",
    resolveAllowedDevices: () => [{ serial: "A" }, { serial: "net:5555" }],
    connectUpstream() {
      connects++;
      return Promise.reject(new Error("must not connect"));
    },
  });
  try {
    for (const command of forwardingRequests()) {
      const verdict = classifyAdbHostRequest(
        command,
        new Set(["A", "net:5555"]),
      );
      assertEquals(verdict.action, "deny", command);
      const reason = command.startsWith("host-serial:B:") ||
          command.startsWith("HOST-SERIAL:")
        ? undefined
        : forwardingDenied;
      assertDenied(await exchange(root + "/a", command), command, reason);
    }
    for (
      const command of [
        "reverse:forward:tcp:1;tcp:2",
        "reverse:list-forward",
        "reverse:killforward:tcp:1",
      ]
    ) {
      assertDenied(await exchange(root + "/a", command), command);
    }
    assertEquals(connects, 0);
  } finally {
    await proxy.close();
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("legacy and modern selected sockets deny every forward form before upstream service I/O", async () => {
  const root = await Deno.makeTempDir({ prefix: "a-" });
  const server = new FakeAdbServer();
  const proxy = await createAdbBrokerProxy({
    socketPath: root + "/a",
    resolveAllowedDevices: () => [{ serial: "A", adbPort: server.port }],
  });
  try {
    for (const modern of [false, true]) {
      const selection = modern ? "host:tport:serial:A" : "host:transport:A";
      for (
        const command of [
          ...forwardingRequests(),
          "host:kill",
          "host:transport:B",
          "HOST:version",
        ]
      ) {
        const before = server.requests.length;
        const reason = /^host-serial:/i.test(command)
          ? undefined
          : /^(?:host:kill$|host:transport:|HOST:version$)/.test(command)
          ? undefined
          : forwardingDenied;
        assertDenied(
          await selectedExchange(root + "/a", "A", modern, command),
          command,
          reason,
        );
        assertEquals(server.requests.slice(before), [selection], command);
      }
    }
    assertEquals(server.unexpectedRequests, []);
  } finally {
    await proxy.close();
    await server.close();
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("fake daemon records and rejects unexpected host and selected mutations", async () => {
  const server = new FakeAdbServer();
  const command = "host-serial:A:forward:tcp:0;tcp:7";
  try {
    for (const modern of [undefined, false, true]) {
      const conn = await Deno.connect({
        hostname: "127.0.0.1",
        port: server.port,
      });
      try {
        if (modern !== undefined) await select(conn, "A", modern);
        await writeAdbBytes(conn, encodeAdbFrame(command));
        assertDenied(await drain(conn), command, "Unexpected fake ADB request");
      } finally {
        closeFake(conn);
      }
    }
    assertEquals(server.unexpectedRequests, [command, command, command]);
  } finally {
    await server.close();
  }
});

Deno.test("colon serial metadata/features remain valid while actual forwarding subcommands deny", async () => {
  const root = await Deno.makeTempDir({ prefix: "a-" });
  const server = new FakeAdbServer();
  const serials = [
    "net:forward:alias",
    "net:killforward:alias",
    "net:list-forward:alias",
  ];
  const proxy = await createAdbBrokerProxy({
    socketPath: root + "/a",
    resolveAllowedDevices: () =>
      serials.map((serial) => ({ serial, adbPort: server.port })),
  });
  try {
    const allowed = new Set([...serials, "net"]);
    for (const serial of serials) {
      for (
        const service of [
          "get-state",
          "get-serialno",
          "get-devpath",
          "features",
        ]
      ) {
        const command = `host-serial:${serial}:${service}`;
        assertEquals(classifyAdbHostRequest(command, allowed), {
          action: "allow-forward",
          serial,
          rewritten: command,
        });
        assertEquals(
          await exchange(root + "/a", command),
          service === "get-state"
            ? "OKAY0006device"
            : service === "features"
            ? "OKAY000cshell_v2,cmd"
            : "OKAY00040029",
        );
        assertEquals(server.requests.at(-1), command);
      }
      for (
        const service of [
          "forward:tcp:0;tcp:7",
          "killforward:tcp:1",
          "list-forward",
          "killforward-all",
        ]
      ) {
        const command = `host-serial:${serial}:${service}`;
        const before = server.requests.length;
        assertEquals(classifyAdbHostRequest(command, allowed), {
          action: "deny",
          reason: forwardingDenied,
        });
        assertDenied(
          await exchange(root + "/a", command),
          command,
          forwardingDenied,
        );
        assertEquals(server.requests.length, before);
      }
    }
    assertEquals(server.unexpectedRequests, []);
  } finally {
    await proxy.close();
    await server.close();
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("direct private-socket TCP and device services relay binary bytes in both handshakes", async () => {
  const root = await Deno.makeTempDir({ prefix: "a-" });
  const server = new FakeAdbServer();
  const proxy = await createAdbBrokerProxy({
    socketPath: root + "/a",
    resolveAllowedDevices: () => [{ serial: "A", adbPort: server.port }],
  });
  const payload = Uint8Array.from({ length: 65539 }, (_, index) => index % 256);
  try {
    for (const modern of [false, true]) {
      for (const service of ["tcp:7", "jdwp:123", "localabstract:echo"]) {
        const client = await openService(root + "/a", "A", modern, service);
        try {
          await writeAdbBytes(client, payload);
          assertEquals(await readAdbBytes(client, payload.length), payload);
          await client.closeWrite();
          assertEquals(await client.read(new Uint8Array(1)), null);
        } finally {
          closeFake(client);
        }
      }
    }
    assertEquals(server.unexpectedRequests, []);
  } finally {
    await proxy.close();
    await server.close();
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("direct TCP stdin EOF drains delayed device output before closing", async () => {
  const root = await Deno.makeTempDir({ prefix: "a-" });
  const server = new FakeAdbServer();
  const proxy = await createAdbBrokerProxy({
    socketPath: root + "/a",
    resolveAllowedDevices: () => [{ serial: "A", adbPort: server.port }],
  });
  try {
    for (const modern of [false, true]) {
      const client = await openService(root + "/a", "A", modern, "tcp:8");
      try {
        await client.closeWrite();
        assertEquals(await drain(client), "after-stdin-eof");
      } finally {
        closeFake(client);
      }
    }
    assert(server.requests.includes("tcp:8"));
  } finally {
    await proxy.close();
    await server.close();
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("direct TCP revoke, endpoint change and close retire idle streams without upstream mutation", async () => {
  for (const modern of [false, true]) {
    for (const reason of ["revoke", "endpoint", "close"]) {
      const root = await Deno.makeTempDir({ prefix: "a-" });
      const server = new FakeAdbServer();
      let devices = [{ serial: "A", adbPort: server.port }];
      let changed = () => {};
      const proxy = await createAdbBrokerProxy({
        socketPath: root + "/a",
        resolveAllowedDevices: () => devices,
        subscribeGrants(listener) {
          changed = listener;
          return () => {};
        },
      });
      let client: Deno.Conn | undefined;
      try {
        client = await openService(root + "/a", "A", modern, "tcp:7");
        await writeAdbBytes(client, encoder.encode("ready"));
        assertEquals(decoder.decode(await readAdbBytes(client, 5)), "ready");
        const before = [...server.requests];
        if (reason === "close") await proxy.close();
        else {
          devices = reason === "revoke"
            ? []
            : [{ serial: "A", adbPort: server.port + 1 }];
          changed();
        }
        assertEquals(await client.read(new Uint8Array(1)), null);
        assertEquals(server.requests, before);
        if (reason === "revoke") {
          assertDenied(
            await exchange(root + "/a", "host:transport:A"),
            "revoked selection",
          );
          assertEquals(server.requests, before);
        }
      } finally {
        if (client) closeFake(client);
        await proxy.close();
        await server.close();
        await Deno.remove(root, { recursive: true });
      }
    }
  }
});

Deno.test("plain host state and wait route only the sole grant; metadata uses its configured server", async () => {
  const root = await Deno.makeTempDir({ prefix: "a-" });
  const server = new FakeAdbServer();
  let serials = ["A"];
  const endpoints: { hostname: string; port: number }[] = [];
  const proxy = await createAdbBrokerProxy({
    socketPath: root + "/a",
    resolveAllowedDevices: () =>
      serials.map((serial) => ({ serial, adbPort: server.port })),
    connectUpstream(endpoint) {
      endpoints.push(endpoint);
      return Deno.connect(endpoint);
    },
  });
  try {
    assertEquals(
      await exchange(root + "/a", "host:get-state"),
      "OKAY0006device",
    );
    assertEquals(
      await exchange(root + "/a", "host:wait-for-any-device"),
      "OKAYOKAY",
    );
    for (const command of ["get-serialno", "get-devpath"]) {
      assertEquals(
        await exchange(root + "/a", `host:${command}`),
        "OKAY00040029",
      );
      assert(server.requests.includes(`host-serial:A:${command}`));
    }
    assert(server.requests.includes("host-serial:A:get-state"));
    assert(server.requests.includes("host-serial:A:wait-for-any-device"));
    for (
      const command of ["host:version", "host:features", "host:host-features"]
    ) {
      assert((await exchange(root + "/a", command)).startsWith("OKAY"));
    }
    assert(endpoints.every((endpoint) => endpoint.port === server.port));
    for (const grants of [[], ["A", "B"]]) {
      serials = grants;
      for (
        const command of [
          "host:get-state",
          "host:get-serialno",
          "host:get-devpath",
          "host:wait-for-any-device",
        ]
      ) {
        assert((await exchange(root + "/a", command)).startsWith("FAIL"));
      }
    }
  } finally {
    await proxy.close();
    await server.close();
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("upstream connection failure returns a valid FAIL frame and no-grant metadata uses default endpoint", async () => {
  const root = await Deno.makeTempDir({ prefix: "a-" });
  const endpoints: unknown[] = [];
  const proxy = await createAdbBrokerProxy({
    socketPath: root + "/a",
    resolveAllowedDevices: () => [],
    connectUpstream(endpoint) {
      endpoints.push(endpoint);
      return Promise.reject(new Error("unavailable"));
    },
  });
  try {
    const result = await exchange(root + "/a", "host:version");
    assert(result.startsWith("FAIL"));
    assertEquals(result.length, 8 + parseInt(result.slice(4, 8), 16));
    assertEquals(endpoints, [{ hostname: "127.0.0.1", port: 5037 }]);
  } finally {
    await proxy.close();
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("client disconnect cancels and joins a pending upstream wait", async () => {
  const root = await Deno.makeTempDir({ prefix: "a-" });
  const server = new FakeAdbServer();
  server.blockWait = true;
  const proxy = await createAdbBrokerProxy({
    socketPath: root + "/a",
    resolveAllowedDevices: () => [{ serial: "A", adbPort: server.port }],
  });
  const client = await Deno.connect({ transport: "unix", path: root + "/a" });
  try {
    await writeAdbBytes(client, encodeAdbFrame("host:wait-for-any-device"));
    await server.waitEntered.promise;
    closeFake(client);
    await server.waitReleased.promise;
  } finally {
    closeFake(client);
    await proxy.close();
    await server.close();
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("upstream tracker loss closes the scoped client and permits a fresh subscription", async () => {
  const root = await Deno.makeTempDir({ prefix: "a-" });
  const server = new FakeAdbServer();
  const proxy = await createAdbBrokerProxy({
    socketPath: root + "/a",
    resolveAllowedDevices: () => [{ serial: "A", adbPort: server.port }],
  });
  try {
    for (let attempt = 0; attempt < 2; attempt++) {
      const client = await Deno.connect({
        transport: "unix",
        path: root + "/a",
      });
      try {
        await writeAdbBytes(client, encodeAdbFrame("host:track-devices"));
        assertEquals(decoder.decode(await readAdbBytes(client, 4)), "OKAY");
        let snapshot = await readAdbFrame(client);
        if (!snapshot) snapshot = await readAdbFrame(client);
        assert(snapshot.includes("A"));
        for (const tracker of server.trackers) closeFake(tracker);
        assertEquals(await client.read(new Uint8Array(1)), null);
      } finally {
        closeFake(client);
      }
    }
  } finally {
    await proxy.close();
    await server.close();
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("proxy enforces the default 64 client limit and joins every accepted client on close", async () => {
  const root = await Deno.makeTempDir({ prefix: "a-" });
  const proxy = await createAdbBrokerProxy({
    socketPath: root + "/a",
    resolveAllowedDevices: () => [],
  });
  const clients: Deno.Conn[] = [];
  try {
    for (let i = 0; i < 64; i++) {
      clients.push(
        await Deno.connect({ transport: "unix", path: root + "/a" }),
      );
    }
    const excess = await Deno.connect({ transport: "unix", path: root + "/a" });
    clients.push(excess);
    assertEquals(await excess.read(new Uint8Array(1)), null);
    await proxy.close();
    for (const client of clients.slice(0, 64)) {
      assertEquals(await client.read(new Uint8Array(1)), null);
    }
  } finally {
    clients.forEach(closeFake);
    await proxy.close();
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("direct service streams share the Unix connection cap and recover admission after cleanup", async () => {
  const root = await Deno.makeTempDir({ prefix: "a-" });
  const server = new FakeAdbServer();
  const proxy = await createAdbBrokerProxy({
    socketPath: root + "/a",
    maxConnections: 1,
    resolveAllowedDevices: () => [{ serial: "A", adbPort: server.port }],
  });
  const clients: Deno.Conn[] = [];
  try {
    const first = await openService(root + "/a", "A", false, "tcp:7");
    clients.push(first);
    await writeAdbBytes(first, encoder.encode("one"));
    assertEquals(decoder.decode(await readAdbBytes(first, 3)), "one");
    const before = server.requests.length;
    const excess = await Deno.connect({ transport: "unix", path: root + "/a" });
    clients.push(excess);
    assertEquals(await excess.read(new Uint8Array(1)), null);
    assertEquals(server.requests.length, before);
    await first.closeWrite();
    assertEquals(await first.read(new Uint8Array(1)), null);
    const recovered = await openService(root + "/a", "A", true, "tcp:7");
    clients.push(recovered);
    await writeAdbBytes(recovered, encoder.encode("two"));
    assertEquals(decoder.decode(await readAdbBytes(recovered, 3)), "two");
    await proxy.close();
    assertEquals(await recovered.read(new Uint8Array(1)), null);
  } finally {
    clients.forEach(closeFake);
    await proxy.close();
    await server.close();
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("revoke during a pending direct upstream connect closes its late result without selecting a device", async () => {
  const root = await Deno.makeTempDir({ prefix: "a-" });
  const server = new FakeAdbServer();
  const connecting = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  let allowed = true;
  let changed = () => {};
  const proxy = await createAdbBrokerProxy({
    socketPath: root + "/a",
    resolveAllowedDevices: () =>
      allowed ? [{ serial: "A", adbPort: server.port }] : [],
    subscribeGrants(listener) {
      changed = listener;
      return () => {};
    },
    async connectUpstream(endpoint) {
      connecting.resolve();
      await resume.promise;
      return await Deno.connect(endpoint);
    },
  });
  const client = await Deno.connect({ transport: "unix", path: root + "/a" });
  try {
    await writeAdbBytes(client, encodeAdbFrame("host:transport:A"));
    await connecting.promise;
    allowed = false;
    changed();
    resume.resolve();
    assertEquals(await client.read(new Uint8Array(1)), null);
    await proxy.close();
    assertEquals(server.requests, []);
  } finally {
    resume.resolve();
    closeFake(client);
    await proxy.close();
    await server.close();
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("accept-loop rejection is observed immediately and closes the proxy with no unhandled rejection", async () => {
  const root = await Deno.makeTempDir({ prefix: "a-" });
  const failure = Promise.withResolvers<Deno.Conn>();
  const unhandled: unknown[] = [];
  const onUnhandled = (event: PromiseRejectionEvent) => {
    unhandled.push(event.reason);
    event.preventDefault();
  };
  const logged = Promise.withResolvers<void>();
  const original = console.error;
  console.error = () => logged.resolve();
  addEventListener("unhandledrejection", onUnhandled);
  let listener: Deno.UnixListener | undefined;
  const proxy = await createAdbBrokerProxy({
    socketPath: root + "/a",
    resolveAllowedDevices: () => [],
    listen(path) {
      listener = Deno.listen({ transport: "unix", path });
      return new Proxy(listener, {
        get(target, key) {
          if (key === Symbol.asyncIterator) {
            return () => ({ next: () => failure.promise });
          }
          const value = Reflect.get(target, key, target);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
    },
  });
  try {
    failure.reject(new Error("injected accept failure"));
    await logged.promise;
    await proxy.close();
    await assertRejects(() => Deno.lstat(root + "/a"), Deno.errors.NotFound);
    assertEquals(unhandled, []);
  } finally {
    console.error = original;
    removeEventListener("unhandledrejection", onUnhandled);
    await proxy.close();
    if (listener) closeFake(listener);
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("reverse services cannot tunnel a selected device back into host loopback", async () => {
  const root = await Deno.makeTempDir({ prefix: "a-" });
  const server = new FakeAdbServer();
  const path = root + "/a";
  const proxy = await createAdbBrokerProxy({
    socketPath: path,
    resolveAllowedDevices: () => [{ serial: "A", adbPort: server.port }],
  });
  try {
    for (const selection of ["host:transport:A", "host:tport:serial:A"]) {
      for (
        const service of [
          "reverse:forward:tcp:6000;tcp:5037",
          "reverse:forward:norebind:tcp:6000;tcp:22",
          "reverse:list-forward",
          "reverse:killforward:tcp:6000",
          "REVERSE:forward:tcp:6000;tcp:5037",
        ]
      ) {
        const client = await Deno.connect({ transport: "unix", path });
        try {
          const before = server.requests.length;
          await writeAdbBytes(client, encodeAdbFrame(selection));
          assertEquals(decoder.decode(await readAdbBytes(client, 4)), "OKAY");
          if (selection.startsWith("host:tport:")) {
            assertEquals(await readAdbBytes(client, 8), fakeAdbTransportId);
          }
          await writeAdbBytes(client, encodeAdbFrame(service));
          assertEquals(
            decoder.decode(await readAdbBytes(client, 4)),
            "FAIL",
            service,
          );
          await readAdbFrame(client);
          assertEquals(server.requests.slice(before), [selection]);
        } finally {
          closeFake(client);
        }
      }
    }
    assertEquals(server.unexpectedRequests, []);
  } finally {
    await proxy.close();
    await server.close();
    await Deno.remove(root, { recursive: true });
  }
});
