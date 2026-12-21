// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { Source, uiSources } from "./analysis.ts";
import { nodes, property } from "./syntax.ts";

const components = "packages/ui/components/";
const owner = `${components}NoticeFrame.tsx`;
const compatibility = `${components}ComposerNotice.tsx`;
const marks = new Set([
  "otk-composer-notice",
  "otk-composer-notice-row",
  "otk-composer-notice-content",
  "otk-composer-notice-icon",
]);

function noticeShapeErrors(path: string, text: string): string[] {
  const source = new Source(text, path);
  return source.all.flatMap((node) => {
    if (
      path === compatibility && node.type === "FunctionDeclaration" &&
      /^(?:ComposerNotice|ComposerNoticeRow)$/.test(node.id?.name ?? "")
    ) {
      return [`${path}: re-export ${node.id!.name} from ${owner}`];
    }
    if (
      path === owner || node.type !== "JSXAttribute" ||
      !["class", "classList"].includes(property(node.name) ?? "")
    ) return [];
    const classes = [...nodes(node)].flatMap((value) =>
      (value.type === "ObjectProperty"
        ? property(value.key)
        : source.string(value))?.split(/\s+/) ?? []
    );
    return [...new Set(classes)].filter((name) => marks.has(name)).map((name) =>
      `${path}:${node.loc!.start.line}: ${name}`
    );
  });
}

Deno.test("D85: in-flow notice markup has one owner", async () => {
  const copies = [...await uiSources()].flatMap(([path, text]) =>
    path.endsWith(".tsx") ? noticeShapeErrors(path, text) : []
  );
  assertEquals(copies, []);
});

Deno.test("D85: notice guard rejects clone markup and accepts shared slots", () => {
  const copy = `<section class="otk-composer-notice">
    <div classList={{ "otk-composer-notice-row": visible }} />
  </section>`;
  assertEquals(noticeShapeErrors("Fixture.tsx", copy), [
    "Fixture.tsx:1: otk-composer-notice",
    "Fixture.tsx:2: otk-composer-notice-row",
  ]);
  assertEquals(noticeShapeErrors(owner, copy), []);
  assertEquals(
    noticeShapeErrors(
      "Fixture.tsx",
      "<NoticeFrame><NoticeRow>Draft kept.</NoticeRow></NoticeFrame>",
    ),
    [],
  );
  assertEquals(
    noticeShapeErrors(
      compatibility,
      'export { default, NoticeRow as ComposerNoticeRow } from "./NoticeFrame.tsx";',
    ),
    [],
  );
});
