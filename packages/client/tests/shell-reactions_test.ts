// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertStrictEquals } from "@std/assert";
import type { EntityState } from "@otk/protocol";
import { createReactions, type Reaction } from "../reactions.ts";
import {
  branchSelectionReaction,
  historyNeighbors,
  historyNeighborsReaction,
  modelCatalogReaction,
  paneObservationReaction,
  renameObservationReaction,
  selectedRun,
  shellView,
  tabSyncReaction,
  transcriptScopeReaction,
  viewObservationReaction,
  viewReading,
} from "../shell-reactions.ts";
import type { Selection } from "../session.ts";
import type { TabInput } from "../tabs.ts";

const a: Selection = { sidecarId: "local", sessionID: "sesv1-a" };
const b: Selection = { sidecarId: "remote", sessionID: "sesv1-b" };

/** Drive one reaction through a hand-run scheduler. */
function drive<T>(reaction: Reaction<T>) {
  const queued: (() => void)[] = [];
  const reactions = createReactions((run) => void queued.push(run));
  reactions.add(reaction);
  const pass = () => {
    reactions.notify();
    for (const run of queued.splice(0)) run();
  };
  pass();
  return pass;
}

Deno.test("the model catalog connects when the selection or its connection facts change", () => {
  let selection: Selection | undefined;
  let facts = { key: "k1", connected: false, available: true };
  let connects = 0;
  const pass = drive(modelCatalogReaction({
    selection: () => selection,
    connection: () => facts,
    connect: () => void connects++,
  }));
  assertEquals(connects, 1, "the first pass connects");
  pass();
  assertEquals(connects, 1, "no selection, no change");
  selection = a;
  pass();
  assertEquals(connects, 2);
  pass();
  assertEquals(connects, 2, "same facts do not reconnect");
  facts = { ...facts, connected: true };
  pass();
  assertEquals(connects, 3);
  facts = { ...facts };
  pass();
  assertEquals(connects, 3, "equal facts in a new object do not reconnect");
  selection = b;
  pass();
  assertEquals(connects, 4);
});

Deno.test("an open rename re-observes its session's title and deletion", () => {
  let editing: Selection | undefined = undefined;
  let entry: { title?: string; deleted?: boolean } | undefined;
  let observed = 0;
  const pass = drive(renameObservationReaction({
    editing: () => editing,
    entry: () => entry,
    observe: () => void observed++,
  }));
  assertEquals(observed, 1);
  editing = a;
  entry = { title: "one" };
  pass();
  assertEquals(observed, 2);
  entry = { title: "one" };
  pass();
  assertEquals(observed, 2, "an equal title does not re-observe");
  entry = { title: "two" };
  pass();
  assertEquals(observed, 3);
  entry = { title: "two", deleted: true };
  pass();
  assertEquals(observed, 4);
});

Deno.test("the pane is observed when its session is replaced or leaves", () => {
  let session: Selection | undefined;
  const observed: (Selection | undefined)[] = [];
  const pass = drive(paneObservationReaction({
    session: () => session,
    observe: (value) => void observed.push(value),
  }));
  assertEquals(observed, [undefined], "the first pass observes no session");
  session = a;
  pass();
  pass();
  assertEquals(observed, [undefined, a], "an unchanged pane is not repeated");
  session = { ...a };
  pass();
  assertEquals(observed.length, 3, "a replaced selection is observed");
  assertStrictEquals(observed[2], session);
  session = undefined;
  pass();
  assertEquals(observed.length, 4);
  assertEquals(observed[3], undefined);
});

Deno.test("history neighbours are the routable back and forward sessions", () => {
  assertEquals(historyNeighbors({}), []);
  assertEquals(historyNeighbors({ back: "unrecorded" }), []);
  assertEquals(
    historyNeighbors({
      back: { hash: "#/local/sesv1-a" },
      forward: { hash: "#/remote/sesv1-b" },
    }),
    [a, b],
  );
  assertEquals(
    historyNeighbors({ back: { hash: "#/project/page" }, forward: undefined }),
    [],
    "a non-session route is not a neighbour",
  );
});

