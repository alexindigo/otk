// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertStrictEquals } from "@std/assert";
import type { HarnessInstance, ModelCatalog } from "@otk/protocol";
import {
  draftCapabilities,
  draftInstance,
  type DraftPlace,
  draftSlot,
  draftSlottedModels,
  nextDraftFrecencyTarget,
  resolveDraftPlaceInstances,
} from "../draft-place.ts";
import type { ServerResources } from "../server-resources.ts";

const project = { sidecarId: "local", directory: "/project" };

function instance(
  id: string,
  patch: Partial<HarnessInstance> = {},
): HarnessInstance {
  return {
    id,
    label: `${id} label`,
    kind: `${id}-kind`,
    adapterKind: `${id}-slot`,
    version: "1",
    status: "connected",
    capabilities: [],
    ...patch,
  };
}

function resolve(o: {
  roster?: HarnessInstance[];
  mode?: "host" | "container";
  profile?: { instance?: string; status: string };
  adapters?: { kind: string; label: string; applied: boolean }[];
}): DraftPlace {
  const resources = {
    server: () => o.roster && { roster: { instances: o.roster } },
    projectExecutionTarget: () =>
      o.mode && { desired: { mode: o.mode }, targetProfile: "work" },
    programs: () => ({
      profile: (id?: string) => id === "work" ? o.profile : undefined,
    }),
    adapterSettings: () => o.adapters,
  } as unknown as ServerResources;
  return resolveDraftPlaceInstances(resources, { target: project });
}

const ids = (place: DraftPlace) => place.connected.map(({ id }) => id);

Deno.test("a host draft is offered the connected host instances only", () => {
  const place = resolve({
    roster: [
      instance("a"),
      instance("off", { status: "unavailable" }),
      instance("boxed", { container: {} as HarnessInstance["container"] }),
      instance("profiled", { profileID: "work" }),
      instance("placed", { place: "work" }),
      instance("b"),
    ],
  });
  assertEquals(ids(place), ["a", "b"]);
  assertEquals(place.stoppedSlots, []);
});

Deno.test("a draft on an unknown server is offered nothing", () => {
  assertEquals(resolve({}), { connected: [], stoppedSlots: [] });
});

Deno.test("a running container offers its own connected instances", () => {
  const place = resolve({
    mode: "container",
    profile: { instance: "box", status: "running" },
    roster: [
      instance("host"),
      instance("box"),
      instance("extra", { profileID: "box" }),
      instance("off", { profileID: "box", status: "unavailable" }),
    ],
    adapters: [{ kind: "x", label: "X", applied: true }],
  });
  assertEquals(ids(place), ["box", "extra"]);
  assertEquals(place.stoppedSlots, []);
});

Deno.test("a stopped container offers the slots it had", () => {
  const place = resolve({
    mode: "container",
    profile: { instance: "box", status: "stopped" },
    roster: [
      instance("host"),
      instance("box", { status: "unavailable", displayName: "Box" }),
      instance("extra", {
        place: "box",
        status: "unavailable",
        adapterKind: undefined,
      }),
    ],
    adapters: [{ kind: "x", label: "X", applied: true }],
  });
  assertEquals(place, {
    connected: [],
    stoppedSlots: [
      { slot: "box-slot", label: "Box" },
      { slot: "extra-kind", label: "extra label" },
    ],
  });
});

Deno.test("a container never started offers the applied adapters", () => {
  const adapters = [
    { kind: "on", label: "On", applied: true },
    { kind: "off", label: "Off", applied: false },
  ];
  const offered = {
    connected: [],
    stoppedSlots: [{ slot: "on", label: "On" }],
  };
  const roster = [instance("host")];
  assertEquals(resolve({ mode: "container", roster, adapters }), offered);
  assertEquals(
    resolve({
      mode: "container",
      profile: { instance: "box", status: "stopped" },
      roster,
      adapters,
    }),
    offered,
  );
  assertEquals(resolve({ mode: "container", roster }).stoppedSlots, []);
});

const running: DraftPlace = {
  connected: [
    instance("a", { displayName: "A" }),
    instance("b", { adapterKind: undefined }),
  ],
  stoppedSlots: [],
};
const stopped: DraftPlace = {
  connected: [],
  stoppedSlots: [{ slot: "x", label: "X" }, { slot: "y", label: "Y" }],
};
const nowhere: DraftPlace = { connected: [], stoppedSlots: [] };

Deno.test("the chosen slot is used only while the place offers it", () => {
  assertEquals(draftSlot(running, "b-kind"), "b-kind");
  assertEquals(draftSlot(running, "gone"), "a-slot");
  assertEquals(draftSlot(running, undefined), "a-slot");
  assertEquals(draftSlot(stopped, "y"), "y");
  assertEquals(draftSlot(stopped, "gone"), "x");
  assertEquals(draftSlot(nowhere, "a-slot"), undefined);
});

Deno.test("only a running slot has an instance", () => {
  assertStrictEquals(draftInstance(running, "b-kind"), running.connected[1]);
  assertEquals(draftInstance(running, undefined), undefined);
  assertEquals(draftInstance(stopped, "x"), undefined);
  assertEquals(draftInstance(undefined, "x"), undefined);
});

Deno.test("capabilities follow the instance and are open without one", () => {
  const of = (...capabilities: HarnessInstance["capabilities"]) =>
    draftCapabilities(instance("a", { capabilities }));
  const none = { files: false, images: false, pdf: false, shell: false };
  assertEquals(draftCapabilities(undefined), {
    files: true,
    images: true,
    pdf: true,
    shell: true,
  });
  assertEquals(of(), none);
  assertEquals(of("files"), { ...none, files: true, pdf: true });
  assertEquals(of("images"), { ...none, images: true });
  assertEquals(of("prompt"), { ...none, images: true });
  assertEquals(of("shell"), { ...none, shell: true });
});

Deno.test("each running slot has its instance's models, a stopped one none", () => {
  const models = {} as ModelCatalog;
  assertEquals(
    draftSlottedModels(running, (id) => id === "b" ? models : undefined),
    [
      { slot: "a-slot", label: "A", catalog: undefined, connected: true },
      { slot: "b-kind", label: "b label", catalog: models, connected: true },
    ],
  );
  assertEquals(
    draftSlottedModels(stopped, () => {
      throw new Error("a stopped place has no catalog to ask");
    }),
    [
      { slot: "x", label: "X", connected: false },
      { slot: "y", label: "Y", connected: false },
    ],
  );
});

Deno.test("the frecency project is kept until the live session has its own", () => {
  const draft = (directory: string) => ({
    liveCatalog: false,
    draft: () => ({ ...project, directory }),
    live: () => false,
  });
  const gone = (live: boolean) => ({
    liveCatalog: false,
    draft: () => undefined,
    live: () => live,
  });
  const first = nextDraftFrecencyTarget(undefined, draft("/project"));
  assertEquals(first, project);
  assertStrictEquals(nextDraftFrecencyTarget(first, draft("/project")), first);
  assertEquals(nextDraftFrecencyTarget(first, draft("/other")), {
    ...project,
    directory: "/other",
  });
  assertStrictEquals(nextDraftFrecencyTarget(first, gone(true)), first);
  assertEquals(nextDraftFrecencyTarget(first, gone(false)), undefined);
  assertEquals(
    nextDraftFrecencyTarget(first, { ...draft("/project"), liveCatalog: true }),
    undefined,
  );
});
