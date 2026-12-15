// SPDX-License-Identifier: LGPL-3.0-only
// Addendum 2: a catalog outage is one notice, raised from the published
// failure's identity (`ef41532e7`), never from each read attempt.
import { assertEquals } from "@std/assert";
import {
  type CatalogPublication,
  createCatalogCodecs,
  type PublicFailure,
} from "@otk/protocol";
import { createDirectoryCatalogs, kindFailure } from "../directory-catalogs.ts";
import { catalogNotices } from "../server-catalogs.ts";
import type { OperationReport } from "../failure-features.ts";

const failure = (diagnosticID: string): PublicFailure => ({
  code: "action.rejected",
  retry: "same-intent",
  diagnosticID,
  facts: { reason: "Fixture catalog unavailable", status: 503 },
});

Deno.test("the published failure wins over this tab's read attempt", () => {
  const published = failure("published");
  const read = failure("attempt");
  assertEquals(
    kindFailure(
      { state: "unavailable", revision: 1, failure: published },
      read,
    ),
    published,
  );
  assertEquals(kindFailure({ state: "digesting", revision: 1 }, read), read);
  assertEquals(
    kindFailure({ state: "ready", revision: 1 }, undefined),
    undefined,
  );
});

function reports() {
  const raised: OperationReport[] = [];
  const retired: number[] = [];
  const report = (value: OperationReport) => {
    const index = raised.push(value) - 1;
    return () => {
      retired.push(index);
    };
  };
  return { raised, retired, report };
}

Deno.test("one identity is one notice cause; a new identity replaces it", () => {
  const r = reports();
  const notice = catalogNotices("local", r.report);
  notice("/p", "models", failure("a"));
  notice("/p", "models", failure("a"));
  assertEquals(new Set(r.raised.map(({ notice }) => notice?.cause)).size, 1);
  notice("/p", "models", failure("b"));
  assertEquals(r.retired, [0, 1]);
  notice("/p", "models", undefined);
  assertEquals(r.retired, [0, 1, 2]);
});

Deno.test("the catalog owner announces a kind once per published identity and retires it on recovery", async () => {
  const snapshot = (
    revision: number,
    models: PublicFailure | undefined,
  ): CatalogPublication => ({
    instance: "host",
    directory: "/p",
    generation: "g",
    revision,
    paths: { style: "posix", separator: "/" },
    values: {
      models: models
        ? { state: "unavailable", revision, failure: models }
        : { state: "digesting", revision },
    },
  });
  const seen: Array<[string, string | undefined]> = [];
  const owner = createDirectoryCatalogs({
    watch: () => ({
      result: Promise.resolve(snapshot(1, failure("outage"))),
      release() {},
    }),
    demand: () => Promise.resolve(),
    refresh: () => Promise.resolve(),
    codecs: createCatalogCodecs(),
    noticed: (_directory, scope, value) =>
      seen.push([scope, value?.diagnosticID]),
  });
  const lease = owner.acquire("/p");
  try {
    await lease.ready();
    // A retry inside the same outage publishes the same identity again.
    owner.receive({
      t: "catalog.snapshot",
      catalog: snapshot(2, failure("outage")),
    });
    assertEquals(seen, [["models", "outage"]]);
    owner.receive({ t: "catalog.snapshot", catalog: snapshot(3, undefined) });
    assertEquals(seen, [["models", "outage"], ["models", undefined]]);
  } finally {
    lease.release();
    owner.stop();
  }
});

Deno.test("transient native.unavailable catalog failures raise zero global notices across all scopes", async () => {
  const r = reports();
  const notice = catalogNotices("local", r.report);
  const transient: PublicFailure = {
    code: "native.unavailable",
    retry: "same-intent",
    diagnosticID: "transient-1",
    facts: { reason: "The native catalog did not settle while reading files." },
  };
  notice("/p", "files", transient);
  notice("/p", "models", transient);
  notice("/p", "watch", transient);
  assertEquals(r.raised, []);

  const seen: Array<[string, string | undefined]> = [];
  const owner = createDirectoryCatalogs({
    watch: () => ({
      result: Promise.resolve({
        instance: "host",
        directory: "/p",
        generation: "g",
        revision: 1,
        paths: { style: "posix", separator: "/" },
        values: {
          files: { state: "unavailable", revision: 1, failure: transient },
          models: { state: "unavailable", revision: 1, failure: transient },
        },
      }),
      release() {},
    }),
    demand: () => Promise.resolve(),
    refresh: () => Promise.resolve(),
    codecs: createCatalogCodecs(),
    noticed: (_directory, scope, value) =>
      seen.push([scope, value?.diagnosticID]),
  });
  const lease = owner.acquire("/p");
  try {
    await lease.ready();
    assertEquals(seen, []);
    // Inline view feedback still surfaces the failure for the consumer.
    assertEquals(lease.view("files").state.tag, "failed");
    assertEquals(lease.view("models").state.tag, "failed");
  } finally {
    lease.release();
    owner.stop();
  }
});
