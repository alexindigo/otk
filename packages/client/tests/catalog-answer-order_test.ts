// SPDX-License-Identifier: LGPL-3.0-only
// 2.388: the named rules that order demand answers with the catalog stream.
import { assertEquals, assertStrictEquals } from "@std/assert";
import {
  createCatalogCodecs,
  type DirectoryCatalog,
  type PublicFailure,
} from "@otk/protocol";
import {
  answeredCatalogValue,
  answerOutlivesWatch,
  catalogAnswerAdvanced,
  catalogAnswerApplies,
  catalogWatchActive,
  confirmCatalogValue,
  heldCatalogKinds,
  keepsCatalogValue,
  openCatalogKinds,
} from "../directory-catalogs.ts";

Deno.test("heldCatalogKinds lists only complete values", () => {
  const catalog: DirectoryCatalog = {
    directory: "/p",
    generation: "g1",
    revision: 4,
    paths: { style: "posix", separator: "/" },
    values: {
      models: {
        state: "ready",
        revision: 3,
        value: { providers: [], defaultState: "unknown" },
      },
      agents: { state: "digesting", revision: 4, value: [] },
      commands: { state: "ready", revision: 2 },
    },
  };
  assertEquals(heldCatalogKinds(catalog, ["models", "agents", "commands"]), {
    models: { generation: "g1", revision: 3 },
  });
  assertEquals(heldCatalogKinds(catalog, ["agents", "skills"]), undefined);
  assertEquals(heldCatalogKinds(undefined, ["models"]), undefined);
});

Deno.test("keepsCatalogValue and confirmCatalogValue hold the revision order", () => {
  const ready = { state: "ready", revision: 3, value: [] } as const;
  const head = (revision: number) =>
    ({ state: "digesting", revision }) as const;
  assertEquals(keepsCatalogValue(ready, head(2)), true);
  assertEquals(keepsCatalogValue(ready, head(3)), true);
  assertEquals(keepsCatalogValue(ready, head(4)), false);
  assertEquals(keepsCatalogValue(head(3), ready), false);
  assertEquals(
    keepsCatalogValue(ready, { state: "unavailable", revision: 3 }),
    false,
  );
  assertEquals(keepsCatalogValue(undefined, ready), false);
  assertEquals(keepsCatalogValue(ready, undefined), false);

  assertEquals(confirmCatalogValue(ready, 7), { ...ready, revision: 7 });
  assertStrictEquals(confirmCatalogValue(ready, 2), ready);
  const pending = head(3);
  assertStrictEquals(confirmCatalogValue(pending, 7), pending);
});

Deno.test("answeredCatalogValue settles a kind or says that it can't", () => {
  const codec = createCatalogCodecs().agents!;
  const failure: PublicFailure = {
    code: "native.unavailable",
    retry: "same-intent",
    diagnosticID: "f",
  };
  const agent = { name: "Build", primary: true, mention: true };
  const held = { state: "ready", revision: 2, value: [agent] } as const;
  assertEquals(
    answeredCatalogValue<"agents">(
      { state: "value", items: [agent] },
      5,
      undefined,
      codec,
    ),
    { state: "ready", revision: 5, value: [agent] },
  );
  assertEquals(
    answeredCatalogValue<"agents">({ state: "held" }, 5, held, codec),
    { ...held, revision: 5 },
  );
  assertEquals(
    answeredCatalogValue<"agents">({ state: "held" }, 5, undefined, codec),
    undefined,
  );
  assertEquals(
    answeredCatalogValue<"agents">(
      { state: "failed", failure },
      5,
      held,
      codec,
    ),
    { state: "unavailable", revision: 5, failure },
  );
  const announced = (revision: number) =>
    answeredCatalogValue<"agents">({ state: "ready" }, revision, held, codec);
  assertStrictEquals(announced(2), held);
  assertStrictEquals(announced(1), held);
  assertEquals(announced(3), undefined);
  assertEquals(
    answeredCatalogValue<"agents">(
      { state: "ready" },
      2,
      { ...held, state: "digesting" },
      codec,
    ),
    undefined,
  );
  assertEquals(
    answeredCatalogValue<"agents">(undefined, 5, held, codec),
    undefined,
  );
  assertEquals(
    answeredCatalogValue<"agents">(
      { state: "value", items: [] },
      5,
      undefined,
      undefined,
    ),
    undefined,
  );
});

