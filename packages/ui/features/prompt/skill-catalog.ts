// SPDX-License-Identifier: LGPL-3.0-only
import { createSignal } from "solid-js";
import { skillChoices } from "@otk/client";
import type { PromptContext } from "../../registries/prompt.ts";
import { bindPromptCatalogLease } from "./catalog-lease.ts";

export function bindSkillCatalog(
  ctx: PromptContext<"activeDirectoryCatalog" | "directoryCatalog" | "mount">,
) {
  const [revision, setRevision] = createSignal(0);
  const { activeLease } = bindPromptCatalogLease(
    ctx,
    () => setRevision((value) => value + 1),
  );
  const values = () => {
    revision();
    return activeLease()?.state.catalog?.values;
  };
  return {
    choices: () =>
      skillChoices(
        values()?.skills?.value ?? [],
        values()?.commands?.value ?? [],
      ),
    loading: () => {
      const skills = values()?.skills;
      return !skills || skills.state === "digesting";
    },
    unavailable: () => values()?.skills?.state === "unavailable",
    refresh: () => activeLease()?.view("skills").refresh(),
    ready: () => {
      const lease = activeLease();
      return Promise.all([lease?.ready("skills"), lease?.ready("commands")]);
    },
  };
}
