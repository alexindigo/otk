// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import type {
  ModelCatalog,
  ProviderIntegration,
  ProviderMethod,
} from "@otk/protocol";
import type { HarnessSink } from "@otk/harness";
import {
  OtkDb,
  ProviderSignIns,
  providerSignInsMigrations,
  SessionOwners,
  sessionOwnersMigrations,
} from "@otk/store";
import { registerProviders } from "../../../core/features/providers.ts";
import { OwnershipMap } from "../../../core/index/ownership.ts";
import { InstanceRegistry } from "../../../core/instances.ts";
import { RpcRegistry } from "../../../core/ws/registry.ts";
import { test } from "../../support/resources.ts";
import { stub } from "./rpc_test.ts";
import { fixture } from "./support.ts";
import {
  agentModelMismatches,
  chooseSignInMethod,
  otherSignInMethod,
} from "../../../core/features/provider-signin-method.ts";

const key = { kind: "key", label: "API key" } as const;
const browser = { kind: "oauth", id: "browser", label: "Browser" } as const;
const device = { kind: "oauth", id: "device", label: "Device code" } as const;
const methods: ProviderMethod[] = [key, browser, device];

Deno.test("provider sign-in prefers recorded host method, then first OAuth", () => {
  assertEquals(chooseSignInMethod("device", methods), device);
  assertEquals(chooseSignInMethod("unlisted", methods), browser);
  assertEquals(chooseSignInMethod(undefined, methods), browser);
  assertEquals(chooseSignInMethod(undefined, [key]), key);
  assertEquals(chooseSignInMethod(undefined, []), undefined);
});

Deno.test("provider sign-in recovery offers only an untried OAuth method", () => {
  assertEquals(otherSignInMethod(methods, new Set(["browser"])), device);
  assertEquals(
    otherSignInMethod(methods, new Set(["browser", "device"])),
    undefined,
  );
});

Deno.test("agent model compatibility joins the exact provider, model and variant", () => {
  const catalog: ModelCatalog = {
    defaultState: "applied",
    default: { provider: "fake", model: "sol" },
    providers: [{
      id: "fake",
      name: "Fixture Cloud",
      models: [{
        id: "sol",
        name: "Fixture Sol",
        variants: ["high"],
        status: "active",
        free: true,
      }],
    }],
  };
  assertEquals(
    agentModelMismatches([
      { name: "Build" },
      {
        name: "Review",
        model: { provider: "fake", model: "sol" },
        variant: "high",
      },
      {
        name: "Junior",
        model: { provider: "fake", model: "sol" },
        variant: "max",
      },
      { name: "Writer", model: { provider: "other", model: "sol" } },
    ], catalog),
    [
      {
        agent: "Junior",
        provider: "fake",
        model: "Fixture Sol",
        variant: "max",
      },
      { agent: "Writer", provider: "other", model: "sol" },
    ],
  );
});

test("provider settings use confirmed methods and the actual instance catalog", async () => {
  const db = new OtkDb(await fixture(), [
    sessionOwnersMigrations,
    providerSignInsMigrations,
  ], { busyms: 0 });
  const history = new ProviderSignIns(db);
  const active = new Map<string, string>();
  const fake = (id: string) =>
    stub({
      providers: {
        list: () =>
          Promise.resolve([{
            id: "fake",
            name: "Fixture Cloud",
            methods,
            connections: active.has(id)
              ? [{
                kind: "credential",
                id: "fixture-account",
                label: "Fixture account",
                method: "oauth",
                recordedMethod: active.get(id),
                needsAuth: false,
              }]
              : [],
          }]),
        observe: () => () => {},
        account: () => Promise.resolve(),
        start: (input) => {
          if (input.kind !== "oauth") throw new Error("Unexpected method");
          const control = new AbortController();
          return Promise.resolve({
            signal: control.signal,
            info: {
              kind: "oauth",
              mode: "auto",
              url: "https://fixture.invalid/",
              instructions: "",
              expires: Date.now() + 10_000,
            },
            status: () => {
              active.set(id, input.methodID);
              return Promise.resolve("complete");
            },
            complete: () => Promise.resolve(),
            cancel: () => Promise.resolve(),
          });
        },
        readAgentModels: ({ directory }) => {
          assertEquals(directory, "/same-path");
          return Promise.resolve({
            agents: [{
              name: "Junior",
              model: { provider: "fake", model: "sol" },
            }],
            catalog: {
              defaultState: "unknown",
              providers: [{
                id: "fake",
                name: "Fixture Cloud",
                models: active.get(id) === "device"
                  ? [{
                    id: "sol",
                    name: "Fixture Sol",
                    status: "active",
                    variants: [],
                    free: true,
                  }]
                  : [],
              }],
            },
          });
        },
      },
    });
  const host = fake("host");
  const instances = new InstanceRegistry({ id: "host", kind: "stub" }, host);
  const dev = instances.add({ id: "dev", kind: "stub" }, fake("dev"));
  const rpc = new RpcRegistry(host, db);
  rpc.bindSessions(
    instances,
    new OwnershipMap(new SessionOwners(db), () => {}),
  );
  registerProviders(rpc, host, undefined, history);
  const request = {
    id: "fixture",
    signal: new AbortController().signal,
    defer() {},
  };
  const directory = "/same-path";
  const list = async (instance: string) =>
    (await rpc.dispatch("providers.list", {
      instance,
      directory,
    }) as ProviderIntegration[])[0];
  const connect = async (instance: string, methodID: string) => {
    const attempt = await rpc.dispatch("providers.start", {
      instance,
      directory,
      integrationID: "fake",
      kind: "oauth",
      methodID,
    }, request) as { id: string };
    assertEquals(
      await rpc.dispatch("providers.status", { id: attempt.id }),
      "complete",
    );
  };
  try {
    for (const owner of [instances.default, dev]) {
      await owner.start({} as HarnessSink);
      owner.connectionState = "connected";
    }
    assertEquals((await list("dev")).methods, [browser]);
    await connect("dev", "browser");
    assertEquals((await list("dev")).mismatch, {
      agent: "Junior",
      model: "sol",
      method: device,
    });
    await connect("dev", "device");
    assertEquals((await list("dev")).mismatch, undefined);
    assertEquals(history.methods("dev", "fake"), ["device", "browser"]);
    assertEquals(history.methods("host", "fake"), []);
    await connect("host", "device");
    assertEquals((await list("dev")).methods, [device]);
  } finally {
    await dev.stop();
    await instances.default.stop();
    db.close();
  }
});
