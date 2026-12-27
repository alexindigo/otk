// SPDX-License-Identifier: LGPL-3.0-only
/** Model, agent and variant choices flow from the catalog and session context
 * through `effectiveSelection`, `submitComposerDraft`, draft choice stamping,
 * preferences (`models.favourite` / `models.recent`), and unsent draft place
 * catalog leases (`resolveDraftPlaceInstances` + `createDraftCatalogs`).
 *
 * Browser assertions this covers (P8 may trim them from the browser specs):
 * - composer/native-default
 *   `composer.unreported-default-omitted-at-wire-native-and-applied-honestly`:
 *   when the model catalog reports `defaultState: "unreported"`, the outgoing
 *   `session.outbox.enqueue` omits `model`.
 * - composer/selection
 *   `composer.applied-default-explicit-and-restored-native-selection`: an
 *   inherited agent default omits `variant` on the wire while explicit choices
 *   send `agent`, `model`, `variant` and `selectionEdits` and survive session
 *   switch and reload.
 * - composer/draft-custody `composer.custody-choice-only-edit-during-send`:
 *   changing the agent while a Send's receipt is held keeps the captured
 *   selection on the in-flight enqueue and preserves the newer agent choice
 *   after the receipt consumes the sent selection.
 * - composer/busy-handoff
 *   `composer.busy-handoff-omitted-effort-keeps-the-applied-variant`: when the
 *   session's applied selection has a variant and the user did not edit
 *   variant, `selectionEdits` omits `"variant"` so the applied effort stays.
 * - composer/selection `composer.favourites-add-with-existing-favourites` and
 *   `composer.favourites-remove-while-another-remains`: toggling a favourite
 *   persists `prefs.set` (`models.favourite`) preserving existing favourites
 *   and does not add the model to `models.recent` before a send.
 */
import { assert, assertEquals } from "@std/assert";
import {
  chooseAgent,
  chooseModel,
  chooseVariant,
  createDraftCatalogs,
  createModelRecency,
  draftSlot,
  effectiveSelection,
  resolveDraftPlaceInstances,
  resolveSessionSelectionContext,
  type Selection,
  toggleFavouriteModel,
} from "@otk/client";
import type {
  AgentOption,
  ModelCatalog,
  ModelRef,
  OutboxPrompt,
} from "@otk/protocol";
import { manualEnvironment } from "../../support/manual-environment.ts";
import { manualHistory } from "../../support/manual-history.ts";
import { clientPage } from "../kit/client-page.ts";
import { boundComposer } from "../kit/composer.ts";
import { FakeHost } from "../kit/fake-host.ts";
import { step, story } from "../kit/story.ts";
import { drain, outcome, until } from "../kit/waits.ts";
import { workspace } from "../kit/workspace.ts";

const target: Selection = { sidecarId: "local", sessionID: "tstv1-choices" };
const other: Selection = { sidecarId: "local", sessionID: "tstv1-other-ch" };

const retainedModel: ModelRef = { provider: "fake", model: "scripted" };
const variantModel: ModelRef = { provider: "fake2", model: "scripted" };

const agents: AgentOption[] = [
  {
    id: "reviewer",
    name: "Reviewer",
    model: variantModel,
    variant: "high",
  },
  { id: "build", name: "Build" },
];

const reportedCatalog: ModelCatalog = {
  defaultState: "applied",
  default: variantModel,
  defaultVariant: "high",
  providers: [
    {
      id: "fake",
      name: "Fixture provider",
      models: [{
        id: "scripted",
        name: "Plain model",
        variants: [],
        status: "active",
        free: null,
      }],
    },
    {
      id: "fake2",
      name: "Second fixture provider",
      models: [{
        id: "scripted",
        name: "Scripted with variants",
        variants: ["low", "high"],
        status: "active",
        free: null,
      }],
    },
  ],
};

const unreportedCatalog: ModelCatalog = {
  defaultState: "unknown",
  providers: reportedCatalog.providers,
};

