// SPDX-License-Identifier: LGPL-3.0-only
import type { PromptSendInput } from "@otk/contract";
import { AdapterFailure } from "./acp.ts";
import { type ConfigCatalog, resolveAcpSelection } from "./catalogs.ts";

export async function applySelection(
  current: () => ConfigCatalog | undefined,
  input: PromptSendInput,
  write: (configId: string, value: string) => Promise<void>,
) {
  const plan = resolveAcpSelection(
    current(),
    input.selection,
    input.selectionEdits,
  );
  if (plan.mode) {
    const mode = current()?.mode;
    if (!mode?.values.some((choice) => choice.id === plan.mode)) {
      throw new AdapterFailure("params", "That ACP selection is not offered");
    }
    if (plan.mode !== mode.selected) await write(mode.configId, plan.mode);
  }
  if (plan.model) {
    const model = current()?.model;
    if (!model?.values.some((choice) => choice.id === plan.model)) {
      throw new AdapterFailure("params", "That ACP selection is not offered");
    }
    if (plan.model !== model.selected) await write(model.configId, plan.model);
  }
  if (plan.variant) {
    const thought = current()?.thoughtLevel;
    const offered = thought?.values.some((choice) =>
      choice.id === plan.variant
    ) === true;
    if (!offered) {
      if (plan.explicitVariant) {
        throw new AdapterFailure(
          "params",
          "That ACP selection is not offered",
        );
      }
      return;
    }
    if (plan.variant !== thought!.selected) {
      await write(thought!.configId, plan.variant);
      if (current()?.thoughtLevel?.selected !== plan.variant) {
        throw new AdapterFailure(
          "params",
          "That ACP selection is not offered",
        );
      }
    }
  }
}