Deno.test("resources learn history neighbours when back or forward change", () => {
  const back = { hash: "#/local/sesv1-a" };
  let history: { back?: typeof back | "unrecorded"; forward?: typeof back } =
    {};
  const calls: Selection[][] = [];
  const pass = drive(historyNeighborsReaction({
    history: () => history,
    neighbors: (value) => void calls.push([...value]),
  }));
  assertEquals(calls, [[]], "the first pass reports no neighbours");
  history = { back };
  pass();
  assertEquals(calls, [[], [a]]);
  history = { back };
  pass();
  assertEquals(calls.length, 2, "the same entries do not re-report");
});

Deno.test("branch history follows the selection by identity", () => {
  let selection: Selection | undefined;
  const selected: (Selection | undefined)[] = [];
  const pass = drive(branchSelectionReaction({
    selection: () => selection,
    select: (target) => void selected.push(target),
  }));
  assertEquals(selected, [undefined]);
  selection = a;
  pass();
  pass();
  assertEquals(selected, [undefined, a]);
  selection = { ...a };
  pass();
  assertEquals(selected.length, 3, "a replaced selection is a new selection");
});

Deno.test("transcript scopes follow project, selection, pending selection and settings", () => {
  const project = { sidecarId: "local", directory: "/p" };
  let navigation: {
    project?: typeof project;
    pendingSelection?: Selection;
    settings: boolean;
  } = { settings: false };
  let selection: Selection | undefined = undefined;
  const updates: unknown[] = [];
  const pass = drive(transcriptScopeReaction({
    navigation: () => navigation,
    selection: () => selection,
    update: (value) => void updates.push(value),
  }));
  assertEquals(updates, [{
    project: undefined,
    selected: undefined,
    pendingSelection: undefined,
    screen: true,
  }]);
  navigation = { project, settings: false };
  selection = a;
  pass();
  assertEquals(updates.at(-1), {
    project,
    selected: a,
    pendingSelection: undefined,
    screen: true,
  });
  pass();
  assertEquals(updates.length, 2);
  navigation = { ...navigation, settings: true };
  pass();
  assertEquals(
    (updates.at(-1) as { screen: boolean }).screen,
    false,
    "settings replace the reading surface",
  );
});

function run(overrides: Partial<EntityState> = {}): EntityState {
  return {
    terminal: 7,
    runID: "r1",
    counts: { unseen: 1 },
    ...overrides,
  } as unknown as EntityState;
}

function viewInputs(
  overrides: Partial<Parameters<typeof viewReading>[0]> = {},
): Parameters<typeof viewReading>[0] {
  return {
    presence: 0,
    navigation: { revisit: 0, settings: false },
    viewingLive: true,
    selection: a,
    info: () => ({ directory: "/info" }),
    selectedEntry: () => ({ directory: "/entry" }),
    loading: false,
    connected: (sidecar) => sidecar === "local",
    run: () => run(),
    ...overrides,
  };
}

Deno.test("the view reading describes the selected session's live view", () => {
  assertEquals(viewReading(viewInputs()), {
    presence: 0,
    revisit: 0,
    destinationLoad: undefined,
    selected: a,
    directory: "/info",
    loading: false,
    settings: false,
    connected: true,
    finish: 7,
    runID: "r1",
    unseen: true,
  });
  assertEquals(
    viewReading(viewInputs({ info: () => undefined }))?.directory,
    "/entry",
    "the index entry's directory when content has none",
  );
  assertEquals(
    viewReading(viewInputs({ run: () => undefined })),
    {
      presence: 0,
      revisit: 0,
      destinationLoad: undefined,
      selected: a,
      directory: "/info",
      loading: false,
      settings: false,
      connected: true,
      finish: 0,
      runID: undefined,
      unseen: false,
    },
  );
  assertEquals(
    viewReading(viewInputs({ viewingLive: false })),
    undefined,
    "reading an earlier branch is not viewing the live session",
  );
});

