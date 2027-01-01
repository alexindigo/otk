// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertRejects, assertThrows } from "@std/assert";
import {
  type AdbAllowedDevice,
  classifyAdbHostRequest,
  createAdbBrokerProxy,
  encodeAdbFrame,
  filterAdbDevicesPayload,
  filterAdbForwardPayload,
  readAdbBytes,
  readAdbFrame,
  writeAdbBytes,
} from "../proxy.ts";
import {
  closeFake,
  FakeAdbServer,
  fakeAdbTransportId,
} from "../../../tests/support/fake-adb.ts";

Deno.test("ADB host policy is deny-by-default, serial-qualified and unambiguous", () => {
  const sole = new Set(["A"]), both = new Set(["A", "B"]);
  for (
    const command of [
      "host:kill",
      "host:connect:x",
      "host:disconnect:x",
      "host:pair:x",
      "host:mdns:services",
      "host:killforward-all",
      "host:transport-local",
      "host:tport:local",
      "host:tport:serial:B",
      "host:tport:unknown",
      "host:transport-id:1",
      "host:unknown",
      "host:transport:B",
      "host-serial:B:get-state",
      "host-serial:A:killforward-all",
      "host-serial:A:kill",
    ]
  ) assertEquals(classifyAdbHostRequest(command, sole).action, "deny", command);
  assertEquals(
    classifyAdbHostRequest("host:transport-any", new Set()).action,
    "deny",
  );
  assertEquals(
    classifyAdbHostRequest("host:transport-usb", both).action,
    "deny",
  );
  for (const command of ["host:tport:any", "host:tport:usb"]) {
    assertEquals(classifyAdbHostRequest(command, new Set()).action, "deny");
    assertEquals(classifyAdbHostRequest(command, both).action, "deny");
    assertEquals(classifyAdbHostRequest(command, sole), {
      action: "allow-forward",
      rewritten: "host:tport:serial:A",
      serial: "A",
      switchToPipe: true,
      transportId: true,
    });
  }
  assertEquals(classifyAdbHostRequest("host:tport:serial:A", sole), {
    action: "allow-forward",
    serial: "A",
    switchToPipe: true,
    transportId: true,
  });
  assertEquals(classifyAdbHostRequest("host:transport-any", sole), {
    action: "allow-forward",
    rewritten: "host:transport:A",
    serial: "A",
    switchToPipe: true,
  });
  for (const prefix of ["host-any:", "host-usb:", "host:any:"]) {
    const verdict = classifyAdbHostRequest(prefix + "get-state", sole);
    assert(verdict.action === "allow-forward");
    assertEquals(verdict.rewritten, "host-serial:A:get-state");
  }
  assertEquals(
    classifyAdbHostRequest(
      "host-serial:192.168.0.2:5555:get-state",
      new Set(["192.168.0.2:5555"]),
    ).action,
    "allow-forward",
  );
  for (
    const command of [
      "host:devices",
      "host:devices-l",
      "host:track-devices",
      "host:track-devices-l",
      "host:list-forward",
      "host:version",
      "host:features",
      "host:host-features",
      "host-serial:A:forward:tcp:1;tcp:2",
    ]
  ) {
    assertEquals(classifyAdbHostRequest(command, sole).action, "allow-forward");
  }
  assertEquals(
    filterAdbDevicesPayload("A\tdevice\nB\tdevice\n", sole),
    "A\tdevice\n",
  );
  assertEquals(
    filterAdbForwardPayload("A tcp:1 tcp:2\nB tcp:3 tcp:4\n", sole),
    "A tcp:1 tcp:2\n",
  );
  assertEquals(new TextDecoder().decode(encodeAdbFrame("hi")), "0002hi");
  assertEquals(
    new TextDecoder().decode(encodeAdbFrame("\u00e9")).slice(0, 4),
    "0002",
  );
  assertThrows(() => encodeAdbFrame("a".repeat(65536)));
});

async function request(
  path: string,
  command: string,
): Promise<{ status: string; payload: string }> {
  const conn = await Deno.connect({ transport: "unix", path });
  try {
    await writeAdbBytes(conn, encodeAdbFrame(command));
    const status = new TextDecoder().decode(await readAdbBytes(conn, 4));
    return { status, payload: await readAdbFrame(conn) };
  } finally {
    conn.close();
  }
}

