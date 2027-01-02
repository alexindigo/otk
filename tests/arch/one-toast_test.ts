// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { Source, uiSources } from "./analysis.ts";
import { nodes, property } from "./syntax.ts";
import { rules } from "./styles.ts";

function toastMarkup(text: string, path: string): string[] {
  const source = new Source(text, path);
  const marks = new Set([
    "otk-toast",
    "otk-toast-gap",
    "otk-toast-close",
    "otk-toast-location",
  ]);
  return source.all.flatMap((node) => {
    if (
      node.type !== "JSXAttribute" || property(node.name) !== "class"
    ) return [];
    return [
      ...new Set(
        [...nodes(node)].flatMap((part) =>
          source.string(part)?.split(/\s+/).filter((name) => marks.has(name)) ??
            []
        ),
      ),
    ];
  });
}

Deno.test("D85: each toast frame, close button and location row has one owner", async () => {
  const markup = [...await uiSources()].flatMap(([path, text]) =>
    path.endsWith(".tsx")
      ? toastMarkup(text, path).map((mark) => [path, mark])
      : []
  );
  const owner = "packages/ui/components/surface/Toast.tsx";
  assertEquals(markup.sort(), [
    ["packages/ui/components/Toasts.tsx", "otk-toast-location"],
    [owner, "otk-toast"],
    [owner, "otk-toast-close"],
    [owner, "otk-toast-gap"],
  ]);
});

Deno.test("D85: reject a copied system card and dismiss button, not injected content", () => {
  assertEquals(
    toastMarkup(
      '<article class="otk-toast"><button class="otk-icon-button otk-toast-close" /></article>',
      "Fixture.tsx",
    ),
    ["otk-toast", "otk-toast-close"],
  );
  assertEquals(
    toastMarkup('<span class="otk-toast-location" />', "Fixture.tsx"),
    ["otk-toast-location"],
  );
  assertEquals(
    toastMarkup("<Toast content={serverNotice} />", "Fixture.tsx"),
    [],
  );
});

Deno.test("D85: the toast location uses the shared notice frame and row", async () => {
  const path = "packages/ui/components/Toasts.tsx";
  const source = new Source((await uiSources()).get(path)!, path);
  const placement = source.all.filter((node) =>
    node.type === "JSXOpeningElement" &&
    ["NoticeFrame", "NoticeRow"].includes(property(node.name) ?? "")
  ).map((node) => node.type === "JSXOpeningElement" && property(node.name));
  assertEquals(placement, ["NoticeFrame", "NoticeRow"]);
});

function transcriptOverlayOwned(text: string): boolean {
  const source = new Source(text, "SessionView.tsx");
  const uses = source.all.filter((node) =>
    node.type === "MemberExpression" &&
    node.object.type === "Identifier" && node.object.name === "props" &&
    property(node.property) === "transcriptOverlay"
  );
  return uses.length === 1 && uses.every((use) => {
    const expression = source.parent.get(use);
    const notifications = expression && source.parent.get(expression);
    const stage = notifications && source.parent.get(notifications);
    const layerClasses = notifications?.type === "JSXElement"
      ? source.attr(notifications.openingElement, "class")
      : undefined;
    const stageClasses = stage?.type === "JSXElement"
      ? source.attr(stage.openingElement, "class")
      : undefined;
    return expression?.type === "JSXExpressionContainer" &&
      !!layerClasses && [...nodes(layerClasses)].some((part) =>
        source.string(part) === "otk-transcript-notifications"
      ) &&
      !!stageClasses && [...nodes(stageClasses)].some((part) =>
        source.string(part) === "otk-transcript-stage"
      );
  });
}

Deno.test("D85: the toast host consumes an overlay slot in the transcript, not the composer", async () => {
  const sources = await uiSources();
  const component = sources.get("packages/ui/components/SessionView.tsx")!;
  assertEquals(transcriptOverlayOwned(component), true);
  const shell = new Source(
    sources.get("packages/ui/shell/Shell.tsx")!,
    "Shell.tsx",
  );
  const slot = shell.all.find((node) =>
    node.type === "JSXAttribute" && property(node.name) === "transcriptOverlay"
  );
  const consumer = slot && shell.parent.get(slot);
  assertEquals(
    !!slot && consumer?.type === "JSXOpeningElement" &&
      property(consumer.name) === "SessionView" &&
      [...nodes(slot)].some((part) =>
        part.type === "JSXOpeningElement" &&
        property(part.name) === "TranscriptToastSlot"
      ),
    true,
  );
  const styles = rules(sources.get("packages/ui/components/Toasts.css")!);
  assertEquals(
    styles.find((rule) => rule.selector === ".otk-toasts.is-transcript")
      ?.declarations.get("position"),
    "static",
  );
  const placement = rules(
    sources.get("packages/ui/components/SessionView.css")!,
  )
    .find((rule) => rule.selector === ".otk-transcript-notifications")
    ?.declarations;
  assertEquals(placement?.get("display"), "grid");
  assertEquals(placement?.get("contain"), "size");
});

Deno.test("D85: the notification layer is directly inside the transcript stage", () => {
  const slot = "{props.transcriptOverlay}";
  const layer = `<div class="otk-transcript-notifications">${slot}</div>`;
  assertEquals(
    transcriptOverlayOwned(`<div class="otk-transcript-stage">${layer}</div>`),
    true,
  );
  assertEquals(
    transcriptOverlayOwned(
      `<div class="otk-transcript-stage"><div class={["otk-transcript-notifications", POPOVER_BLOCK_CLEARANCE]}>${slot}</div></div>`,
    ),
    true,
  );
  for (
    const parent of ["otk-session-view", "otk-composer-dock", "otk-composer"]
  ) {
    for (const child of [slot, layer]) {
      assertEquals(
        transcriptOverlayOwned(`<div class="${parent}">${child}</div>`),
        false,
      );
    }
  }
  for (
    const invalid of [
      `<div class="otk-transcript-stage">${slot}</div>`,
      `<div class="otk-transcript-stage"><div>${layer}</div></div>`,
      `<div class="otk-transcript-stage"><div class="otk-transcript-notifications"><div>${slot}</div></div></div>`,
      `<div class="otk-transcript-stage">${layer}${layer}</div>`,
    ]
  ) {
    assertEquals(
      transcriptOverlayOwned(invalid),
      false,
    );
  }
});

function hasServerReloadCopy(text: string, path: string): boolean {
  const source = new Source(text, path);
  return source.all.some((node) =>
    node.type === "ImportSpecifier" && property(node.imported) === "ReloadIcon"
  );
}

Deno.test("D85: server status faces inject intent into the shared Reload control", async () => {
  const sources = await uiSources();
  for (const name of ["ConnectionBadge", "ServerCheck"]) {
    const path = `packages/ui/components/${name}.tsx`;
    const text = sources.get(path)!;
    assertEquals(hasServerReloadCopy(text, path), false);
    assertEquals(
      new Source(text, path).all.some((node) =>
        node.type === "JSXOpeningElement" &&
        "name" in node.name && node.name.name === "ServerReloadAction"
      ),
      true,
    );
  }
  assertEquals(
    hasServerReloadCopy(
      'import { ReloadIcon as Refresh } from "./ChromeIcons.tsx"; <button><Refresh /></button>;',
      "Fixture.tsx",
    ),
    true,
  );
});
