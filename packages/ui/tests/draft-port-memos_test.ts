// SPDX-License-Identifier: LGPL-3.0-only
/** The draft ports on real Solid: which change re-reads the place, publishes
 * new model sources or touches a lease, and which change does none of it. */
import { assert, assertEquals, assertStrictEquals } from "@std/assert";
import {
  type ClientSession,
  createCurrentClient,
  createIndex,
  createServerResources,
  createSessionActions,
  type DirectoryCatalogLease,
  type Draft,
  emptyContent,
  emptyDraft,
  type FrecencyCatalogLease,
  type PendingTaskMember,
  type Selection,
  type ServerResources,
  SidecarConnection,
  type SidecarsState,
} from "@otk/client";
import {
  DEFAULT_PREFS,
  type HarnessInstance,
  type ModelCatalog,
} from "@otk/protocol";
import { createRoot, createSignal, flush } from "solid-js";
import { createConversationPorts } from "../shell/draft-ports.ts";
import { solidState } from "../state/binding.ts";

const target = { sidecarId: "local", sessionID: "session" };
const waiting: PendingTaskMember = {
  id: "draft",
  label: "New session",
  phase: "draft",
  target: {
    kind: "new-task",
    sidecarId: "local",
    directory: "/project",
    draftID: "draft",
    name: "New task",
  },
};
const instance = (
  id: string,
  capabilities: HarnessInstance["capabilities"] = ["catalogs"],
): HarnessInstance => ({
  id,
  label: id,
  kind: id,
  version: "1",
  status: "connected",
  capabilities,
});

function fixture() {
  const events: string[] = [];
  const pluginReads: string[] = [];
  let resolved = 0, borrowed = 0;
  const [roster, setRoster] = createSignal([instance("a"), instance("b")]);
  const [draft, setDraft] = createSignal<Draft>(emptyDraft());
  const [live, setLive] = createSignal<Selection | undefined>(undefined);
  const [pending, setPending] = createSignal<PendingTaskMember | undefined>(
    waiting,
  );
  const [models, setModels] = createSignal<Record<string, ModelCatalog>>({});
  const [ownFrecency, setOwnFrecency] = createSignal<
    FrecencyCatalogLease | undefined
  >(undefined);
  const sidecars = solidState<SidecarsState>({ list: [] });
  const connection = new SidecarConnection("http://127.0.0.1:1502", {
    status() {},
    frame() {},
  });
  connection.rpc.call = () => Promise.resolve(null) as never;
  const real = createServerResources({
    index: createIndex(),
    factory: solidState,
    sidecars: () => ({
      state: sidecars.state,
      subscribe: () => () => {},
      connection: () => connection,
      start() {},
      stop: () => connection.stop(),
      add: () => Promise.resolve("added"),
      remove() {},
    }),
  });
  const lease = (id: string) =>
    ({
      state: {
        get catalog() {
          const value = models()[id];
          return value && { values: { models: { value } } };
        },
      },
    }) as unknown as DirectoryCatalogLease;
  const resources = {
    ...real,
    plugins(sidecar: string) {
      return {
        controls(id: string) {
          pluginReads.push(`${sidecar}:${id}`);
          return [];
        },
      };
    },
    server: () => ({ roster: { instances: roster() } }),
    projectExecutionTarget: () => undefined,
    programs: (id: string) =>
      Object.create(real.programs(id), {
        profile: {
          value: () => {
            resolved++;
          },
        },
      }),
    draftCatalogs(
      _server: string,
      directory: string,
      ids: readonly string[],
      selected?: string,
    ) {
      const name = ++borrowed;
      let current = selected;
      events.push(`open ${name} ${directory} ${ids} on ${selected}`);
      return {
        leases: new Map(ids.map((id) => [id, lease(id)])),
        selected: () => undefined,
        select(id: string | undefined) {
          if (id === current) return;
          current = id;
          events.push(`select ${name} ${id}`);
        },
        dispose: () => void events.push(`release ${name}`),
      };
    },
    frecencyCatalog(_server: string, directory: string) {
      events.push(`frecency ${directory}`);
      return {
        release: () => void events.push(`frecency release ${directory}`),
      } as unknown as FrecencyCatalogLease;
    },
    permissionPreview: () => ({
      connection: () => ({ key: undefined, connected: false }),
      resource: { state: { tag: "unsupported" }, connect() {}, dispose() {} },
    }),
  } as unknown as ServerResources;
  const session = {
    state: { selection: target, content: emptyContent() },
    onToolCompleted: () => () => {},
    get frecencyCatalog() {
      return ownFrecency();
    },
  } as unknown as ClientSession;
  const root = createRoot((dispose) => ({
    dispose,
    conversation: createConversationPorts({
      scopeKey: "scope",
      liveTarget: live,
      liveWaiting: pending,
      draft,
      resources,
      session,
      actions: createSessionActions({
        resources: real,
        session,
        current: createCurrentClient(() => target, () => connection),
      }),
      guard: { mark() {} },
      prefs: () => DEFAULT_PREFS,
      choosePermissionAuto: () => Promise.resolve(),
      setDraftPermissionAuto() {},
      onDraftSend: () => Promise.reject(new Error("not sent here")),
    }),
  }));
  const { conversation, dispose } = root;
  const { ports } = conversation;
  /** Everything a mounted composer reads, twice: reading changes nothing. */
  const read = () => {
    for (let i = 0; i < 2; i++) {
      conversation.slottedModels();
      conversation.activeSlot();
      conversation.capabilities();
      void ports.directoryCatalog;
      void ports.frecencyCatalog;
    }
    return conversation.slottedModels();
  };
  flush();
  let previous = read();
  resolved = 0;
  return {
    conversation,
    ports,
    pluginReads,
    dispose,
    stop: () => real.stop(),
    setRoster,
    setDraft,
    setLive,
    setPending,
    setModels,
    setOwnFrecency,
    taken: () => events.splice(0),
    after(change: () => void) {
      change();
      flush();
      const current = read();
      const result = {
        place: resolved,
        models: current !== previous,
        events: events.splice(0),
      };
      previous = current;
      resolved = 0;
      return result;
    },
  };
}