Deno.test("catalogAnswerApplies lets a new generation in only when nothing changed since the ask", () => {
  // Asked with none or g0, and the tab still shows that: the answer may be new.
  assertEquals(catalogAnswerApplies("g1", undefined, undefined), true);
  assertEquals(catalogAnswerApplies("g1", "g0", "g0"), true);
  // The stream installed another generation meanwhile.
  assertEquals(catalogAnswerApplies("g1", undefined, "g2"), false);
  assertEquals(catalogAnswerApplies("g1", "g0", "g2"), false);
  assertEquals(catalogAnswerApplies("g0", "g0", "g2"), false);
  // The answer names what the tab shows now, whenever that arrived.
  assertEquals(catalogAnswerApplies("g2", "g0", "g2"), true);
  assertEquals(catalogAnswerApplies("g2", undefined, "g2"), true);
});

Deno.test("answerOutlivesWatch holds only for an answered value that is still ready", () => {
  const ready = { state: "ready", revision: 1, value: [] } as const;
  assertEquals(answerOutlivesWatch(true, ready), true);
  assertEquals(answerOutlivesWatch(false, ready), false);
  assertEquals(
    answerOutlivesWatch(true, { ...ready, state: "digesting" }),
    false,
  );
  assertEquals(
    answerOutlivesWatch(true, { ...ready, state: "unavailable" }),
    false,
  );
  assertEquals(answerOutlivesWatch(true, undefined), false);
});

Deno.test("openCatalogKinds lists the asked kinds that still wait", () => {
  const catalog: DirectoryCatalog = {
    directory: "/p",
    generation: "g1",
    revision: 4,
    paths: { style: "posix", separator: "/" },
    values: {
      models: { state: "digesting", revision: 4 },
      // An older value on show doesn't settle its replacement.
      agents: { state: "digesting", revision: 4, value: [] },
      commands: { state: "ready", revision: 2, value: [] },
      skills: { state: "unavailable", revision: 3 },
    },
  };
  assertEquals(
    openCatalogKinds(catalog, [
      "models",
      "agents",
      "commands",
      "skills",
      "files",
    ]),
    ["models", "agents"],
  );
  assertEquals(openCatalogKinds(catalog, ["agents"]), ["agents"]);
  assertEquals(openCatalogKinds(undefined, ["models", "files"]), [
    "models",
    "files",
  ]);
});

Deno.test("catalogAnswerAdvanced allows a repeat only while the server moves on", () => {
  const at = (generation: string, revision: number) => ({
    generation,
    revision,
  });
  assertEquals(catalogAnswerAdvanced(undefined, at("g", 1)), true);
  assertEquals(catalogAnswerAdvanced(at("g", 1), at("g", 2)), true);
  assertEquals(catalogAnswerAdvanced(at("g", 2), at("g", 2)), false);
  assertEquals(catalogAnswerAdvanced(at("g", 2), at("g", 1)), false);
  assertEquals(catalogAnswerAdvanced(at("g", 2), at("h", 0)), true);
});

Deno.test("catalogWatchActive trusts a pending watch or one that delivers this generation", () => {
  const spoken = {
    failed: false,
    pending: false,
    streamed: "g",
    generation: "g",
  };
  assertEquals(catalogWatchActive(spoken), true);
  assertEquals(catalogWatchActive({ ...spoken, failed: true }), false);
  assertEquals(catalogWatchActive({ ...spoken, generation: "h" }), false);
  const silent = { ...spoken, streamed: undefined, generation: undefined };
  assertEquals(catalogWatchActive(silent), false);
  assertEquals(catalogWatchActive({ ...silent, pending: true }), true);
});
