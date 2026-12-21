// SPDX-License-Identifier: LGPL-3.0-only
import type { PromptRegistry } from "../../registries/prompt.ts";

export function registerAutoApprovePrompt(prompt: PromptRegistry): void {
  prompt.enableComposer("permissions");
}