Deno.test("ADB proxy loopback TCP integration filters live grants, tracking and forwarding; pipes only granted transports", async () => {
  const root = await Deno.makeTempDir({ prefix: "adb-" });
  const server = new FakeAdbServer();
  let serials = ["A"];
  let changed = () => {};
  const devices = (): AdbAllowedDevice[] =>
    serials.map((serial) => ({ serial, adbPort: server.port }));
  const path = root + "/a";
  const proxy = await createAdbBrokerProxy({
    socketPath: path,
    resolveAllowedDevices: devices,
    subscribeGrants(listener) {
      changed = listener;
      return () => {
        changed = () => {};
      };
    },
  });
  const clients: Deno.Conn[] = [];
  try {
    assertEquals((await Deno.lstat(path)).mode! & 0o777, 0o600);
    assertEquals(await request(path, "host:devices-l"), {
      status: "OKAY",
      payload: "A\tdevice model:Pixel_10a\n",
    });
    assertEquals(await request(path, "host:list-forward"), {
      status: "OKAY",
      payload: "A tcp:1 tcp:2\n",
    });
    assertEquals((await request(path, "host:kill")).status, "FAIL");
    assertEquals((await request(path, "host:transport:B")).status, "FAIL");
    assert(!server.requests.includes("host:kill"));
    assert(!server.requests.includes("host:transport:B"));
    const track = await Deno.connect({ transport: "unix", path });
    clients.push(track);
    await writeAdbBytes(track, encodeAdbFrame("host:track-devices-l"));
    assertEquals(
      new TextDecoder().decode(await readAdbBytes(track, 4)),
      "OKAY",
    );
    // Subscription emits an initial empty scoped snapshot, then the upstream snapshot.
    let frame = await readAdbFrame(track);
    if (!frame) frame = await readAdbFrame(track);
    assertEquals(frame, "A\tdevice model:Pixel_10a\n");
    serials = ["A", "B"];
    changed();
    assertEquals(await readAdbFrame(track), server.payload);
    assertEquals((await request(path, "host:transport-any")).status, "FAIL");
    serials = ["A"];
    changed();
    assertEquals(await readAdbFrame(track), "A\tdevice model:Pixel_10a\n");
    const pipe = await Deno.connect({ transport: "unix", path });
    clients.push(pipe);
    await writeAdbBytes(pipe, encodeAdbFrame("host:transport-any"));
    assertEquals(new TextDecoder().decode(await readAdbBytes(pipe, 4)), "OKAY");
    await writeAdbBytes(pipe, encodeAdbFrame("shell:echo"));
    assertEquals(new TextDecoder().decode(await readAdbBytes(pipe, 4)), "OKAY");
    await writeAdbBytes(pipe, new TextEncoder().encode("full duplex"));
    assertEquals(
      new TextDecoder().decode(await readAdbBytes(pipe, 11)),
      "full duplex",
    );
    serials = [];
    changed();
    assertEquals(await readAdbFrame(track), "");
    assertEquals(await pipe.read(new Uint8Array(1)), null);
    assertEquals((await request(path, "host:transport-any")).status, "FAIL");
    assertEquals((await request(path, "host:devices")).payload, "");
    serials = ["B"];
    changed();
    let next = await readAdbFrame(track);
    if (!next) next = await readAdbFrame(track);
    assertEquals(next, "B\tdevice model:Secret\n");
    await server.update("A\tdevice\nB\toffline\n");
    assertEquals(await readAdbFrame(track), "B\toffline\n");
    const bypass = await Deno.connect({ transport: "unix", path });
    clients.push(bypass);
    await writeAdbBytes(bypass, encodeAdbFrame("host:transport:B"));
    await readAdbBytes(bypass, 4);
    await writeAdbBytes(bypass, encodeAdbFrame("host:kill"));
    assertEquals(
      new TextDecoder().decode(await readAdbBytes(bypass, 4)),
      "FAIL",
    );
    assert(!server.requests.includes("host:kill"));
    await proxy.close();
    await assertRejects(() => Deno.lstat(path), Deno.errors.NotFound);
    await proxy.close();
  } finally {
    clients.forEach(closeFake);
    await proxy.close();
    await server.close();
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("ADB proxy fails closed for conflicting serial endpoints and preserves non-socket conflicts", async () => {
  const root = await Deno.makeTempDir({ prefix: "adb-" });
  try {
    const path = root + "/a";
    await Deno.writeTextFile(path, "user file");
    await assertRejects(
      () =>
        createAdbBrokerProxy({
          socketPath: path,
          resolveAllowedDevices: () => [],
        }),
      Error,
      "conflict",
    );
    await Deno.remove(path);
    const proxy = await createAdbBrokerProxy({
      socketPath: path,
      resolveAllowedDevices:
        () => [{ serial: "A", adbPort: 1 }, { serial: "A", adbPort: 2 }],
    });
    try {
      assertEquals((await request(path, "host:transport:A")).status, "FAIL");
    } finally {
      await proxy.close();
    }
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("modern tport relays exactly eight raw transport ID bytes, gates services and revokes live streams", async () => {
  const root = await Deno.makeTempDir({ prefix: "adb-" });
  const server = new FakeAdbServer();
  let serials = ["A"];
  let changed = () => {};
  const path = root + "/a";
  const proxy = await createAdbBrokerProxy({
    socketPath: path,
    resolveAllowedDevices: () =>
      serials.map((serial) => ({ serial, adbPort: server.port })),
    subscribeGrants(listener) {
      changed = listener;
      return () => {};
    },
  });
  const clients: Deno.Conn[] = [];
  try {
    for (
      const selection of [
        "host:tport:serial:A",
        "host:tport:any",
        "host:tport:usb",
      ]
    ) {
      const conn = await Deno.connect({ transport: "unix", path });
      clients.push(conn);
      await writeAdbBytes(conn, encodeAdbFrame(selection));
      assertEquals(
        new TextDecoder().decode(await readAdbBytes(conn, 4)),
        "OKAY",
      );
      assertEquals(await readAdbBytes(conn, 8), fakeAdbTransportId);
      assertEquals(server.requests.at(-1), "host:tport:serial:A");
      await writeAdbBytes(conn, encodeAdbFrame("shell:echo"));
      assertEquals(
        new TextDecoder().decode(await readAdbBytes(conn, 4)),
        "OKAY",
      );
      await writeAdbBytes(conn, new Uint8Array([0, 255, 128, 1]));
      assertEquals(
        await readAdbBytes(conn, 4),
        new Uint8Array([0, 255, 128, 1]),
      );
    }
    for (
      const command of [
        "host:tport:serial:B",
        "host:tport:local",
        "host:transport-id:1",
        "host:kill",
      ]
    ) {
      assertEquals((await request(path, command)).status, "FAIL");
      assert(!server.requests.includes(command));
    }
    serials = ["A", "B"];
    changed();
    assertEquals((await request(path, "host:tport:any")).status, "FAIL");
    assertEquals((await request(path, "host:tport:usb")).status, "FAIL");
    serials = [];
    changed();
    for (const client of clients) {
      assertEquals(await client.read(new Uint8Array(1)), null);
    }
    assertEquals((await request(path, "host:tport:serial:A")).status, "FAIL");
    assertEquals((await request(path, "host:tport:any")).status, "FAIL");
  } finally {
    clients.forEach(closeFake);
    await proxy.close();
    await server.close();
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("real native adb uses the scoped tport handshake when installed", async (t) => {
  let binary: string | undefined;
  for (const path of ["/usr/bin/adb", "/usr/local/bin/adb"]) {
    try {
      if ((await Deno.stat(path)).isFile) {
        binary = path;
        break;
      }
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
    }
  }
  if (!binary) {
    console.info(
      "Native adb not installed; exact tport + eight-byte framing is covered by loopback protocol test",
    );
    return;
  }
  const root = await Deno.makeTempDir({ prefix: "adb-" });
  const server = new FakeAdbServer();
  const path = root + "/a";
  const proxy = await createAdbBrokerProxy({
    socketPath: path,
    resolveAllowedDevices: () => [{ serial: "A", adbPort: server.port }],
    connectUpstream: () =>
      Deno.connect({ hostname: "127.0.0.1", port: server.port }),
  });
  try {
    await t.step(
      "native exec-out selects only granted serial through modern transport",
      async () => {
        const result = await new Deno.Command(binary!, {
          args: [
            "-L",
            `localfilesystem:${path}`,
            "-s",
            "A",
            "exec-out",
            "echo",
            "hello",
          ],
          clearEnv: true,
          env: { HOME: root, PATH: "/usr/bin:/bin", TMPDIR: root },
          stdin: "null",
        }).output();
        assertEquals(result.code, 0, new TextDecoder().decode(result.stderr));
        assertEquals(new TextDecoder().decode(result.stdout), "raw output\n");
        assert(server.requests.includes("host:tport:serial:A"));
        const denied = await new Deno.Command(binary!, {
          args: ["-L", `localfilesystem:${path}`, "-s", "B", "exec-out", "id"],
          clearEnv: true,
          env: { HOME: root, PATH: "/usr/bin:/bin", TMPDIR: root },
          stdin: "null",
        }).output();
        assert(denied.code !== 0);
        assert(!server.requests.includes("host:tport:serial:B"));
      },
    );
  } finally {
    await proxy.close();
    await server.close();
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("client stdin EOF half-closes upstream but drains delayed device output completely", async () => {
  const root = await Deno.makeTempDir({ prefix: "adb-" });
  const server = new FakeAdbServer();
  const path = root + "/a";
  const proxy = await createAdbBrokerProxy({
    socketPath: path,
    resolveAllowedDevices: () => [{ serial: "A", adbPort: server.port }],
  });
  try {
    for (const selection of ["host:transport:A", "host:tport:serial:A"]) {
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
        await writeAdbBytes(client, encodeAdbFrame("exec:echo-delayed"));
        assertEquals(
          new TextDecoder().decode(await readAdbBytes(client, 4)),
          "OKAY",
        );
        await client.closeWrite();
        let output = "";
        const decoder = new TextDecoder();
        const buffer = new Uint8Array(4);
        while (true) {
          const count = await client.read(buffer);
          if (count === null) break;
          output += decoder.decode(buffer.subarray(0, count), { stream: true });
        }
        output += decoder.decode();
        assertEquals(output, "after-stdin-eof", selection);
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
