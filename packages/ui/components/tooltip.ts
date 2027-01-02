// SPDX-License-Identifier: LGPL-3.0-only

/** Bind an action's help without changing its name, focus or activation. */
export function tooltip(text?: string, preview = false) {
  return {
    "aria-description": text,
    "data-otk-tooltip": text ? (preview ? "preview" : "action") : undefined,
  } as const;
}

export interface HelpFacts {
  name: string;
  details: string;
  source?: string;
}

/** Read-only facts use the same passive help admission as action help. */
export function factHelp(facts: HelpFacts): {
  readonly "aria-label": string;
  readonly "data-otk-tooltip": "facts";
  readonly "data-otk-help-name": string;
  readonly "data-otk-help-details": string;
  readonly "data-otk-help-source": string | undefined;
} {
  return {
    "aria-label": [facts.name, facts.details, facts.source].filter(Boolean)
      .join("\n"),
    "data-otk-tooltip": "facts",
    "data-otk-help-name": facts.name,
    "data-otk-help-details": facts.details,
    "data-otk-help-source": facts.source,
  } as const;
}

export type NativeHelpAttributes = Partial<ReturnType<typeof factHelp>>;
