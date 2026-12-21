// SPDX-License-Identifier: LGPL-3.0-only
import { Source } from "./analysis.ts";

const ui = "packages/ui/components/";
const owner = `${ui}PickerTrigger.tsx`;

export function pickerTriggerTemplateErrors(
  files: ReadonlyMap<string, string>,
): string[] {
  const errors: string[] = [];
  for (const [path, text] of files) {
    if (
      path === owner || !path.startsWith(ui) || !path.endsWith(".tsx") ||
      path.startsWith(`${ui}prompt/footer/`)
    ) continue;
    const source = new Source(text, path);
    for (const node of source.all) {
      if (node.type !== "JSXOpeningElement") continue;
      const name = source.name(node.name);
      const face = source.string(source.attr(node, "class"));
      const trigger = source.value(source.attr(node, "trigger"));
      const renderer = trigger?.type === "JSXElement"
        ? source.imported(trigger.openingElement.name)
        : undefined;
      const duplicate = face?.split(/\s+/).includes("otk-select-value") ||
        path === `${ui}ListPicker.tsx` && name === "ControlValue" ||
        path === `${ui}ProjectChip.tsx` && name === "Menu" &&
          source.string(source.attr(node, "triggerClass")) ===
            "otk-project-chip-trigger" &&
          (renderer?.module !== "./PickerTrigger.tsx" ||
            renderer.name !== "default");
      if (duplicate) {
        errors.push(`${path}:${node.loc?.start.line}: use PickerTrigger (T13)`);
      }
    }
  }
  return errors;
}
