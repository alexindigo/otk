// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertRejects } from "@std/assert";
import { OperationFailure, requestFingerprint } from "@otk/protocol";
import type {
  ExternalToolsCapability,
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
import type { RequestExecution } from "../../../core/requests/types.ts";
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

test("tool sign-out is fenced to the selected provider dialog and keeps command errors private", async () => {
  const db = new OtkDb(await fixture(), [sessionOwnersMigrations], {
    busyms: 0,
  });
  const basic = { list: () => [], refresh() {}, launch: () => undefined };
  const host = stub({ externalTools: basic });
  const instances = new InstanceRegistry({ id: "host", kind: "stub" }, host);
  const effects: string[] = [];
  const pinned: string[] = [];
  const signal = new AbortController().signal;
  let failure: Error | undefined;
  const tools: ExternalToolsCapability = {
    ...basic,
    signOut(id, active) {
      assertEquals(active, signal);
      effects.push(id);
      return failure ? Promise.reject(failure) : Promise.resolve();
    },
  };
  const dev = instances.add(
    { id: "dev", kind: "stub" },
    stub({ externalTools: tools }),
  );
  const rpc = new RpcRegistry(host, db);
  rpc.bindSessions(
    instances,
    new OwnershipMap(new SessionOwners(db), () => {}),
  );
  registerProviders(rpc);
  const execution: RequestExecution = {
    signal,
    key: { clientID: "test", key: "test", window: "test" },
    principal: "owner",
    pinInstance: (id) => {
      pinned.push(id);
    },
    progress() {},
    checkpoint: () => Promise.resolve(),
    beforeEffect: () => {
      effects.push("fenced");
      return Promise.resolve();
    },
    local() {
      throw new Error("Expected a native effect");
    },
  };
  try {
    for (const owner of [instances.default, dev]) {
      await owner.start({} as HarnessSink);
      owner.connectionState = "connected";
    }
    const method = "providers.tool.signOut";
    const params = {
      instance: "dev",
      generation: dev.providerGeneration,
      principal: await requestFingerprint("principal:owner"),
      toolID: "fixture-tool",
    };
    for (const invalid of [{ generation: "old" }, { principal: "other" }]) {
      const rejected = await assertRejects(
        () => rpc.prepare(method, { ...params, ...invalid }).run(execution),
        OperationFailure,
      );
      assertEquals(rejected.code, "providers.dialog");
    }
    assertEquals(effects, []);
    const unsupported = await assertRejects(
      () =>
        rpc.prepare(method, {
          ...params,
          instance: "host",
          generation: instances.default.providerGeneration,
        }).run(execution),
      OperationFailure,
    );
    assertEquals(
      unsupported.facts?.reason,
      "This tool cannot sign out from Settings.",
    );
    assertEquals(effects, []);

    pinned.length = 0;
    assertEquals(await rpc.prepare(method, params).run(execution), null);
    assertEquals([...new Set(pinned)], ["dev"]);
    assertEquals(effects, ["fenced", "fixture-tool"]);

    failure = new Error("/private/path: private tool output");
    const rejected = await assertRejects(
      () => rpc.prepare(method, params).run(execution),
      OperationFailure,
    );
    assertEquals(rejected.code, method);
    assertEquals(
      rejected.facts?.reason,
      "Could not sign out of this tool. Check its status and try again.",
    );
    assertEquals(rejected.cause, undefined);

    await assertRejects(
      () =>
        rpc.prepare(method, params).run({
          ...execution,
          beforeEffect() {
            dev.connectionState = "reconnecting";
            return Promise.resolve();
          },
        }),
      OperationFailure,
    );
    assertEquals(effects, ["fenced", "fixture-tool", "fenced", "fixture-tool"]);
  } finally {
    await dev.stop();
    await instances.default.stop();
    await db.close();
  }
});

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
    await db.close();
  }
});
