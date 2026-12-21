// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { productionSources } from "./analysis.ts";
import { pickerTriggerTemplateErrors } from "./picker-trigger-template.ts";

Deno.test("T13: one picker trigger face outside the composer footer", async () => {
  const ui = "packages/ui/components/";
  const select = `${ui}Select.tsx`;
  const picker = `${ui}ListPicker.tsx`;
  const chip = `${ui}ProjectChip.tsx`;
  const oldFace = '<input readonly class="otk-select-value" value={text} />;';
  assertEquals(
    pickerTriggerTemplateErrors(
      new Map([
        [select, oldFace],
        [picker, "<ControlValue accessory={<ChevronDownIcon />} />;"],
        [
          chip,
          '<Menu triggerClass="otk-project-chip-trigger" trigger={<span>{text}</span>} />;',
        ],
      ]),
    ),
    [
      `${select}:1: use PickerTrigger (T13)`,
      `${picker}:1: use PickerTrigger (T13)`,
      `${chip}:1: use PickerTrigger (T13)`,
    ],
  );
  assertEquals(
    pickerTriggerTemplateErrors(
      new Map([
        [`${ui}PickerTrigger.tsx`, oldFace],
        [select, '<PickerTrigger kind="static" value={text} label={label} />;'],
        [picker, '<PickerTrigger kind="list">{text}</PickerTrigger>;'],
        [
          chip,
          'import Face from "./PickerTrigger.tsx"; <Menu triggerClass="otk-project-chip-trigger" trigger={<Face kind="menu" label={text} />} />;',
        ],
        [`${ui}prompt/footer/AgentPicker.tsx`, oldFace],
      ]),
    ),
    [],
  );
  assertEquals(pickerTriggerTemplateErrors(await productionSources()), []);
});
