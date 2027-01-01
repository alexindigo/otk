// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertRejects } from "@std/assert";
import {
  classifyAdbHostRequest,
  createAdbBrokerProxy,
  encodeAdbFrame,
  isAdbForwardRemote,
  readAdbBytes,
  readAdbFrame,
  writeAdbBytes,
} from "../mod.ts";
import {
  closeFake,
  FakeAdbServer,
  fakeAdbTransportId,
} from "../../../tests/support/fake-adb.ts";

Deno.test("host forward policy allows only numeric TCP local endpoints", () => {
  for (
    const local of [
      "local:/home/user/file",
      "localfilesystem:/home/user/file",
      "localabstract:secret",
      "localreserved:secret",
      "tcp:bad",
      "tcp:-1",
      "tcp:65536",
    ]
  ) {
    for (
      const subcommand of [
        `forward:${local};tcp:1`,
        `forward:norebind:${local};tcp:1`,
        `killforward:${local}`,
      ]
    ) {
      assertEquals(
        classifyAdbHostRequest(`host-serial:A:${subcommand}`, new Set(["A"]))
          .action,
        "deny",
        subcommand,
      );
    }
  }
  assertEquals(
    classifyAdbHostRequest("host-serial:A:forward:tcp:1;tcp:2", new Set(["A"]))
      .action,
    "allow-forward",
  );
});

const decoder = new TextDecoder();
const encoder = new TextEncoder();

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

function resolvedPort(response: string): number {
  assert(response.startsWith("OKAYOKAY"), response);
  const size = parseInt(response.slice(8, 12), 16);
  assertEquals(response.length, 12 + size);
  return Number(response.slice(12));
}

async function selectedExchange(
  path: string,
  serial: string,
  modern: boolean,
  command: string,
): Promise<string> {
  const conn = await Deno.connect({ transport: "unix", path });
  try {
    await writeAdbBytes(
      conn,
      encodeAdbFrame(
        modern ? `host:tport:serial:${serial}` : `host:transport:${serial}`,
      ),
    );
    assertEquals(decoder.decode(await readAdbBytes(conn, 4)), "OKAY");
    if (modern) assertEquals(await readAdbBytes(conn, 8), fakeAdbTransportId);
    await writeAdbBytes(conn, encodeAdbFrame(command));
    return await drain(conn);
  } finally {
    closeFake(conn);
  }
}

Deno.test("native-shaped post-select forward mutations share broker ownership in legacy and modern handshakes", async () => {
  const root = await Deno.makeTempDir({ prefix: "adb-native-" });
  const server = new FakeAdbServer();
  const proxy = await createAdbBrokerProxy({
    socketPath: root + "/a",
    resolveAllowedDevices: () =>
      ["A", "B"].map((serial) => ({ serial, adbPort: server.port })),
  });
  try {
    for (const modern of [false, true]) {
      const port = resolvedPort(
        await selectedExchange(
          root + "/a",
          "A",
          modern,
          "host:forward:tcp:0;tcp:7",
        ),
      );
      const client = await Deno.connect({ hostname: "127.0.0.1", port });
      try {
        await writeAdbBytes(client, encoder.encode("native payload"));
        assertEquals(
          decoder.decode(await readAdbBytes(client, 14)),
          "native payload",
        );
        for (
          const command of [
            "host:forward:localfilesystem:/host;tcp:7",
            "host:forward:tcp:0;host:kill",
            "host:forward:tcp:0;reverse:tcp:1",
            "host:killforward:tcp:65536",
            "host:kill",
            "host:transport:B",
            "host-serial:B:forward:tcp:0;tcp:7",
            "HOST:forward:tcp:0;tcp:7",
            "host:killforward-all",
          ]
        ) {
          const result = await selectedExchange(
            root + "/a",
            "A",
            modern,
            command,
          );
          assert(result.startsWith("FAIL"), command);
          assertEquals(
            result.length,
            8 + parseInt(result.slice(4, 8), 16),
            command,
          );
        }
        for (
          const command of [
            `host:forward:tcp:${port};tcp:9`,
            `host:killforward:tcp:${port}`,
          ]
        ) {
          assert(
            (await selectedExchange(root + "/a", "B", modern, command))
              .startsWith("FAIL"),
          );
        }
        assertEquals(
          await selectedExchange(
            root + "/a",
            "A",
            modern,
            `host:killforward:tcp:${port}`,
          ),
          "OKAYOKAY",
        );
        assertEquals(await client.read(new Uint8Array(1)), null);
        await assertRejects(() =>
          Deno.connect({ hostname: "127.0.0.1", port })
        );
      } finally {
        closeFake(client);
      }
    }
    assert(
      server.requests.every((command) =>
        [
          "host:transport:A",
          "host:transport:B",
          "host:tport:serial:A",
          "host:tport:serial:B",
          "tcp:7",
        ].includes(command)
      ),
    );
  } finally {
    await proxy.close();
    await server.close();
    await Deno.remove(root, { recursive: true });
  }
});

