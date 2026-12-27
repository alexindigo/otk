// SPDX-License-Identifier: LGPL-3.0-only
export interface ScrollRevealTarget {
  readonly isConnected: boolean;
  scrollIntoView(options?: ScrollIntoViewOptions): void;
}

/** Bring the target editor card into view when starting an edit from a tall target list. */
export function revealTargetEditor(
  section: ScrollRevealTarget | undefined,
): void {
  if (!section?.isConnected) return;
  section.scrollIntoView({ block: "start", inline: "nearest" });
}

/** Bring the first invalid target field into view when client validation blocks saving. */
export function revealTargetIssue(
  fields: ReadonlyMap<string, ScrollRevealTarget>,
  issueKeys: readonly string[],
): boolean {
  for (const key of issueKeys) {
    const element = fields.get(key);
    if (!element?.isConnected) continue;
    element.scrollIntoView({ block: "nearest", inline: "nearest" });
    return true;
  }
  return false;
}
