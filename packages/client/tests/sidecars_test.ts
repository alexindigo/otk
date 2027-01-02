// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { PROTOCOL_VERSION } from "@otk/protocol";
import {
  connectionGeneration,
  createSidecars,
  DEFAULT_LOCAL_SIDECAR_LABEL,
  isNamedHostname,
  onBrowserStorageUnavailable,
  readCachedLocalLabel,
  readSidecars,
  resolveSidecarLabel,
} from "@otk/client";
import { fixtureMessagePolicy } from "../../../tests/support/message-pages.ts";
import { manualEnvironment } from "../../../tests/support/manual-environment.ts";
import {
  bootstrapFetch,
  fixtureRequests,
} from "../../../tests/support/request-wire.ts";

Deno.test("sidecars retain the local server when browser storage's property getter throws", () => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    get() {
      throw new DOMException("Blocked", "SecurityError");
    },
  });
  try {
    const sidecars = createSidecars(() => {}, {
      connection: { api: new URL("http://127.0.0.1:1502/api") },
    });
    try {
      assertEquals(sidecars.state.list.map((s) => s.id), ["local"]);
    } finally {
      sidecars.stop();
    }
  } finally {
    if (previous) Object.defineProperty(globalThis, "localStorage", previous);
    else Reflect.deleteProperty(globalThis, "localStorage");
  }
});

Deno.test("a failed save of the server list is reported to the servers' environment", async () => {
  const environment = manualEnvironment();
  environment.areas.localStorage.setItem(
    "otk.sidecars",
    JSON.stringify([
      { id: "remote", label: "Remote", baseUrl: "http://remote.test" },
    ]),
  );
  environment.areas.localStorage.setItem = () => {
    throw new DOMException("full", "QuotaExceededError");
  };
  const lost: string[] = [];
  onBrowserStorageUnavailable((area) => lost.push(area), environment);
  // No storage given: the servers use their environment's own area.
  const sidecars = createSidecars(() => {}, {
    connection: { api: new URL("http://127.0.0.1:1502/api"), environment },
  });
  try {
    assertEquals(sidecars.state.list.map((s) => s.id), ["local", "remote"]);
    assertEquals(lost, []);
    sidecars.remove("remote");
    await Promise.resolve(); // the save follows the removal
    assertEquals(sidecars.state.list.map((s) => s.id), ["local"]);
    assertEquals(lost, ["localStorage"]);
  } finally {
    sidecars.stop();
  }
});

Deno.test("a connection keeps one generation from its welcome until it is settled", () => {
  const before = { status: "connecting" as const, connectionVersion: 1 };
  assertEquals(connectionGeneration({ status: "connecting" }), 0);
  assertEquals(connectionGeneration(before), 1);
  assertEquals(connectionGeneration({ ...before, attaching: true }), 2);
  assertEquals(
    connectionGeneration({ status: "connected", connectionVersion: 2 }),
    2,
  );
});

Deno.test("isNamedHostname accepts machine and domain names and rejects loopback and raw IPs", () => {
  for (
    const named of [
      "ark.home",
      "ark.home.",
      "architect.home",
      "otk.example.com",
      "ark",
    ]
  ) {
    assertEquals(isNamedHostname(named), true, named);
  }
  for (
    const unnamed of [
      "",
      "   ",
      "localhost",
      "LOCALHOST",
      "localhost.",
      "app.localhost",
      "127.0.0.1",
      "192.168.1.50",
      "2130706433",
      "::1",
      "[::1]",
      "[2001:db8::1]",
    ]
  ) {
    assertEquals(isNamedHostname(unnamed), false, unnamed);
  }
});

