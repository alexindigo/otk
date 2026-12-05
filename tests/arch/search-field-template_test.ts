// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { productionSources } from "./analysis.ts";
import { searchFieldTemplateErrors } from "./search-field-template.ts";

Deno.test("T27: only SearchField renders a search or filter input", async () => {
  const ui = "packages/ui/components/";
  const duplicate = `${ui}Duplicate.tsx`;
  const raw = 'const kind = "search"; <input type={kind} />;';
  assertEquals(
    searchFieldTemplateErrors(
      new Map([
        [duplicate, raw],
        [`${ui}Palette.tsx`, '<input name="command-search" />;'],
      ]),
    ),
    [
      `${duplicate}:1: use SearchField (T27)`,
      `${ui}Palette.tsx:1: use SearchField (T27)`,
    ],
  );
  assertEquals(
    searchFieldTemplateErrors(
      new Map([
        [`${ui}SearchField.tsx`, raw],
        [duplicate, '<SearchField label="Find a task" onQuery={update} />;'],
        [`${ui}Form.tsx`, '<input name="address" />;'],
      ]),
    ),
    [],
  );
  assertEquals(searchFieldTemplateErrors(await productionSources()), []);
});
