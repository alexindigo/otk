// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import {
  resolveDockerConfig,
  SHIPPED_TEMPLATE,
} from "@otk/harness-opencode-docker";
import { describeInstance } from "../../harness-selection.ts";
import { cfg } from "../support/config.ts";
import composition from "../fixtures/adapter-composition.json" with {
  type: "json",
};

const env = { HOME: "/operator", XDG_DATA_HOME: "/operator/data" };
const state = { path: "/sidecar/state" };

Deno.test("stock V1 instance descriptor snapshot", () => {
  const config = cfg();
  const harness = {
    ...config.harness,
    url: "http://127.0.0.1:4097",
    modelcatalogurl: "http://127.0.0.1:4098",
    username: "v1-user",
    password: "v1-fixture",
    db: "",
    heartbeattimeout: 12,
    reconnectmax: 30,
    requestms: 10_000,
  };
  assertEquals(
    describeInstance({ ...config, state, harness }, {
      kind: "opencode-v1",
      version: "1.19.3",
    }, env),
    {
      id: "host",
      kind: "opencode-v1",
      native: {
        url: "http://127.0.0.1:4097",
        modelcatalogurl: "http://127.0.0.1:4098",
        username: "v1-user",
        password: "v1-fixture",
        db: "/operator/data/opencode/opencode.db",
        heartbeattimeout: 12,
        reconnectmax: 30,
        requestms: 10_000,
      },
      digestStatePath: "/sidecar/state",
      pluginNamespace: "opencode-v1",
      upgradeOwner: "host",
      placementRole: "default",
      protectedLocalPaths: ["/operator/.local/state/opencode/service.json"],
    },
  );
});

Deno.test("stock V2 instance descriptor snapshot", () => {
  const config = cfg();
  const service = {
    endpoint: { url: "http://localhost:4098" },
    version: "2.2.6",
    pid: 42,
  };
  assertEquals(
    describeInstance({
      ...config,
      state,
      harness: { ...config.harness, db: "/operator/native.db" },
    }, {
      kind: "opencode-v2-server",
      service,
      file: "/operator/state/opencode/service.json",
    }, env),
    {
      id: "host",
      kind: "opencode-v2-server",
      native: {
        serviceFile: "/operator/state/opencode/service.json",
        db: "/operator/native.db",
        initialService: {
          endpoint: { url: "http://localhost:4098" },
          version: "2.2.6",
          pid: 42,
        },
      },
      digestStatePath: "/sidecar/state",
      pluginNamespace: "opencode-v2-server",
      upgradeOwner: "host",
      placementRole: "default",
      protectedLocalPaths: ["/operator/state/opencode/service.json"],
    },
  );
});

Deno.test("Docker Other instance descriptor snapshot", () => {
  const config = cfg();
  const docker = {
    ...SHIPPED_TEMPLATE,
    instance: "other",
    home: "/operator",
    data: "/operator/data/otk/instances/other",
    releases: "/operator/data/otk/releases",
    gitConfig: resolveDockerConfig(SHIPPED_TEMPLATE, "other", env).gitConfig,
  };
  assertEquals(
    describeInstance(
      {
        ...config,
        state,
        harness: { ...config.harness, db: "/operator/native.db" },
      },
      { kind: "opencode-in-docker", config: docker },
      env,
    ),
    {
      id: "other",
      kind: "opencode-in-docker",
      displayName: composition.primary.displayName,
      docker,
      profile: {
        key: "other",
        owner: { kind: "other" },
        templateSnapshot: SHIPPED_TEMPLATE,
        dataDir: "/operator/data/otk/instances/other",
        generation: 1,
      },
      native: {
        serviceFile:
          "/operator/data/otk/instances/other/otk/active-service.json",
        db:
          "/operator/data/otk/instances/other/home/.local/share/opencode/opencode.db",
      },
      digestStatePath: "/sidecar/state/container-digests/other",
      pluginNamespace: "opencode-in-docker",
      upgradeOwner: null,
      placementRole: "other",
      protectedLocalPaths: [
        "/operator/data/otk/instances/other/otk/active-service.json",
        "/operator/data/otk/instances/other/otk/service.json",
      ],
    },
  );
});