Deno.test("resolveSidecarLabel enforces deterministic five-tier display-name precedence", () => {
  // 1. Explicit configured server name wins over named URL hostname and cache.
  assertEquals(
    resolveSidecarLabel({
      serverName: "Ark Lab",
      nameConfigured: true,
      urlHostname: "ark.home",
      cached: { label: "Old Cache", configured: true },
    }),
    "Ark Lab",
  );
  // 2. Cached configured name wins pre-welcome over named URL hostname.
  assertEquals(
    resolveSidecarLabel({
      urlHostname: "ark.home",
      cached: { label: "Ark Lab", configured: true },
    }),
    "Ark Lab",
  );
  // Once welcome arrives with unconfigured OS hostname, named URL hostname wins over stale configured cache.
  assertEquals(
    resolveSidecarLabel({
      serverName: "ark",
      nameConfigured: false,
      urlHostname: "ark.home",
      cached: { label: "Ark Lab", configured: true },
    }),
    "ark.home",
  );
  // 3. Meaningful named URL hostname wins over unconfigured OS hostname.
  assertEquals(
    resolveSidecarLabel({
      serverName: "ark",
      urlHostname: "ark.home.",
    }),
    "ark.home",
  );
  // 4. Server OS hostname fallback wins on loopback/IP URLs.
  assertEquals(
    resolveSidecarLabel({
      serverName: "ark",
      urlHostname: "127.0.0.1",
    }),
    "ark",
  );
  // 5. Cached unconfigured label avoids loopback flash before welcome arrives.
  assertEquals(
    resolveSidecarLabel({
      urlHostname: "127.0.0.1",
      cached: { label: "ark" },
    }),
    "ark",
  );
  // 6. Final fallback: "This server" by default, or caller-provided fallback.
  assertEquals(
    resolveSidecarLabel({ urlHostname: "127.0.0.1" }),
    DEFAULT_LOCAL_SIDECAR_LABEL,
  );
  assertEquals(
    resolveSidecarLabel({
      urlHostname: "192.168.1.20",
      fallback: "192.168.1.20:1502",
    }),
    "192.168.1.20:1502",
  );
});

Deno.test("readCachedLocalLabel validates persisted entries and tolerates corruption or storage errors", () => {
  const apiHref = "http://127.0.0.1:1502/api/";
  const key = `otk.local-sidecar.v1:${apiHref}`;
  const withRaw = (raw: string | null) => ({
    getItem: (requested: string) => (requested === key ? raw : null),
  });
  assertEquals(readCachedLocalLabel(null, apiHref), undefined);
  assertEquals(
    readCachedLocalLabel(withRaw('{"label":"ark"}'), undefined),
    undefined,
  );
  assertEquals(readCachedLocalLabel(withRaw(null), apiHref), undefined);
  assertEquals(readCachedLocalLabel(withRaw('{"label":"  ark  "}'), apiHref), {
    label: "ark",
  });
  assertEquals(
    readCachedLocalLabel(
      withRaw('{"label":"Ark Lab","configured":true}'),
      apiHref,
    ),
    { label: "Ark Lab", configured: true },
  );
  assertEquals(
    readCachedLocalLabel(
      withRaw('{"label":"ark","configured":"yes"}'),
      apiHref,
    ),
    { label: "ark" },
  );
  assertEquals(readCachedLocalLabel(withRaw("not-json"), apiHref), undefined);
  assertEquals(readCachedLocalLabel(withRaw("[]"), apiHref), undefined);
  assertEquals(
    readCachedLocalLabel(withRaw('{"label":"   "}'), apiHref),
    undefined,
  );
  assertEquals(
    readCachedLocalLabel(
      {
        getItem() {
          throw new DOMException("Blocked", "SecurityError");
        },
      },
      apiHref,
    ),
    undefined,
  );
});

interface FakeSocket {
  url: URL;
  readyState: number;
  onopen?: () => void;
  onclose?: () => void;
  onmessage?: (event: { data: string }) => void;
  send(value: string): void;
  close(): void;
  welcome(sidecar?: { name?: string; nameConfigured?: true }): void;
}

