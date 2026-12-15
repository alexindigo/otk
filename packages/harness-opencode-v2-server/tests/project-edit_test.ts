// SPDX-License-Identifier: LGPL-3.0-only
import { V2OperationFailure as OperationFailure } from "../native-failures.ts";
import { assertEquals, assertRejects } from "@std/assert";
import { projectEditor } from "../project-edit.ts";
import type { V2Client } from "../client.ts";
import type { Call } from "@otk/contract";

const readCall: Call = { signal: new AbortController().signal };

Deno.test("V2 verifies persisted PATCH fields and invalidates only confirmed effects", async () => {
  let project = {
    id: "repo",
    canonical: "/repo",
    name: "Before",
    icon: { override: "", color: "" },
    commands: { start: "" },
  };
  const calls: string[] = [];
  const api = {
    location: { get: () => Promise.resolve({ project: { id: "repo" } }) },
    project: {
      list: () => {
        calls.push("read");
        return Promise.resolve([project]);
      },
      update: (input: typeof project & { projectID: string }) => {
        calls.push(`write:${input.projectID}`);
        project = {
          ...project,
          ...input,
          icon: { ...project.icon, ...input.icon },
          commands: { ...project.commands, ...input.commands },
        };
        return Promise.resolve(project);
      },
    },
  };
  const client = {
    read: (read: (api: unknown) => Promise<unknown>) => read(api),
    effect: (effect: (api: unknown) => Promise<unknown>) => effect(api),
  } as unknown as V2Client;
  let invalidated = 0;
  const editor = projectEditor(() => client, () => invalidated++);
  const workspace = { kind: "directory", path: "/repo/sub" };
  const { settings: snapshot } = await editor.read({ workspace }, readCall);
  assertEquals(snapshot.project.id, "repo");
  for (
    const [field, value] of Object.entries({
      name: "After",
      icon: "data:image/png;base64,AA==",
      color: "blue",
      startScript: "echo start",
    })
  ) {
    calls.length = 0;
    const { settings: result } = await editor.edit({
      workspace,
      projectID: snapshot.project.id,
      patch: { [field]: value },
    }, readCall);
    assertEquals(result.values[field as keyof typeof result.values], value);
    assertEquals(calls, ["write:repo"]);
  }
  assertEquals(invalidated, 4);
  await assertRejects(() =>
    editor.edit(
      { workspace, projectID: "foreign", patch: { name: "No" } },
      readCall,
    )
  );
});

Deno.test("V2 mismatching persisted PATCH result stays uncertain and is not published as confirmed", async () => {
  let written = false, changes = 0;
  const api = {
    location: { get: () => Promise.resolve({ project: { id: "fixture" } }) },
    project: {
      update: () => {
        written = true;
        return Promise.resolve({ id: "fixture", name: "Before" });
      },
      list: () =>
        Promise.reject(
          new OperationFailure(
            "unavailable",
            "native.unavailable",
            new Error("read lost"),
          ),
        ),
    },
  };
  const client = {
    read: (read: (api: unknown) => Promise<unknown>) => read(api),
    effect: (effect: (api: unknown) => Promise<unknown>) => effect(api),
  } as unknown as V2Client;
  const error = await assertRejects(
    () =>
      projectEditor(() => client, () => changes++).edit({
        workspace: { kind: "directory", path: "/fixture" },
        projectID: "fixture",
        patch: { name: "After" },
      }, readCall),
    OperationFailure,
  );
  assertEquals(written, true);
  assertEquals(error.outcome, "unknown");
  assertEquals(changes, 0);
});

Deno.test("V2 contract project edit checks the expected value before crossing the effect fence", async function testContractProjectEdit() {
  let name = "Before";
  const effects: string[] = [];
  function project() {
    return { id: "repo", canonical: "/repo", name };
  }
  const api = {
    location: { get: () => Promise.resolve({ project: { id: "repo" } }) },
    project: {
      list: () => Promise.resolve([project()]),
      update(input: { name: string }) {
        effects.push("update");
        name = input.name;
        return Promise.resolve(project());
      },
    },
  };
  const client = {
    read: (read: (api: unknown) => Promise<unknown>) => read(api),
    async effect(
      run: (api: unknown) => Promise<unknown>,
      effect: ReturnType<typeof import("../client.ts").nativeEffect>,
    ) {
      await effect.beforeEffect();
      return await effect.wait!(run(api));
    },
  } as unknown as V2Client;
  const contract = projectEditor(() => client, function changed() {
    effects.push("confirmed");
  });
  const workspace = { kind: "directory", path: "/repo/sub" };
  const call: import("@otk/contract").Call = {
    signal: new AbortController().signal,
    operation: {
      intent: "edit",
      beforeEffect() {
        effects.push("fence");
        return Promise.resolve();
      },
      checkpoint: () => Promise.resolve(),
      progress() {},
      wait({ until }) {
        effects.push("wait");
        return until;
      },
    },
  };
  const { settings } = await contract.read({ workspace }, call);
  assertEquals(settings.project.id, "repo");
  assertEquals(settings.workspace, workspace);
  assertEquals(settings.values.name, "Before");
  const input = { workspace, projectID: "repo", patch: { name: "After" } };
  await assertRejects(function staleEdit() {
    return contract.edit({ ...input, expected: { name: "Stale" } }, call);
  });
  assertEquals(effects, []);
  const saved = await contract.edit({ ...input, expected: { name } }, call);
  assertEquals(saved.settings.values.name, "After");
  assertEquals(effects, ["fence", "update", "wait", "confirmed"]);
});
