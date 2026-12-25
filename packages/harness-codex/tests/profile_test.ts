// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertThrows } from "@std/assert";
import type { CheckInput, Process } from "@otk/contract";
import { AdapterFailure, nativeFailure, sessionMissing } from "../failure.ts";
import { codexSessionID as ids } from "../ids.ts";
import { agentVersion, checkDependencies } from "../profile.ts";
import { CodexError } from "../rpc.ts";
import { expectObject, expectText, finite, list } from "../values.ts";

const call = { signal: new AbortController().signal };

function place(which?: Process["which"]): CheckInput {
  const process = which && { which, pipe() {} } as unknown as Process;
  return {
    environment: { id: "place", epoch: 1, facets: { process } },
    settings: {},
  };
}

Deno.test("the dependency check names what is missing", async () => {
  assertEquals(await checkDependencies(place(), call), {
    state: "missing",
    text: "Process execution is unavailable here.",
  });
  assertEquals(
    await checkDependencies(place(() => Promise.resolve({})), call),
    { state: "missing", text: "codex is not installed here." },
  );
  assertEquals(
    await checkDependencies(place(() => Promise.reject(new Error())), call),
    { state: "unknown", text: "Could not check for codex." },
  );
  assertEquals(
    await checkDependencies(
      place(({ name }) => Promise.resolve({ path: `/usr/bin/${name}` })),
      call,
    ),
    { state: "present" },
  );
});

Deno.test("the version is read from the user agent", () => {
  assertEquals(agentVersion("otk/0.180.0 (Arch Linux; x86_64) otk"), "0.180.0");
  assertEquals(agentVersion(undefined), "unknown");
});

Deno.test("session IDs keep the thread ID and refuse other harnesses", () => {
  const thread = "01a2aa20-0e8f-7ef0-8b40-7dd61229cc6b";
  assertEquals(ids.encode(thread), `cdxv1-${thread}`);
  assertEquals(ids.decode(`cdxv1-${thread}`), thread);
  assertEquals(ids.is("agyv1-abc"), false);
  assertThrows(() => ids.decode("agyv1-abc"), AdapterFailure);
  assertThrows(() => ids.encode("a/b"), AdapterFailure);
});

Deno.test("a failure says whether Codex may have acted", () => {
  const own = sessionMissing();
  assertEquals(nativeFailure(own, true), own);
  assertEquals(own.facts, { sessionAbsent: true });
  const outcomes = [
    nativeFailure(new CodexError(-32600, "secret"), true),
    nativeFailure(new Error("closed"), true),
    nativeFailure(new Error("closed"), false),
  ];
  assertEquals(outcomes.map(({ outcome }) => outcome), [
    "rejected",
    "unknown",
    "unavailable",
  ]);
  assertEquals(outcomes[0].text.includes("secret"), false);
});

Deno.test("native values are checked before use", () => {
  assertEquals([finite(3), finite("3"), finite(NaN)], [
    3,
    undefined,
    undefined,
  ]);
  assertEquals([list([1]), list({})], [[1], []]);
  assertThrows(() => expectObject([]));
  assertThrows(() => expectText(""));
});