function createFakeSockets() {
  const sockets: FakeSocket[] = [];
  const factory = (url: URL): WebSocket => {
    const socket: FakeSocket = {
      url,
      readyState: 1,
      send() {},
      close() {
        this.readyState = 3;
        this.onclose?.();
      },
      welcome(sidecar) {
        this.onopen?.();
        this.onmessage?.({
          data: JSON.stringify({
            t: "welcome",
            protocol: PROTOCOL_VERSION,
            messages: fixtureMessagePolicy,
            requests: fixtureRequests(),
            sidecar: {
              version: "test",
              build: "test",
              instance: "test",
              ...sidecar,
              harness: {
                kind: "test",
                version: "1",
                url: "http://backend.test",
                capabilities: [],
              },
            },
          }),
        });
      },
    };
    sockets.push(socket);
    return socket as unknown as WebSocket;
  };
  return { sockets, factory };
}

Deno.test("local named host resolves immediately, honours configured welcome, caches across reload, and reverts when cleared", async () => {
  const environment = manualEnvironment();
  const api = new URL("http://ark.home:1502/api/");
  const sockets = createFakeSockets();
  let setCalls = 0;
  const rawSetItem = environment.areas.localStorage.setItem.bind(
    environment.areas.localStorage,
  );
  environment.areas.localStorage.setItem = (key, value) => {
    setCalls++;
    rawSetItem(key, value);
  };

  const first = createSidecars(() => {}, {
    connection: {
      api,
      environment,
      fetcher: bootstrapFetch(),
      socket: sockets.factory,
    },
  });
  try {
    assertEquals(first.state.list[0].label, "ark.home");
    assertEquals(setCalls, 0);

    await first.connection("local").connect();
    sockets.sockets.at(-1)!.welcome({ name: "ark" });
    assertEquals(first.state.list[0].label, "ark.home");

    // Reconnect after server config changes to an explicit display name.
    sockets.sockets.at(-1)!.close();
    await first.connection("local").connect();
    sockets.sockets.at(-1)!.welcome({ name: "Ark Lab", nameConfigured: true });
    assertEquals(first.state.list[0].label, "Ark Lab");
  } finally {
    first.stop();
  }

  // Reload starts immediately with the cached configured display name without flashing "This server".
  const second = createSidecars(() => {}, {
    connection: {
      api,
      environment,
      fetcher: bootstrapFetch(),
      socket: sockets.factory,
    },
  });
  try {
    assertEquals(second.state.list[0].label, "Ark Lab");
    await second.connection("local").connect();
    sockets.sockets.at(-1)!.welcome({ name: "ark" });
    assertEquals(second.state.list[0].label, "ark.home");
  } finally {
    second.stop();
  }

  // Subsequent reload sees the cleared configured state and starts as "ark.home".
  const third = createSidecars(() => {}, {
    connection: {
      api,
      environment,
      fetcher: bootstrapFetch(),
      socket: sockets.factory,
    },
  });
  try {
    assertEquals(third.state.list[0].label, "ark.home");
  } finally {
    third.stop();
  }
});

Deno.test("local loopback updates label and dynamic failure target on welcome and restores from cache on reload", async () => {
  const environment = manualEnvironment();
  const api = new URL("http://127.0.0.1:1502/api/");
  const sockets = createFakeSockets();

  const first = createSidecars(() => {}, {
    connection: {
      api,
      environment,
      fetcher: bootstrapFetch(),
      socket: sockets.factory,
    },
  });
  try {
    assertEquals(first.state.list[0].label, DEFAULT_LOCAL_SIDECAR_LABEL);
    assertEquals(
      first.connection("local").requests.failureFacts("bootstrap.login", {})
        .target?.label,
      DEFAULT_LOCAL_SIDECAR_LABEL,
    );
    await first.connection("local").connect();
    sockets.sockets.at(-1)!.welcome({ name: "ark" });
    assertEquals(first.state.list[0].label, "ark");
    assertEquals(
      first.connection("local").requests.failureFacts("bootstrap.login", {})
        .target?.label,
      "ark",
    );
  } finally {
    first.stop();
  }

  const reloaded = createSidecars(() => {}, {
    connection: {
      api,
      environment,
      fetcher: bootstrapFetch(),
      socket: sockets.factory,
    },
  });
  try {
    assertEquals(reloaded.state.list[0].label, "ark");
  } finally {
    reloaded.stop();
  }
});

