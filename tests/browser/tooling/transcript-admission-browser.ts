// SPDX-License-Identifier: LGPL-3.0-only
import assert from "node:assert/strict";
import { chromium, type Page } from "@playwright/test";
import { type ScaleFrame, scaleWire } from "../fixtures/scale-wire.ts";

type Lane = "current" | "attention" | "background" | "legacy";
type ScopePage = { scope: string; rows: { id: string; title: string }[] };

interface Fixture {
  mode: "mixed" | "legacy";
  base: string;
  legacyPage: string;
  oldAsset: string;
  newAsset: string;
  oldSession: string;
  nextSession: string;
  oldSelect: string;
  newSelect: string;
  ask: string;
  warm: string[];
  scopes: ScopePage[];
  probe: string;
  capacity: Record<Lane, number>;
}

interface Read {
  key: string | undefined;
  name: string;
  method: string;
  id: string;
}

type AdmissionFrame = ScaleFrame["frame"] & {
  protocol?: number;
  reason?: string;
  view?: { selected?: string };
  request?: { key: string };
  load?: { state: string };
  error?: { code: string };
  replayed?: boolean;
};

interface NativeCounts {
  held: number;
  active: Record<Lane, number>;
  started: { id: string; foreground: boolean }[];
  peak: Record<Lane, number>;
  cancelled: number;
  readonly cancellations?: readonly {
    readonly classification: string;
    readonly liveConsumers: number | "unknown";
  }[];
  scopes: {
    requested: string[];
    started: string[];
    settled: ScopePage[];
    failed: string[];
  };
}

const f: Fixture = JSON.parse(process.argv[2]);
const browser = await chromium.launch({ headless: true });
const seen: Read[] = [];
const reads = new Map<Read["key"], Read>();
const results: (Read & { ok: boolean })[] = [];
const lifecycle: unknown[] = [];
const bootstrap: { name: string; status: number }[] = [];
const rejected: unknown[] = [];
const methods = new Map<Read["key"], string>();
const released: string[] = [];
const chunks: unknown[] = [];
const warmIDs = new Set(f.warm);
const handshakes = new Map<string, { hello?: number; welcome?: number }>();

function observe(page: Page, name: string) {
  scaleWire(page, (event) => {
    const { direction } = event;
    const frame = event.frame as AdmissionFrame;
    const handshakeKey = `${name}:${event.socket}`;
    if (direction === "sent" && frame.t === "hello") {
      handshakes.set(handshakeKey, { hello: frame.protocol });
    } else if (direction === "received" && frame.t === "welcome") {
      const handshake = handshakes.get(handshakeKey);
      if (handshake) handshake.welcome = frame.protocol;
    }
    if (["hello", "welcome", "error", "socket.closed"].includes(frame.t)) {
      lifecycle.push({
        name,
        direction,
        t: frame.t,
        protocol: frame.protocol,
        reason: frame.reason,
        selected: frame.view?.selected,
      });
    }
    const key = frame.ref?.key;
    if (direction === "received" && frame.t === "load.chunk") {
      const request = reads.get(frame.request?.key);
      if (request && warmIDs.has(request.id)) {
        chunks.push({
          name,
          key: request.key,
          id: request.id,
          state: frame.load?.state,
        });
      }
    }
    if (direction === "sent" && frame.t === "request.release") {
      released.push(
        ...frame.refs!.map((ref) => ref.key).filter((key) => reads.has(key)),
      );
    }
    if (direction === "sent" && frame.t === "request") {
      methods.set(key, frame.method);
    }
    if (frame.error?.code === "request.capacity") {
      rejected.push({ name, method: methods.get(key), code: frame.error.code });
    }
    if (
      direction === "sent" && frame.t === "request" &&
      /^(session\.messages|history\.messages)$/.test(
        frame.method,
      )
    ) {
      reads.set(key, {
        key,
        name,
        method: frame.method,
        id: frame.params!.sessionID!,
      });
    } else if (direction === "received" && reads.has(key)) {
      if (frame.t === "request.accepted" && !frame.replayed) {
        seen.push(reads.get(key)!);
      }
      if (frame.t === "request.result") {
        results.push({ ...reads.get(key)!, ok: frame.outcome!.ok });
      }
      if (frame.t === "request.rejected") rejected.push(frame.error!.code);
    }
  });
  page.on("pageerror", (error) => console.error(`${name}: ${error.message}`));
  page.on("console", (message) => {
    if (["warning", "error"].includes(message.type())) {
      lifecycle.push({ name, console: message.text() });
    }
  });
  page.on(
    "requestfailed",
    (request) =>
      lifecycle.push({ name, url: request.url(), error: request.failure() }),
  );
  page.on("response", (response) => {
    const path = new URL(response.url()).pathname;
    if (path === "/api/session") {
      bootstrap.push({ name, status: response.status() });
    }
  });
}

