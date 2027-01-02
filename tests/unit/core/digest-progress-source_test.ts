// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import type { ProgressFacts, ServerFrame, ViewLease } from "@otk/protocol";
import {
  digestProgressSource,
  progressFrameSignature,
  sameBridgeScope,
  selectedSessionForBridge,
} from "../../../core/features/digest-progress.ts";

function facts(generation: string, directory?: string): ProgressFacts {
  return {
    generation,
    directory,
    phase: "ready",
    eligible: 2,
    completed: 2,
    queued: 0,
    chunks: 1,
    messages: 3,
    activeMs: 4,
    started: 5,
    advanced: 6,
  };
}

function worker(values: ProgressFacts[]) {
  const observers = new Set<(values: ProgressFacts[]) => void>();
  const scopes = new Map<string, boolean | undefined>();
  const scopePayloads = new Map<
    string,
    { sessions: readonly string[]; pendingPage?: boolean }
  >();
  let scopeCalls = 0;
  return {
    scopes,
    scopePayloads,
    get scopeCalls() {
      return scopeCalls;
    },
    observers,
    progress: () => values,
    observeProgress(listener: (values: ProgressFacts[]) => void) {
      observers.add(listener);
      return () => observers.delete(listener);
    },
    replace(next: ProgressFacts[]) {
      values = next;
      for (const observer of observers) observer(values);
    },
    scope(
      owner: string,
      value: { sessions: readonly string[]; pendingPage?: boolean },
    ) {
      scopeCalls++;
      scopes.set(owner, value.pendingPage);
      scopePayloads.set(owner, {
        sessions: [...value.sessions],
        pendingPage: value.pendingPage,
      });
    },
    release(owner: string) {
      scopes.delete(owner);
      scopePayloads.delete(owner);
    },
  };
}

Deno.test("digest progress emits one aggregate per visible scope and only the owner waits for its page", () => {
  const host = worker([facts("host"), facts("host", "/shared")]);
  const other = worker([
    facts("other"),
    facts("other", "/shared"),
    facts("other", "/foreign"),
  ]);
  const bridges = new Map([["host", host], ["other", other]]);
  let bridgeChanged: (() => void) | undefined;
  const source = digestProgressSource({
    bridges,
    owner: (id) => id === "child" ? "other" : undefined,
    observeBridges(listener) {
      bridgeChanged = listener;
      return () => bridgeChanged = undefined;
    },
  });
  const view = {
    directory: "/shared",
    selected: "child",
    pageSettled: false,
  } as ViewLease;
  const socket = source.open!(() => view, "socket", () => new Set());
  const frames: ServerFrame[] = [];
  const unlisten = socket.listen((frame) => frames.push(frame));
  const summary = (frame: ServerFrame) => {
    if (frame.t !== "digest.progress") throw new Error("Wrong frame");
    return frame.values.map((
      { directory, eligible, completed, queued },
    ) => [directory, eligible, completed, queued]);
  };
  socket.viewChanged!();
  assertEquals(host.scopes.get("view:socket"), false);
  assertEquals(other.scopes.get("view:socket"), true);
  assertEquals(summary(socket.snapshot!() as ServerFrame), [
    [undefined, 4, 4, 0],
    ["/shared", 4, 4, 0],
  ]);
  other.replace([{
    ...facts("replacement"),
    eligible: null,
    completed: 0,
    queued: 1,
    phase: "summaries",
  }]);
  assertEquals(summary(frames[0]), [[undefined, null, 2, 1], [
    "/shared",
    2,
    2,
    0,
  ]]);
  const replacement = worker([facts("new-other")]);
  bridges.set("other", replacement);
  bridgeChanged!();
  assertEquals(other.scopes.size, 0);
  assertEquals(other.observers.size, 0);
  assertEquals(replacement.scopes.get("view:socket"), true);
  assertEquals(summary(frames.at(-1)!), [[undefined, 4, 4, 0], [
    "/shared",
    2,
    2,
    0,
  ]]);
  view.pageSettled = true;
  socket.viewChanged!();
  assertEquals(replacement.scopes.get("view:socket"), false);
  unlisten();
  socket.close!();
  assertEquals([
    host.scopes.size,
    host.observers.size,
    replacement.scopes.size,
    replacement.observers.size,
  ], [0, 0, 0, 0]);
  assertEquals(bridgeChanged, undefined);
});