const quiet = { place: 0, models: false, events: [] as string[] };

function verifyPluginPorts(): void {
  const f = fixture();
  try {
    assertEquals(f.ports.pluginControls?.(), []);
    assertEquals(f.pluginReads, []);
    f.after(() => f.setLive({ sidecarId: "local", sessionID: "tstv1-child" }));
    assertEquals(f.ports.pluginControls?.(), []);
    assertEquals(f.pluginReads, ["local:tstv1-child"]);
    f.after(() => f.setLive(undefined));
    assertEquals(f.ports.pluginControls?.(), []);
    assertEquals(f.pluginReads, ["local:tstv1-child"]);
  } finally {
    f.dispose();
    f.stop();
  }
}

function verifyDraftMemos(): void {
  const f = fixture();
  const { conversation, ports, after } = f;
  try {
    assertEquals(f.taken().sort(), [
      "frecency /project",
      "open 1 /project a,b on a",
    ]);
    assertEquals(after(() => {}), quiet, "nothing changed");
    assertEquals(
      after(() => f.setDraft({ ...emptyDraft(), input: "typed" })),
      quiet,
      "text was typed",
    );

    const catalog = {} as ModelCatalog;
    assertEquals(
      after(() => f.setModels({ b: catalog })),
      { ...quiet, models: true },
      "a borrowed catalog arrived",
    );
    assertStrictEquals(conversation.slottedModels()[1].catalog, catalog);

    const first = ports.directoryCatalog;
    assertEquals(
      after(() => f.setDraft({ ...emptyDraft(), slot: "b" })),
      { place: 0, models: true, events: ["select 1 b"] },
      "another slot was chosen",
    );
    assertEquals(conversation.activeSlot(), "b");
    assert(ports.directoryCatalog && ports.directoryCatalog !== first);

    assertEquals(
      after(() => f.setRoster([instance("a"), instance("b")])),
      { place: 1, models: true, events: [] },
      "the same roster was published again",
    );
    assertEquals(
      after(() => f.setRoster([instance("a")])),
      {
        place: 1,
        models: true,
        events: ["release 1", "open 2 /project a on a"],
      },
      "the chosen instance left",
    );
    assertEquals(conversation.activeSlot(), "a");

    assertEquals(
      after(() => f.setRoster([instance("a", []), instance("b", [])])),
      { place: 1, models: true, events: ["release 2"] },
      "no instance has catalogs",
    );
    assertEquals(
      after(() => f.setDraft({ ...emptyDraft(), slot: "a" })),
      quiet,
      "with nothing borrowed, a slot choice does not touch the model sources",
    );
    assertEquals(
      after(() => f.setRoster([instance("a"), instance("b")])),
      { place: 1, models: true, events: ["open 3 /project a,b on a"] },
    );

    assertEquals(
      after(() => {
        f.setLive(target);
        f.setPending(undefined);
      }).events,
      ["release 3"],
      "the draft went live; its frecency stays until the session has one",
    );
    assertEquals(conversation.slottedModels(), []);
    assertEquals(conversation.activeSlot(), undefined);
    assertEquals(after(() => f.setRoster([instance("a")])).events, []);
    assertEquals(
      after(() => f.setOwnFrecency({} as FrecencyCatalogLease)).events,
      ["frecency release /project"],
    );
    f.dispose();
    assertEquals(f.taken(), []);
  } finally {
    f.stop();
  }

  const unsent = fixture();
  try {
    unsent.taken();
    unsent.dispose();
    flush();
    assertEquals(
      unsent.taken().sort(),
      ["frecency release /project", "release 1"],
      "an unsent draft was closed",
    );
  } finally {
    unsent.stop();
  }
}

if (import.meta.main) {
  verifyDraftMemos();
  verifyPluginPorts();
} else {
  Deno.test("draft ports re-run only for the facts they used in Solid", async () => {
    // Solid's memos are reactive only in its browser build.
    const result = await new Deno.Command(Deno.execPath(), {
      args: [
        "run",
        "--allow-env=COMPANION_CENSUS",
        "--conditions=browser",
        import.meta.filename!,
      ],
    }).output();
    assertEquals(result.code, 0, new TextDecoder().decode(result.stderr));
  });
}
