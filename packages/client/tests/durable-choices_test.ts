// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertExists } from "@std/assert";
import { onBrowserStorageUnavailable } from "../browser-storage.ts";
import { durableChoices } from "../publish-intent.ts";
import { projectChoiceIcon } from "../project-choice-icon.ts";

Deno.test("durableChoices publishes before the icon transaction and does not dispatch until it commits", async () => {
  const writing = Promise.withResolvers<void>();
  const delivered = Promise.withResolvers<void>();
  const confirmed = Promise.withResolvers<void>();
  const retired = Promise.withResolvers<void>();
  const steps: string[] = [];
  const icon = projectChoiceIcon("server", {
    async store(_choice, _asset, bytes) {
      steps.push(`store ${bytes}`);
      await writing.promise;
      steps.push("committed");
    },
    read: () => Promise.resolve("bytes"),
    drop() {
      steps.push("retire");
      retired.resolve();
      return Promise.resolve();
    },
  });
  const choices = durableChoices<string>({
    storageKey: () => "settings",
    intent: () => ({ clientID: "client", key: "key" }),
    ready: () => true,
    publish: () => steps.push("publish"),
    restore: (_key, value) => value,
    prepare: (value, intent) => icon.put(intent, value),
    async run(_key, _value, options) {
      assertEquals(await icon.get(options.intent!), "bytes");
      steps.push("dispatch");
      delivered.resolve();
      await confirmed.promise;
    },
    retire: (_value, intent) => icon.remove(intent),
    failed: (_key, cause) => {
      throw cause;
    },
  });
  choices.choose("project", "bytes");
  assertEquals(steps, ["publish"]);
  await Promise.resolve();
  assertEquals(steps, ["publish", "store bytes"]);
  writing.resolve();
  await delivered.promise;
  assertEquals(steps, ["publish", "store bytes", "committed", "dispatch"]);
  confirmed.resolve();
  await retired.promise;
  assertEquals(steps, [
    "publish",
    "store bytes",
    "committed",
    "dispatch",
    "publish",
    "retire",
  ]);
});

Deno.test("durableChoices rolls back a failed icon transaction without dispatching", async () => {
  const refused = new Error("IndexedDB full");
  const failure = Promise.withResolvers<unknown>();
  let writes = 0;
  const choices = durableChoices<string>({
    storageKey: () => "settings",
    intent: () => ({ clientID: "client", key: "key" }),
    ready: () => true,
    publish() {},
    restore: (_key, value) => value,
    prepare: () => Promise.reject(refused),
    run() {
      writes++;
      return Promise.resolve();
    },
    failed: (_key, cause) => failure.resolve(cause),
  });
  choices.choose("project", "bytes");
  assertEquals(choices.requested("project"), "bytes");
  assertEquals(await failure.promise, refused);
  assertEquals(choices.requested("project"), undefined);
  assertEquals(writes, 0);
});

const intent = { clientID: "client", key: "choice-1" };
const policyIntent = { clientID: "client", key: "choice-2" };
const admission = { window: "window", principal: "principal" };

async function assertChoiceSettlesInMemory(storage: Storage | null) {
  const dispatched = Promise.withResolvers<void>();
  const receipt = Promise.withResolvers<void>();
  const settled = Promise.withResolvers<unknown>();
  const events: string[] = [];
  const failures: unknown[] = [];
  let nextIntent = 0;
  const choices = durableChoices<string>({
    storage,
    storageKey: () => "settings",
    intent: () => ({
      clientID: intent.clientID,
      key: `choice-${++nextIntent}`,
    }),
    ready: () => true,
    publish() {
      events.push(`publish ${choices.requested("project") ?? "settled"}`);
    },
    restore: (_key, value) => value,
    run(key, value, options, step) {
      assertEquals([key, value], ["project", "selected"]);
      assertEquals(options.intent, intent);
      assertExists(options.choice);
      options.choice.dispatched(admission);

      const policy = step("policy");
      assertEquals(policy.intent, policyIntent);
      assertExists(policy.choice);
      policy.choice.dispatched(admission);
      const retained = step("policy");
      assertEquals(retained.intent, policyIntent);
      assertEquals(retained.choice?.admission, admission);

      events.push("dispatch");
      dispatched.resolve();
      return receipt.promise;
    },
    failed: (_key, cause) => failures.push(cause),
  });
  choices.attach(intent.clientID, admission.principal);
  assertEquals(failures, [], "attaching must not fail when storage is blocked");
  events.length = 0;

  choices.choose("project", "selected", (cause) => {
    events.push("finish");
    settled.resolve(cause);
  });
  assertEquals(events, ["publish selected"]);
  assertEquals(
    await Promise.race([dispatched.promise, settled.promise]),
    undefined,
  );
  assertEquals(events, ["publish selected", "dispatch"]);
  assertEquals(choices.requested("project"), "selected");

  receipt.resolve();
  assertEquals(await settled.promise, undefined);
  assertEquals(events, [
    "publish selected",
    "dispatch",
    "publish settled",
    "finish",
  ]);
  assertEquals(choices.requested("project"), undefined);
  assertEquals(failures, []);
}

Deno.test("D113: throwing choice storage warns once and choices settle in memory", async () => {
  const notices: string[] = [];
  const reads: string[] = [];
  const removals: string[] = [];
  let attemptedWrite: string | undefined;
  const blocked = new DOMException("Blocked", "SecurityError");
  const storage: Storage = {
    length: 0,
    key: () => null,
    clear() {},
    getItem(key) {
      reads.push(key);
      throw blocked;
    },
    setItem(_key, value) {
      attemptedWrite = value;
      throw blocked;
    },
    removeItem(key) {
      removals.push(key);
      throw blocked;
    },
  };
  const stop = onBrowserStorageUnavailable((area) => notices.push(area));
  try {
    assertEquals(notices, []);
    await assertChoiceSettlesInMemory(storage);
    assertEquals(reads, ["settings"]);
    assertEquals(removals, ["settings"]);
    // The failed write carried the dispatch authority but did not persist it.
    assertExists(attemptedWrite);
    assertEquals(JSON.parse(attemptedWrite), [["project", {
      value: "selected",
      intent,
      admission,
      steps: { policy: { intent: policyIntent, admission } },
    }, null]]);
    assertEquals(notices, ["localStorage"]);
  } finally {
    stop();
  }
});

Deno.test("D113: choices publish, dispatch, and settle with null storage", async () => {
  await assertChoiceSettlesInMemory(null);
});