Deno.test("2.374: digestProgressSource suppresses identical periodic heartbeats and emits only on real changes", () => {
  const initial = [facts("host"), facts("host", "/shared")];
  const host = worker(initial);
  const other = worker([facts("other"), facts("other", "/shared")]);
  const bridges = new Map([["host", host], ["other", other]]);
  const source = digestProgressSource({
    bridges,
    owner: () => "host",
  });
  const view = {
    directory: "/shared",
    selected: "s1",
    pageSettled: true,
  } as ViewLease;
  const socket = source.open!(() => view, "socket", () => new Set());
  const frames: ServerFrame[] = [];
  const unlisten = socket.listen((frame) => frames.push(frame));

  const snap = socket.snapshot!() as Extract<
    ServerFrame,
    { t: "digest.progress" }
  >;
  assertEquals(
    progressFrameSignature(snap.values),
    progressFrameSignature(snap.values),
  );

  // Repeating identical values from either bridge must emit zero frames.
  host.replace([facts("host"), facts("host", "/shared")]);
  other.replace([facts("other"), facts("other", "/shared")]);
  host.replace([facts("host"), facts("host", "/shared")]);
  assertEquals(frames.length, 0);

  // A real change emits exactly once, then subsequent duplicates stay silent.
  other.replace([
    { ...facts("other"), queued: 1, phase: "summaries" },
    facts("other", "/shared"),
  ]);
  assertEquals(frames.length, 1);
  other.replace([
    { ...facts("other"), queued: 1, phase: "summaries" },
    facts("other", "/shared"),
  ]);
  assertEquals(frames.length, 1);

  unlisten();
  socket.close!();
});

Deno.test("selectedSessionForBridge and sameBridgeScope isolate owning-bridge selection and detect scope changes", () => {
  const owner = (id: string) => id === "child" ? "other" : "host";
  assertEquals(selectedSessionForBridge("child", owner, "other"), ["child"]);
  assertEquals(selectedSessionForBridge("child", owner, "host"), []);
  assertEquals(selectedSessionForBridge(undefined, owner, "other"), []);

  assertEquals(
    sameBridgeScope(undefined, { sessions: [], pendingPage: false }),
    false,
  );
  assertEquals(
    sameBridgeScope(
      { sessions: ["child"], pendingPage: false },
      { sessions: ["child"], pendingPage: false },
    ),
    true,
  );
  assertEquals(
    sameBridgeScope(
      { sessions: ["child"], pendingPage: false },
      { sessions: ["child"], pendingPage: true },
    ),
    false,
  );
  assertEquals(
    sameBridgeScope(
      { sessions: ["child"], pendingPage: false },
      { sessions: ["other-child"], pendingPage: false },
    ),
    false,
  );
  assertEquals(
    sameBridgeScope(
      { sessions: ["child"], pendingPage: false },
      { sessions: [], pendingPage: false },
    ),
    false,
  );
});

Deno.test("2.479: digestProgressSource propagates selected session to owning bridge, delivers to replacement bridges, and deduplicates unchanged viewChanged frames", () => {
  const host = worker([facts("host")]);
  const other = worker([facts("other")]);
  const bridges = new Map([["host", host], ["other", other]]);
  let bridgeChanged: (() => void) | undefined;
  let childOwner: string | undefined = "other";
  const source = digestProgressSource({
    bridges,
    owner: (id) => id === "child" ? childOwner : "host",
    observeBridges(listener) {
      bridgeChanged = listener;
      return () => bridgeChanged = undefined;
    },
  });
  const view = {
    directory: "/shared",
    selected: "child",
    pageSettled: true,
  } as ViewLease;
  const socket = source.open!(() => view, "socket", () => new Set());
  const unlisten = socket.listen(() => {});

  // Initial viewChanged sends selected session only to owning bridge.
  socket.viewChanged!();
  assertEquals(host.scopePayloads.get("view:socket"), {
    sessions: [],
    pendingPage: false,
  });
  assertEquals(other.scopePayloads.get("view:socket"), {
    sessions: ["child"],
    pendingPage: false,
  });
  assertEquals([host.scopeCalls, other.scopeCalls], [1, 1]);

  // Repeated scroll/crumb viewChanged frames with unchanged scope emit zero redundant calls.
  socket.viewChanged!();
  socket.viewChanged!();
  socket.viewChanged!();
  assertEquals([host.scopeCalls, other.scopeCalls], [1, 1]);

  // Replacement bridge instance always receives its initial scope; unchanged host bridge is not re-called.
  const replacement = worker([facts("replacement")]);
  bridges.set("other", replacement);
  bridgeChanged!();
  assertEquals(other.scopePayloads.size, 0);
  assertEquals(replacement.scopePayloads.get("view:socket"), {
    sessions: ["child"],
    pendingPage: false,
  });
  assertEquals([host.scopeCalls, replacement.scopeCalls], [1, 1]);

  // Ownership change via entriesChanged moves selected session to new owner.
  childOwner = "host";
  socket.entriesChanged!(["child"]);
  assertEquals(host.scopePayloads.get("view:socket"), {
    sessions: ["child"],
    pendingPage: false,
  });
  assertEquals(replacement.scopePayloads.get("view:socket"), {
    sessions: [],
    pendingPage: false,
  });
  assertEquals([host.scopeCalls, replacement.scopeCalls], [2, 2]);

  // Duplicate entriesChanged / viewChanged after ownership change stays silent.
  socket.entriesChanged!(["child"]);
  socket.viewChanged!();
  assertEquals([host.scopeCalls, replacement.scopeCalls], [2, 2]);

  unlisten();
  socket.close!();
});
