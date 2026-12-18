// SPDX-License-Identifier: LGPL-3.0-only
import { createEffect, untrack } from "solid-js";
import {
  type ComposerConnection,
  type ComposerSelection,
  createComposerSelection,
} from "@otk/client";
import type { ComposerBindings } from "../../registries/prompt.ts";
import { solidState } from "../../state/binding.ts";

/** Thin reactive binding; the client owns resources, readiness and all intents. */
export function bindComposerSelection(
  ctx: ComposerBindings,
): ComposerSelection {
  const connection = (): ComposerConnection => ({
    key: ctx.connectionKey?.() ?? ctx.rpc,
    connected: ctx.props.connected,
    agents: ctx.supports("agents"),
    models: ctx.supports("models"),
  });
  const owner = createComposerSelection({
    draft: () => ctx.props.value,
    change: ctx.change,
    context: () => ctx.props.context,
    connection,
    get onToolCompleted() {
      return ctx.onToolCompleted;
    },
    get modelCatalog() {
      return ctx.modelCatalog;
    },
    get directoryCatalog() {
      return ctx.directoryCatalog;
    },
    activeDirectoryCatalog: () => ctx.activeDirectoryCatalog?.(),
    slottedModels: ctx.slottedModels,
    activeSlot: ctx.activeSlot,
    load: {
      agents: (signal) =>
        ctx.rpc(
          "agents.list",
          { sessionID: ctx.sessionID(), primary: true },
          signal,
        ),
      models: (signal) =>
        ctx.rpc("models.list", { sessionID: ctx.sessionID() }, signal),
    },
    prefs: {
      publishFirst: true,
      get: ctx.prefs,
      set: (key, value) => ctx.commands.run("prefs.set", { key, value }),
    },
    factory: solidState,
  });
  createEffect(
    () =>
      [
        connection(),
        ctx.activeDirectoryCatalog?.(),
        ctx.directoryCatalog,
        ctx.onToolCompleted,
        ctx.modelCatalog,
      ] as const,
    ([conn]) => untrack(() => owner.connect(conn)),
  );
  ctx.own(owner.dispose);
  return owner;
}