Deno.test("without a selection the view reading describes the project page", () => {
  const reading = viewReading(viewInputs({
    selection: undefined,
    navigation: {
      revisit: 2,
      settings: true,
      project: { sidecarId: "remote", directory: "/proj" },
    },
  }));
  assertEquals(reading?.directory, "/proj");
  assertEquals(reading?.connected, false);
  assertEquals(reading?.settings, true);
  assertEquals(reading?.revisit, 2);
  assertEquals(reading?.finish, 0);
  assertEquals(
    viewReading(viewInputs({ selection: undefined }))?.connected,
    false,
    "no server, not connected",
  );
});

Deno.test("shellView drops the reading's wake-up fields", () => {
  const reading = viewReading(viewInputs({
    presence: 3,
    navigation: { revisit: 1, settings: false, destinationLoad: undefined },
  }))!;
  const view = shellView(reading);
  assertEquals(Object.keys(view).sort(), [
    "connected",
    "directory",
    "finish",
    "loading",
    "runID",
    "selected",
    "settings",
    "unseen",
  ]);
});

Deno.test("navigation observes the view on presence, revisit and fact changes only while live", () => {
  let inputs = viewInputs();
  const observed: unknown[] = [];
  const pass = drive(viewObservationReaction({
    read: () => viewReading(inputs),
    observe: (view) => void observed.push(view),
  }));
  assertEquals(observed.length, 1);
  pass();
  assertEquals(observed.length, 1, "unchanged facts do not re-observe");
  inputs = { ...inputs, presence: 1 };
  pass();
  assertEquals(observed.length, 2, "regained presence re-observes");
  assertEquals(observed[1], observed[0], "with the same view");
  inputs = { ...inputs, navigation: { revisit: 1, settings: false } };
  pass();
  assertEquals(observed.length, 3, "a revisit re-observes");
  inputs = { ...inputs, viewingLive: false };
  pass();
  inputs = { ...inputs, presence: 2 };
  pass();
  assertEquals(observed.length, 3, "an earlier branch is never observed");
  inputs = { ...inputs, viewingLive: true, loading: true };
  pass();
  assertEquals(observed.length, 4, "returning live resumes the observation");
});

Deno.test("selectedRun reads the selected session's entity", () => {
  const keys: [string, string][] = [];
  const entity = run();
  const found = selectedRun((server) => ({
    get: (key) => {
      keys.push([server, key]);
      return entity;
    },
  }), a);
  assertStrictEquals(found, entity);
  assertEquals(keys, [["local", "session:sesv1-a"]]);
});

Deno.test("project tabs sync on project, tab input and selection changes", () => {
  const project = { sidecarId: "local", directory: "/p" };
  let entries: TabInput["entries"] = [];
  let tasks: unknown[] = [];
  // The memoized tab input re-wraps its inbox on each read.
  const input = {
    directory: "/p",
    get entries() {
      return entries;
    },
    get inbox() {
      return { tasks };
    },
  } as unknown as TabInput;
  let current: typeof project | undefined = undefined;
  let selection: Selection | undefined = undefined;
  const synced: unknown[][] = [];
  const pass = drive(tabSyncReaction({
    project: () => current,
    snapshot: () => input,
    selection: () => selection,
    sync: (p, value, selected) => void synced.push([p, value, selected]),
  }));
  assertEquals(synced, [], "no project, nothing to sync");
  current = project;
  pass();
  assertEquals(synced, [[project, input, undefined]]);
  pass();
  assertEquals(
    synced.length,
    1,
    "an equal inbox in a new wrapper is unchanged",
  );
  selection = a;
  pass();
  assertEquals(synced.at(-1), [project, input, a]);
  entries = [];
  pass();
  assertEquals(synced.length, 3, "new entries resync");
  tasks = [];
  pass();
  assertEquals(synced.length, 4, "new inbox tasks resync");
});