Deno.test("model, agent and variant choices flow from catalog and session to enqueue and prefs", async () => {
  const environment = manualEnvironment({ now: 1_000 });
  const history = manualHistory();
  const host = new FakeHost({
    now: environment.now,
    capabilities: ["prompt", "catalogs", "models"],
    roster: {
      default: "host-a",
      instances: [
        {
          id: "host-a",
          kind: "alpha",
          version: "2",
          label: "Host A",
          status: "connected",
          capabilities: ["prompt", "catalogs", "models"],
        },
        {
          id: "host-b",
          kind: "beta",
          version: "2",
          label: "Host B",
          status: "connected",
          capabilities: ["prompt", "catalogs", "models"],
        },
      ],
    },
  });
  const server = workspace(host, {
    directory: "/project",
    sessions: [{ id: target.sessionID }, { id: other.sessionID }],
    tasks: { task: [target.sessionID, other.sessionID] },
    opened: [target.sessionID, other.sessionID],
  });

  const heldChoiceSend = host.hold("session.outbox.enqueue", {
    match: (params) =>
      (params as OutboxPrompt).parts.some((p) =>
        p.kind === "text" && p.text === "Captured before changing agent"
      ),
    times: 1,
    reply: (call) => ({
      result: {
        messageID: (call.params as OutboxPrompt).messageID,
        state: { phase: "admitted" },
      },
    }),
  });
  host
    .on("session.outbox.enqueue", {
      reply: (call) => ({
        result: {
          messageID: (call.params as OutboxPrompt).messageID,
          state: { phase: "admitted" },
        },
      }),
    })
    .on("prefs.set", { reply: { result: null } })
    .on("catalogs.watch", { reply: { result: { watching: true } } })
    .on("catalogs.demand", { reply: { result: { demanded: true } } })
    .on("frecency.list", { reply: { result: [] } });

  let currentCatalog: ModelCatalog = unreportedCatalog;
  let sessionApplied: {
    agent?: string;
    model?: ModelRef;
    variant?: string;
  } | undefined;
  let favourites: ModelRef[] = [retainedModel];
  let recent: ModelRef[] = [];

  const open = () => clientPage({ environment, host, history });
  let page = open();
  const selectionContext = () => ({
    agents,
    catalog: currentCatalog,
    context: resolveSessionSelectionContext(undefined, sessionApplied),
  });
  const box = boundComposer(() => page, target, {
    selection: (draft) => effectiveSelection(draft, selectionContext()),
  });

  const wait = <T>(read: () => T, awaited: string) =>
    until(read, awaited, {
      observe: () => ({
        selection: page.client.session.state.selection,
        draft: box.draft(),
        calls: host.calls.map(({ method, status }) => [method, status]),
      }),
      abort: () => host.violation(),
    });
  const connect = async (socket: number) => {
    await page.start();
    await wait(() => host.connected === socket, `welcomed socket ${socket}`);
    server.baseline();
  };
  const openTarget = async (sel: Selection) => {
    assert(page.client.navigation.requestOpen(sel));
    await wait(() => {
      const { state } = page.client.session;
      return state.selection?.sessionID === sel.sessionID &&
        state.continuity === "ready" && !state.loading;
    }, `session ${sel.sessionID}`);
  };
  const enqueues = () =>
    host.callsTo("session.outbox.enqueue").map((call) =>
      call.params as OutboxPrompt
    );
  const prefSets = (key: string) =>
    host.callsTo("prefs.set")
      .map((call) => call.params as { key: string; value: unknown })
      .filter((params) => params.key === key)
      .map((params) => params.value);

  await story("model, agent and variant choices for the next send", {
    host,
    cleanup: [() => page.close()],
  }, [
    step("unreported backend default omits model on the wire", async () => {
      await connect(1);
      await openTarget(target);
      const selected = effectiveSelection(box.draft(), {
        agents: [{ id: "build", name: "Build" }],
        catalog: unreportedCatalog,
      });
      assertEquals(selected.model.source, "absent");
      assertEquals(selected.model.name, "Backend default (not reported)");
      assertEquals(selected.input.model, undefined);

      // Send with an agent that has no model override on an unreported catalog.
      box.edit((draft) => chooseAgent(draft, "build", selectionContext()));
      box.write("Use the backend default");
      await outcome(box.send(), "unreported default send");
      await wait(
        () => enqueues().length === 1 && box.held().length === 0,
        "first receipt",
      );
      const firstSent = enqueues()[0];
      assertEquals(Object.hasOwn(firstSent, "model"), false);
      assertEquals(firstSent.agent, "build");
    }),
    step(
      "explicit Default omits variant on the wire; explicit low sends variant and survives switch and reload",
      async () => {
        currentCatalog = reportedCatalog;
        box.edit(() => ({ input: "", chips: [], mode: "normal" }));
        const inherited = effectiveSelection(box.draft(), selectionContext());
        assertEquals(inherited.agent.value, "reviewer");
        assertEquals(inherited.model.value, variantModel);
        assertEquals(inherited.variant.value, "high");
        assertEquals(inherited.selectionEdits, []);
        // Choosing Default explicitly keeps displaying the agent's default
        // ("high") while omitting variant on the wire.
        box.edit((draft) =>
          chooseVariant(draft, undefined, selectionContext())
        );
        const explicitDefault = effectiveSelection(
          box.draft(),
          selectionContext(),
        );
        assertEquals(explicitDefault.variant.value, "high");
        assertEquals(explicitDefault.variant.source, "configured");
        assertEquals(explicitDefault.input.variant, undefined);

        box.write("Use explicit Default variant");
        await outcome(box.send(), "explicit default send");
        await wait(
          () => enqueues().length === 2 && box.held().length === 0,
          "second receipt",
        );
        assertEquals(enqueues()[1].agent, "reviewer");
        assertEquals(enqueues()[1].model, variantModel);
        assertEquals(Object.hasOwn(enqueues()[1], "variant"), false);
        assertEquals(enqueues()[1].selectionEdits, ["variant"]);

        // Now pick explicit model + low variant; verify across switch and reload.
        box.edit((draft) =>
          chooseVariant(
            chooseModel(draft, variantModel, selectionContext()),
            "low",
            selectionContext(),
          )
        );
        await openTarget(other);
        await openTarget(target);
        assertEquals(box.draft().model, variantModel);
        assertEquals(box.draft().variant, "low");

        page.close();
        page = open();
        await connect(2);
        await wait(
          () =>
            page.client.session.state.selection?.sessionID ===
              target.sessionID &&
            page.client.session.state.continuity === "ready" &&
            !page.client.session.state.loading,
          "reloaded choices session",
        );
        assertEquals(box.draft().model, variantModel);
        assertEquals(box.draft().variant, "low");

        box.write("Send explicit low variant");
        await outcome(box.send(), "explicit low send");
        await wait(
          () => enqueues().length === 3 && box.held().length === 0,
          "third receipt",
        );
        assertEquals(enqueues()[2].model, variantModel);
        assertEquals(enqueues()[2].variant, "low");
        assertEquals(enqueues()[2].selectionEdits, ["model", "variant"]);
      },
    ),
    step(
      "choice-only edit during held Send keeps captured send and preserves newer agent choice",
      async () => {
        box.edit((draft) =>
          chooseVariant(
            chooseAgent(draft, "build", selectionContext()),
            "high",
            selectionContext(),
          )
        );
        box.write("Captured before changing agent");
        const inFlight = box.send();
        await wait(() => heldChoiceSend.started, "choice send held at server");
        assertEquals(box.text(), "");
        // User switches agent to reviewer and deliberately back to build while
        // the earlier Send is in flight (variant is left untouched).
        box.edit((draft) => chooseAgent(draft, "reviewer", selectionContext()));
        box.edit((draft) => chooseAgent(draft, "build", selectionContext()));
        assertEquals(box.draft().agent, "build");
        heldChoiceSend.release();
        await outcome(inFlight, "held choice send settles");
        await drain();
        const sent = enqueues()[3];
        assertEquals(sent.agent, "build");
        assertEquals(sent.variant, "high");
        // The post-Send deliberate agent edit survived while the unchanged sent
        // variant was consumed.
        assertEquals(box.draft().agent, "build");
        assertEquals(Object.hasOwn(box.draft(), "variant"), false);
        assertEquals(box.text(), "");
      },
    ),
    step(
      "omitted effort on a session with applied low keeps low without marking variant edited",
      async () => {
        sessionApplied = {
          agent: "reviewer",
          model: variantModel,
          variant: "low",
        };
        box.edit(() => ({ input: "", chips: [], mode: "normal" }));
        const next = effectiveSelection(box.draft(), selectionContext());
        assertEquals(next.variant.value, "low");
        assertEquals(next.selectionEdits, []);
        box.write("Keep applied effort");
        await outcome(box.send(), "applied effort send");
        await wait(
          () => enqueues().length === 5 && box.held().length === 0,
          "fifth receipt",
        );
        assertEquals(enqueues()[4].variant, "low");
        assertEquals(enqueues()[4].selectionEdits, []);
      },
    ),
    step(
      "favourites add/remove preserves existing favourites and does not touch recent",
      async () => {
        favourites = toggleFavouriteModel(favourites, variantModel);
        await outcome(
          page.client.resources.setPreference("models.favourite", favourites),
          "add favourite",
        );
        assertEquals(favourites, [variantModel, retainedModel]);
        assertEquals(prefSets("models.favourite"), [
          [variantModel, retainedModel],
        ]);
        assertEquals(prefSets("models.recent"), []);

        favourites = toggleFavouriteModel(favourites, variantModel);
        await outcome(
          page.client.resources.setPreference("models.favourite", favourites),
          "remove favourite",
        );
        assertEquals(favourites, [retainedModel]);
        assertEquals(prefSets("models.favourite").at(-1), [retainedModel]);

        const recordRecent = createModelRecency({
          get: () => recent,
          set: (value) => {
            recent = value;
            return page.client.resources.setRecentModels(value);
          },
          fail: (cause) => {
            throw cause;
          },
        });
        recordRecent({ model: variantModel });
        await wait(
          () => prefSets("models.recent").length === 1,
          "recent model recorded on commit",
        );
        assertEquals(prefSets("models.recent")[0], [variantModel]);
      },
    ),
    step(
      "draft place resolves connected slots and draft catalogs leases and releases on live",
      async () => {
        const place = resolveDraftPlaceInstances(page.client.resources, {
          target: { sidecarId: "local", directory: "/project" },
        });
        assertEquals(
          place.connected.map(({ id }) => id),
          ["host-a", "host-b"],
        );
        assertEquals(draftSlot(place, undefined), "alpha");
        assertEquals(draftSlot(place, "beta"), "beta");
        assertEquals(draftSlot(place, "missing"), "alpha");

        const draftCatalogs = createDraftCatalogs(page.client.resources);
        const watchesBefore = host.callsTo("catalogs.watch").length;
        const borrower = draftCatalogs.update({
          live: false,
          target: () => ({ sidecarId: "local", directory: "/project" }),
          place: () => place,
          selected: () => "host-a",
        });
        assert(borrower, "draft catalog borrower opened");
        await wait(
          () => host.callsTo("catalogs.watch").length >= watchesBefore + 2,
          "catalog watches opened for both draft instances",
        );
        const countAfterOpen = host.callsTo("catalogs.watch").length;
        // Switching selected slot reuses the borrower without opening new watches.
        assertEquals(
          draftCatalogs.update({
            live: false,
            target: () => ({ sidecarId: "local", directory: "/project" }),
            place: () => place,
            selected: () => "host-b",
          }),
          borrower,
        );
        assertEquals(host.callsTo("catalogs.watch").length, countAfterOpen);
        // Becoming live releases the draft catalog leases.
        assertEquals(
          draftCatalogs.update({
            live: true,
            target: () => ({ sidecarId: "local", directory: "/project" }),
            place: () => place,
            selected: () => "host-b",
          }),
          undefined,
        );
        draftCatalogs.dispose();
      },
    ),
  ]);
});
