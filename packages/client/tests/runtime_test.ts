// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertStrictEquals } from "@std/assert";
import { manualEnvironment } from "../../../tests/support/manual-environment.ts";
import { manualHistory } from "../../../tests/support/manual-history.ts";
import { FakeHost } from "../../../tests/story/kit/fake-host.ts";
import { createDisclosures } from "../disclosure.ts";
import { createClientRuntime } from "../runtime.ts";
import { createState } from "../state.ts";

const api = new URL("http://otk.test/");

/** A runtime on a manual environment, plain state and a scripted host. */
function runtime(environment = manualEnvironment()) {
  const host = new FakeHost({ now: environment.now });
  const reports: unknown[] = [];
  const reloads: number[] = [];
  const built = createClientRuntime(environment, {
    factory: createState,
    api,
    reportOperation: (report) => void reports.push(report),
    confirm: () => Promise.resolve(true),
    forkReplyTime: (at) => String(at),
    disclosures: () => createDisclosures({ factory: createState }),
    retireTranscriptScope: () => {},
    presence: () => ({ focused: true, visible: true }),
    reloadPage: () => void reloads.push(environment.now()),
    exportCheckpoint: () => {},
    history: manualHistory(),
    transport: host.boundaries(),
  });
  return { runtime: built, environment, host, reports, reloads };
}

Deno.test("client runtime composes and disposes without a browser page", async () => {
  assert(!("document" in globalThis), "the test runs without a DOM");
  assert(!("window" in globalThis), "the test runs without a window");
  const { runtime: client, environment } = runtime();
  assertStrictEquals(client.environment, environment);
  assertStrictEquals(client.storage, environment.areas.localStorage);
  assertEquals(client.session.state.selection, undefined);
  assertEquals(client.navigation.state.settings, false);
  assertEquals(
    client.deletedRecoveries({ sidecarId: "s", sessionID: "x" }),
    [],
  );
  // The tab's attachment scope is kept in the environment's session area.
  assert(
    environment.areas.sessionStorage.getItem(
      `otk.reload-files.v1:${api.href}`,
    ),
  );
  await client.reload.ready;
  client.dispose();
  client.dispose();
});

Deno.test("client runtime checkpoints on page exit only until disposed", async () => {
  const { runtime: client, environment } = runtime();
  await client.reload.ready;
  const checkpoint = `otk.reload.v1:${api.href}`;
  const written = () =>
    Array.from(
      { length: environment.areas.sessionStorage.length },
      (_, i) => environment.areas.sessionStorage.key(i)!,
    ).filter((key) => key.startsWith(checkpoint));
  environment.exitPage();
  assert(written().length > 0, "page exit writes the reload checkpoint");
  for (const key of written()) environment.areas.sessionStorage.removeItem(key);
  client.dispose();
  environment.exitPage();
  assertEquals(written(), []);
});

Deno.test("a recreated client runtime reuses the retained tab scope", async () => {
  const first = runtime();
  const key = `otk.reload-files.v1:${api.href}`;
  const scope = first.environment.areas.sessionStorage.getItem(key);
  await first.runtime.reload.ready;
  first.runtime.dispose();
  const second = runtime(manualEnvironment({ areas: first.environment.areas }));
  assertEquals(second.environment.areas.sessionStorage.getItem(key), scope);
  await second.runtime.reload.ready;
  second.runtime.dispose();
});