Deno.test("remote sidecars resolve auto-labels on add and welcome without overwriting explicit user names", async () => {
  const environment = manualEnvironment();
  const sockets = createFakeSockets();
  const discoveryIdentity = {
    product: "otk",
    protocol: PROTOCOL_VERSION,
    version: "test",
    originAllowed: true,
    signIn: "none",
  };
  const bootstrap = bootstrapFetch();
  const discoveryFetch: typeof fetch = (input, init) => {
    if (String(input).endsWith("discovery")) {
      return Promise.resolve(Response.json(discoveryIdentity));
    }
    return bootstrap(input, init);
  };

  const sidecars = createSidecars(() => {}, {
    discoveryFetch,
    connection: {
      api: new URL("http://ark.home:1502/api/"),
      environment,
      fetcher: bootstrap,
      socket: sockets.factory,
    },
  });
  try {
    // 1. Named remote host with blank label -> starts as "architect.home", upgrades on configured welcome.
    const namedId = await sidecars.add("http://architect.home:1502", "");
    assertEquals(
      sidecars.state.list.find((item) => item.id === namedId)?.label,
      "architect.home",
    );
    const namedSocket = sockets.sockets.find((s) =>
      s.url.hostname === "architect.home"
    )!;
    namedSocket.welcome({ name: "architect" });
    assertEquals(
      sidecars.state.list.find((item) => item.id === namedId)?.label,
      "architect.home",
    );
    namedSocket.close();
    await sidecars.connection(namedId).connect();
    sockets.sockets.findLast((s) => s.url.hostname === "architect.home")!
      .welcome({ name: "Architect Lab", nameConfigured: true });
    assertEquals(
      sidecars.state.list.find((item) => item.id === namedId)?.label,
      "Architect Lab",
    );

    // 2. IP remote host with blank label -> starts as host:port, upgrades to OS hostname on welcome.
    const ipId = await sidecars.add("http://192.168.1.20:1502", "");
    assertEquals(
      sidecars.state.list.find((item) => item.id === ipId)?.label,
      "192.168.1.20:1502",
    );
    const ipSocket = sockets.sockets.find((s) =>
      s.url.hostname === "192.168.1.20"
    )!;
    ipSocket.welcome({ name: "architect" });
    assertEquals(
      sidecars.state.list.find((item) => item.id === ipId)?.label,
      "architect",
    );

    // 3. Explicit user label -> never overwritten even by a configured welcome.
    const explicitId = await sidecars.add(
      "http://build.home:1502",
      "Build machine",
    );
    assertEquals(
      sidecars.state.list.find((item) => item.id === explicitId)?.label,
      "Build machine",
    );
    const explicitSocket = sockets.sockets.find((s) =>
      s.url.hostname === "build.home"
    )!;
    explicitSocket.welcome({ name: "Build Lab", nameConfigured: true });
    assertEquals(
      sidecars.state.list.find((item) => item.id === explicitId)?.label,
      "Build machine",
    );

    // Flush queued microtask persistence and verify readSidecars() preserves exact shapes.
    await Promise.resolve();
    const persisted = readSidecars(environment.areas.localStorage);
    assertEquals(persisted.find((item) => item.id === namedId), {
      id: namedId,
      baseUrl: "http://architect.home:1502",
      label: "Architect Lab",
      autoLabel: true,
    });
    assertEquals(persisted.find((item) => item.id === ipId), {
      id: ipId,
      baseUrl: "http://192.168.1.20:1502",
      label: "architect",
      autoLabel: true,
    });
    assertEquals(persisted.find((item) => item.id === explicitId), {
      id: explicitId,
      baseUrl: "http://build.home:1502",
      label: "Build machine",
    });
    assertEquals(
      "autoLabel" in persisted.find((item) => item.id === explicitId)!,
      false,
    );
  } finally {
    sidecars.stop();
  }
});