function interruptedReplyListener(
  path: string,
  writes: string[],
): Deno.UnixListener {
  const listener = Deno.listen({ transport: "unix", path });
  return new Proxy(listener, {
    get(target, key) {
      if (key === Symbol.asyncIterator) {
        return async function* () {
          for await (const conn of target) {
            let count = 0;
            yield new Proxy(conn, {
              get(socket, property) {
                if (property === "write") {
                  return (bytes: Uint8Array) => {
                    if (++count === 2) {
                      return Promise.reject(
                        new Error("fixture response write failed"),
                      );
                    }
                    const data = count === 1 ? bytes.subarray(0, 4) : bytes;
                    writes.push(decoder.decode(data));
                    return socket.write(data);
                  };
                }
                const value = Reflect.get(socket, property, socket);
                return typeof value === "function" ? value.bind(socket) : value;
              },
            });
          }
        };
      }
      const value = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

Deno.test("owned-forward response write failure never appends FAIL after success begins", async () => {
  const root = await Deno.makeTempDir({ prefix: "adb-reply-" });
  const writes: string[] = [];
  const proxy = await createAdbBrokerProxy({
    socketPath: root + "/a",
    resolveAllowedDevices: () => [{ serial: "A" }],
    listen: (path) => interruptedReplyListener(path, writes),
  });
  try {
    assertEquals(
      await exchange(root + "/a", "host-serial:A:forward:tcp:0;tcp:7"),
      "OKAY",
    );
    assertEquals(writes, ["OKAY"]);
  } finally {
    await proxy.close();
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("forward remote allowlist accepts device endpoints only", () => {
  for (
    const remote of [
      "tcp:0",
      "tcp:65535",
      "local:socket",
      "localabstract:name",
      "localreserved:name",
      "localfilesystem:/data/local/tmp/socket",
      "jdwp:123",
      "dev:/dev/foo",
      "dev-raw:/dev/foo",
      "vsock:3:1234",
    ]
  ) assert(isAdbForwardRemote(remote), remote);
  for (
    const remote of [
      "",
      "tcp:-1",
      "tcp:65536",
      "tcp:localhost:22",
      "dev-raw:",
      "dev-raw:/dev/foo\n",
      "local:",
      "jdwp:1x",
      "vsock:1:4294967296",
      "host:kill",
      "HOST:version",
      "reverse:forward:tcp:1;tcp:2",
      "ReVeRsE:list-forward",
      "tcp:1\n",
      "unknown:foo",
    ]
  ) {
    assertEquals(isAdbForwardRemote(remote), false, remote);
  }
});

Deno.test("owned forwards isolate proxies and serials, preserve external sockets and relay real TCP payloads", async () => {
  const root = await Deno.makeTempDir({ prefix: "a-" });
  const server = new FakeAdbServer();
  const external = Deno.listen({ hostname: "127.0.0.1", port: 0 });
  const devices = () =>
    ["A", "B"].map((serial) => ({ serial, adbPort: server.port }));
  const a = await createAdbBrokerProxy({
    socketPath: root + "/a",
    resolveAllowedDevices: devices,
  });
  const b = await createAdbBrokerProxy({
    socketPath: root + "/b",
    resolveAllowedDevices: devices,
  });
  const streams: Deno.Conn[] = [];
  try {
    const port = resolvedPort(
      await exchange(root + "/a", "host-serial:A:forward:tcp:0;tcp:7"),
    );
    assert(port > 0);
    const inventory = await exchange(root + "/a", "host:list-forward");
    assert(inventory.endsWith(`A tcp:${port} tcp:7\n`));
    assertEquals(await exchange(root + "/b", "host:list-forward"), "OKAY0000");
    assertEquals(
      await exchange(root + "/a", "host-serial:B:list-forward"),
      "OKAY0000",
    );
    for (const [path, serial] of [[root + "/a", "B"], [root + "/b", "A"]]) {
      for (
        const command of [
          `killforward:tcp:${port}`,
          `forward:tcp:${port};tcp:8`,
        ]
      ) {
        assert(
          (await exchange(path, `host-serial:${serial}:${command}`)).startsWith(
            "FAIL",
          ),
        );
      }
    }
    const externalPort = external.addr.port;
    for (
      const command of [
        `killforward:tcp:${externalPort}`,
        `forward:tcp:${externalPort};tcp:9`,
      ]
    ) {
      assert(
        (await exchange(root + "/a", `host-serial:A:${command}`)).startsWith(
          "FAIL",
        ),
      );
    }
    const externalClient = await Deno.connect({
      hostname: "127.0.0.1",
      port: externalPort,
    });
    streams.push(externalClient);
    const externalPeer = await external.accept();
    streams.push(externalPeer);
    await writeAdbBytes(externalPeer, encoder.encode("external survives"));
    assertEquals(
      decoder.decode(await readAdbBytes(externalClient, 17)),
      "external survives",
    );
    const first = await Deno.connect({ hostname: "127.0.0.1", port });
    streams.push(first);
    await writeAdbBytes(first, encoder.encode("first"));
    assertEquals(decoder.decode(await readAdbBytes(first, 5)), "first");
    assert(server.requests.includes("tcp:7"));
    assert(
      (await exchange(
        root + "/a",
        `host-serial:A:forward:norebind:tcp:${port};tcp:8`,
      )).startsWith("FAIL"),
    );
    assertEquals(
      resolvedPort(
        await exchange(root + "/a", `host-serial:A:forward:tcp:${port};tcp:8`),
      ),
      port,
    );
    const second = await Deno.connect({ hostname: "127.0.0.1", port });
    streams.push(second);
    await writeAdbBytes(second, encoder.encode("second"));
    assertEquals(decoder.decode(await readAdbBytes(second, 6)), "second");
    assert(server.requests.includes("tcp:8"));
    await writeAdbBytes(first, encoder.encode("old stream"));
    assertEquals(decoder.decode(await readAdbBytes(first, 10)), "old stream");
    assertEquals(
      await exchange(root + "/a", `host-serial:A:killforward:tcp:${port}`),
      "OKAYOKAY",
    );
    assertEquals(await first.read(new Uint8Array(1)), null);
    assertEquals(await second.read(new Uint8Array(1)), null);
    await assertRejects(() => Deno.connect({ hostname: "127.0.0.1", port }));
    assertEquals(await exchange(root + "/a", "host:list-forward"), "OKAY0000");
    assert(
      !server.requests.some((command) =>
        /(?:list-forward|:forward:|killforward)/.test(command)
      ),
    );
  } finally {
    streams.forEach(closeFake);
    closeFake(external);
    await a.close();
    await b.close();
    await server.close();
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("forward revoke, endpoint change and close retire listeners and active sockets immediately", async () => {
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
      const port = resolvedPort(
        await exchange(root + "/a", "host-serial:A:forward:tcp:0;tcp:9"),
      );
      client = await Deno.connect({ hostname: "127.0.0.1", port });
      await writeAdbBytes(client, encoder.encode("ready"));
      assertEquals(decoder.decode(await readAdbBytes(client, 5)), "ready");
      const count = server.requests.length;
      if (reason === "close") await proxy.close();
      else {
        devices = reason === "revoke"
          ? []
          : [{ serial: "A", adbPort: server.port + 1 }];
        changed();
      }
      assertEquals(await client.read(new Uint8Array(1)), null);
      await assertRejects(() => Deno.connect({ hostname: "127.0.0.1", port }));
      assertEquals(server.requests.length, count);
      if (reason !== "close") {
        assertEquals(
          await exchange(root + "/a", "host:list-forward"),
          "OKAY0000",
        );
      }
    } finally {
      if (client) closeFake(client);
      await proxy.close();
      await server.close();
      await Deno.remove(root, { recursive: true });
    }
  }
});

Deno.test("forward endpoint denials happen before any upstream I/O", async () => {
  const root = await Deno.makeTempDir({ prefix: "a-" });
  let connects = 0;
  const proxy = await createAdbBrokerProxy({
    socketPath: root + "/a",
    resolveAllowedDevices: () => [{ serial: "A" }],
    connectUpstream() {
      connects++;
      return Promise.reject(new Error("must not connect"));
    },
  });
  try {
    for (
      const local of [
        "local:/host/file",
        "localfilesystem:/host/file",
        "localabstract:name",
        "localreserved:name",
      ]
    ) {
      for (
        const command of [`forward:${local};tcp:7`, `killforward:${local}`]
      ) {
        assert(
          (await exchange(root + "/a", `host-serial:A:${command}`)).startsWith(
            "FAIL",
          ),
        );
      }
    }
    for (
      const remote of [
        "host:kill",
        "HOST:version",
        "reverse:forward:tcp:7;tcp:22",
        "tcp:65536",
      ]
    ) {
      assert(
        (await exchange(root + "/a", `host-serial:A:forward:tcp:0;${remote}`))
          .startsWith("FAIL"),
      );
    }
    assertEquals(connects, 0);
  } finally {
    await proxy.close();
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("owned-forward stdin EOF drains delayed device output before closing", async () => {
  const root = await Deno.makeTempDir({ prefix: "a-" });
  const server = new FakeAdbServer();
  const proxy = await createAdbBrokerProxy({
    socketPath: root + "/a",
    resolveAllowedDevices: () => [{ serial: "A", adbPort: server.port }],
  });
  let client: Deno.Conn | undefined;
  try {
    const port = resolvedPort(
      await exchange(
        root + "/a",
        "host-serial:A:forward:tcp:0;localabstract:echo-delayed",
      ),
    );
    client = await Deno.connect({ hostname: "127.0.0.1", port });
    await client.closeWrite();
    assertEquals(await drain(client), "after-stdin-eof");
    assert(server.requests.includes("host:transport:A"));
    assert(server.requests.includes("localabstract:echo-delayed"));
  } finally {
    if (client) closeFake(client);
    await proxy.close();
    await server.close();
    await Deno.remove(root, { recursive: true });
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

Deno.test("owned-forward clients share the Unix connection cap and recover admission after cleanup", async () => {
  const root = await Deno.makeTempDir({ prefix: "a-" });
  const server = new FakeAdbServer();
  const proxy = await createAdbBrokerProxy({
    socketPath: root + "/a",
    maxConnections: 1,
    resolveAllowedDevices: () => [{ serial: "A", adbPort: server.port }],
  });
  const clients: Deno.Conn[] = [];
  try {
    const port = resolvedPort(
      await exchange(root + "/a", "host-serial:A:forward:tcp:0;tcp:7"),
    );
    const first = await Deno.connect({ hostname: "127.0.0.1", port });
    clients.push(first);
    await writeAdbBytes(first, encoder.encode("one"));
    assertEquals(decoder.decode(await readAdbBytes(first, 3)), "one");
    const before = server.requests.length;
    const excess = await Deno.connect({ hostname: "127.0.0.1", port });
    clients.push(excess);
    assertEquals(await excess.read(new Uint8Array(1)), null);
    const unix = await Deno.connect({ transport: "unix", path: root + "/a" });
    clients.push(unix);
    assertEquals(await unix.read(new Uint8Array(1)), null);
    assertEquals(server.requests.length, before);
    await first.closeWrite();
    assertEquals(await first.read(new Uint8Array(1)), null);
    const recovered = await Deno.connect({ hostname: "127.0.0.1", port });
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

Deno.test("revoke during a pending forward upstream connect closes its late result without selecting a device", async () => {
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
  let client: Deno.Conn | undefined;
  try {
    const port = resolvedPort(
      await exchange(root + "/a", "host-serial:A:forward:tcp:0;tcp:7"),
    );
    client = await Deno.connect({ hostname: "127.0.0.1", port });
    await connecting.promise;
    allowed = false;
    changed();
    assertEquals(await client.read(new Uint8Array(1)), null);
    resume.resolve();
    await proxy.close();
    assertEquals(server.requests, []);
  } finally {
    resume.resolve();
    if (client) closeFake(client);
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
          await writeAdbBytes(client, encodeAdbFrame(selection));
          assertEquals(
            new TextDecoder().decode(await readAdbBytes(client, 4)),
            "OKAY",
          );
          if (selection.startsWith("host:tport:")) {
            assertEquals(await readAdbBytes(client, 8), fakeAdbTransportId);
          }
          await writeAdbBytes(client, encodeAdbFrame(service));
          assertEquals(
            new TextDecoder().decode(await readAdbBytes(client, 4)),
            "FAIL",
            service,
          );
          await readAdbFrame(client);
          assert(!server.requests.includes(service));
        } finally {
          closeFake(client);
        }
      }
    }
  } finally {
    await proxy.close();
    await server.close();
    await Deno.remove(root, { recursive: true });
  }
});