async function until(
  predicate: () => boolean | Promise<boolean>,
  description: string,
) {
  const until = Date.now() + 90_000;
  while (!(await predicate())) {
    assert(Date.now() < until, description);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

async function health() {
  const response = await fetch(f.base + "/api/health");
  assert.equal(response.status, 200);
  await response.body!.cancel();
}

async function nativeCounts(action?: string): Promise<NativeCounts> {
  const response = await fetch(f.probe + (action ?? "/"), {
    method: action ? "POST" : "GET",
  });
  assert.equal(response.status, 200);
  return response.json();
}

const ok = (name: string, id: string) =>
  results.some((row) => row.name === name && row.id === id && row.ok);
const sent = (name: string, id: string) =>
  [...reads.values()].some((row) => row.name === name && row.id === id);

async function open(page: Page, origin: string, id: string, asset: string) {
  const module = page.waitForResponse((r) =>
    new URL(r.url()).pathname === asset && r.ok()
  );
  await Promise.all([page.goto(`${origin}/#/local/${id}`), module]);
}

async function select(page: Page, id: string) {
  await page.evaluate((target) => {
    location.hash = `#/local/${target}`;
  }, id);
}

try {
  const old = await browser.newPage();
  const modern = f.mode === "mixed" ? await browser.newPage() : undefined;
  const names = modern ? ["legacy", "candidate"] : ["legacy"];
  observe(old, "legacy");
  if (modern) observe(modern, "candidate");
  await health();
  await open(old, f.legacyPage, f.oldSession, f.oldAsset);
  await health();
  await until(
    () => ok("legacy", f.oldSession),
    "The actual old browser build must settle its selected transcript",
  );
  assert.equal(seen.find(({ name }) => name === "legacy")?.id, f.oldSession);
  // The old page retains its three explicit body demands. Establish its hold
  // before the candidate connects, so the old pressure owns the legacy slot.
  for (const id of f.warm) {
    await nativeCounts(`/warm?id=${encodeURIComponent(id)}`);
    await until(
      () => sent("legacy", id),
      `The old page must explicitly request ${id}`,
    );
  }
  await until(
    async () => (await nativeCounts()).held === f.capacity.legacy,
    "The explicit legacy body slot must be held",
  );
  const expected = [...reads.values()].filter(({ name, id }) =>
    name === "legacy" && warmIDs.has(id)
  );
  assert.equal(expected.length, 3);
  assert.deepEqual(expected.map(({ id }) => id).sort(), [...f.warm].sort());
  const admittedWarm = new Set(seen.map(({ key }) => key));
  const queued = expected.filter(({ key }) => !admittedWarm.has(key));
  assert.equal(queued.length, expected.length - f.capacity.legacy);
  const scopeKeys = f.scopes.map(({ scope }) => scope);
  if (modern) {
    assert.equal(f.scopes.length, 3);
    await open(modern, f.base, f.nextSession, f.newAsset);
    await until(
      () => ok("candidate", f.nextSession),
      "The actual candidate must settle its initial selected transcript",
    );
    assert.equal(
      seen.find(({ name }) => name === "candidate")?.id,
      f.nextSession,
    );
    await nativeCounts("/scopes");
    await until(
      async () =>
        (await nativeCounts()).active.background === f.capacity.background,
      "The fixture's first scope page must hold the background slot",
    );
  } else {
    assert.deepEqual(f.scopes, []);
  }
  await health();
  console.info(JSON.stringify({
    mode: f.mode,
    edge: "queued-explicit-body-and-scope-pressure",
    native: await nativeCounts(),
    warmAdmitted: seen.filter(({ id }) => warmIDs.has(id)),
    warmResults: results.filter(({ id }) => warmIDs.has(id)),
    queued,
    rejected,
  }));
  const admittedBeforeSelect = seen.length;
  const selections = [["legacy", f.oldSelect]];
  if (modern) selections.push(["candidate", f.newSelect]);
  await Promise.all([
    select(old, f.oldSelect),
    modern && select(modern, f.newSelect),
  ]);
  await until(
    () =>
      selections.every(([name, id]) =>
        seen.slice(admittedBeforeSelect).some((row) =>
          row.name === name && row.id === id &&
          results.some((result) => result.key === row.key && result.ok)
        )
      ),
    "Selected reads must settle ahead of the queued backgrounds",
  );
  await health();
  await nativeCounts("/ask");
  await until(
    () => names.every((name) => ok(name, f.ask)),
    "The pending native question must admit an attention read on each page",
  );
  assert(
    bootstrap.some(({ name, status }) => name === "legacy" && status === 202),
  );
  assert(bootstrap.every(({ status }) => status !== 429));
  for (const name of names) {
    assert(
      [...handshakes].some(([key, { hello, welcome }]) =>
        key.startsWith(`${name}:`) && hello !== undefined && hello === welcome
      ),
      `${name} did not complete a real handshake`,
    );
  }
  assert(![...methods.values()].includes("hydration.check"));
  const queuedKeys = new Set(queued.map(({ key }) => key));
  const firstQueued = seen.findIndex(({ key }) => queuedKeys.has(key));
  const priorityTargets = [
    ["legacy", f.oldSession],
    ["legacy", f.oldSelect],
    ...names.map((name) => [name, f.ask]),
  ];
  if (modern) {
    priorityTargets.push(["candidate", f.nextSession], [
      "candidate",
      f.newSelect,
    ]);
  }
  for (const [name, id] of priorityTargets) {
    const accepted = seen.findIndex((row) =>
      row.id === id && row.name === name
    );
    assert(
      accepted >= 0 && (firstQueued < 0 || accepted < firstQueued),
      `${name} ${id} did not precede queued work`,
    );
  }
  const beforeRelease = await nativeCounts();
  assert.equal(beforeRelease.held, f.capacity.legacy);
  assert.equal(beforeRelease.active.legacy, f.capacity.legacy);
  assert.equal(
    beforeRelease.active.background,
    modern ? f.capacity.background : 0,
  );
  assert.deepEqual(beforeRelease.scopes.requested, scopeKeys);
  assert.deepEqual(
    beforeRelease.scopes.started,
    scopeKeys.slice(0, f.capacity.background),
  );
  assert.deepEqual(beforeRelease.scopes.settled, []);
  assert.deepEqual(beforeRelease.scopes.failed, []);
  assert(results.every(({ id }) => !warmIDs.has(id)));
  assert(
    beforeRelease.started.some(({ id, foreground }) =>
      id === f.ask && foreground
    ),
  );
  for (
    const [, id] of [
      ...selections,
      ["legacy", f.oldSession],
      ...(modern ? [["candidate", f.nextSession]] : []),
    ]
  ) {
    assert(
      beforeRelease.started.some((row) => row.id === id && row.foreground),
    );
  }
  await health();
  if (modern) {
    await nativeCounts("/release-scopes");
    await until(
      async () =>
        (await nativeCounts()).scopes.settled.length === f.scopes.length,
      "Every scoped metadata page must settle while the legacy body stays held",
    );
    const scopeDrain = await nativeCounts();
    assert.equal(scopeDrain.held, f.capacity.legacy);
    assert.equal(scopeDrain.active.background, 0);
    assert.deepEqual(scopeDrain.scopes.started, scopeKeys);
    assert.deepEqual(scopeDrain.scopes.settled, f.scopes);
    assert.deepEqual(scopeDrain.scopes.failed, []);
    await health();
  }
  await nativeCounts("/release");
  await until(
    () => expected.every(({ key }) => results.some((row) => row.key === key)),
    "All three explicit older-peer body demands must settle after release",
  );
  for (const { key } of expected) {
    assert.equal(seen.filter((row) => row.key === key).length, 1);
    assert.deepEqual(
      results.filter((row) => row.key === key).map((row) => row.ok),
      [true],
    );
  }
  const counts = await nativeCounts();
  assert.deepEqual(counts.peak, {
    ...f.capacity,
    background: modern ? f.capacity.background : 0,
  });
  if (f.mode === "mixed") {
    assert(counts.cancellations);
    assert.equal(counts.cancellations.length, counts.cancelled);
    assert.deepEqual(
      counts.cancellations.filter((event) =>
        event.classification !== "last-consumer" || event.liveConsumers !== 0
      ),
      [],
    );
  } else {
    assert.equal(counts.cancelled, 0);
  }
  assert.deepEqual(rejected, []);
  await health();
  console.info(
    JSON.stringify({
      mode: f.mode,
      beforeRelease,
      native: counts,
      queued,
      warmSettled: expected.length,
      bootstrap,
    }),
  );
} finally {
  const finalNative = await nativeCounts("/release").catch(() => undefined);
  console.info(
    JSON.stringify({
      sent: reads.size,
      admitted: seen.length,
      settled: results.length,
      first: seen.slice(0, 40),
      outcomes: results.slice(0, 20),
      bootstrap,
      rejected,
      released,
      chunks,
      finalNative,
      lifecycle,
    }),
  );
  await browser.close();
}
