// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertRejects } from "@std/assert";
import { NativeOperationFailure as OperationFailure } from "../native-failures.ts";
import { Client } from "../client.ts";
import { sessionDirectory } from "../directory.ts";
import { models } from "../models.ts";
import { cfg } from "../../../tests/support/config.ts";

Deno.test("model discovery never falls back to the serving origin", async () => {
  const settings = cfg().harness;
  const directory = sessionDirectory(() => "/project", () => {
    throw new Error("Expected cached directory");
  });
  for (const modelcatalogurl of ["", settings.url, "https://native.invalid"]) {
    let calls = 0;
    const client = new Client({ ...settings, modelcatalogurl }, () => {
      calls++;
      return Promise.resolve(Response.json({ providers: [] }));
    });
    const error = await assertRejects(
      () => models(client, directory).listModels("opcv1-session"),
      OperationFailure,
    );
    assertEquals(error.code, "native.unavailable");
    assertEquals(calls, 0);
  }
});

Deno.test("model catalog acquires connected providers only and keeps the explicit configured default", async () => {
  const calls: string[] = [];
  const client = new Client({
    url: "http://native.invalid",
    modelcatalogurl: "http://127.0.0.1:4097",
    username: "opencode",
    password: "",
    db: "",
    heartbeattimeout: 25,
    reconnectmax: 30,
    requestms: 60000,
  }, (input) => {
    const url = new URL(String(input));
    assertEquals(url.origin, "http://127.0.0.1:4097");
    assertEquals(url.searchParams.get("directory"), "/project");
    calls.push(url.pathname);
    if (url.pathname === "/config/providers") {
      return Promise.resolve(Response.json({
        providers: [{
          id: "fake",
          name: "Connected",
          models: {
            "family/model": {
              id: "family/model",
              name: "Chosen model",
              status: "active",
              variants: { high: {} },
            },
            other: {
              id: "other",
              name: "Native provider default",
              status: "active",
            },
          },
        }],
        default: { fake: "other" },
      }));
    }
    if (url.pathname === "/config") {
      return Promise.resolve(Response.json({ model: "fake/family/model" }));
    }
    throw new Error(
      `Catalog must not acquire unrelated native inventory: ${url.pathname}`,
    );
  });
  const directory = sessionDirectory(() => "/project", () => {
    throw new Error("Directory already known");
  });
  const value = await models(client, directory).listModels("opcv1-session");
  assertEquals(calls.sort(), ["/config", "/config/providers"]);
  assertEquals(value, {
    defaultState: "configured",
    providers: [{
      id: "fake",
      name: "Connected",
      models: [
        {
          id: "family/model",
          name: "Chosen model",
          status: "active",
          variants: ["high"],
          free: null,
        },
        {
          id: "other",
          name: "Native provider default",
          status: "active",
          variants: [],
          free: null,
        },
      ],
    }],
    default: { provider: "fake", model: "family/model" },
  });
});
