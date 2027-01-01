// SPDX-License-Identifier: LGPL-3.0-only
import {
  assert,
  assertEquals,
  assertExists,
  assertStringIncludes,
} from "@std/assert";
import ts from "typescript";
import { createRoot } from "solid-js";
import { createOwnerDetails, projectOwnerDetails } from "@otk/client";
import {
  ownerDetailsRefreshAction,
  ownerIndicatorView,
} from "../components/owner-indicator.ts";
import { factHelp, tooltip } from "../components/tooltip.ts";
import { nativeAttributes } from "../components/native-attributes.ts";

Deno.test("owner indicator help and popover header preserve source, count, status and drain access", () => {
  const owner = {
    kind: "container-custom" as const,
    instance: "container",
    name: "Work",
    status: "running" as const,
    count: 2,
    source: "From program Work",
  };
  const view = ownerIndicatorView(owner, true);
  assertEquals(view.led, "connected");
  assertEquals(view.help.source, owner.source);
  assertStringIncludes(
    factHelp(view.help)["data-otk-help-details"],
    "Click for providers & usage",
  );
  assertStringIncludes(view.help.details, "2 sessions");
  const blocked = ownerIndicatorView({
    ...owner,
    drain: {
      id: "drain",
      role: "source",
      peerInstance: "other",
      state: "active",
      moved: 0,
      busy: 0,
      blocked: 1,
      remaining: 1,
      missingModels: ["provider/model"],
    },
  }, true);
  assertEquals(blocked.blocked, true);
  assertEquals(blocked.effective, "drain-blocked");
  assertStringIncludes(blocked.help.details, "Missing: provider/model");
  assertStringIncludes(blocked.help.details, "Click for details");
  const content = projectOwnerDetails({
    owner,
    integrations: [],
    tools: [],
    loadingProviders: true,
    loadingQuota: true,
  });
  assertEquals(content.loadingProviders, true);
  assertEquals(content.loadingQuota, true);
  assertEquals(content.sessions, "2 sessions");
});

Deno.test("owner popover Refresh action waits for its demand-owned read", async () => {
  let reads = 0;
  const details = createOwnerDetails({
    acquire: () => undefined,
    usage: () => {
      reads++;
      return Promise.resolve({ observedAt: 1, entries: [] });
    },
  });
  details.update({
    kind: "container-default",
    name: "Work",
    instance: "container",
  });
  details.open();
  const action = ownerDetailsRefreshAction(details);
  assertEquals(action.availability(), { available: true });
  assertEquals(await action.run(), { kind: "shown" });
  assertEquals(reads, 2);
  details.close();
  await action.run();
  assertEquals(reads, 2);
  details.dispose();
});

Deno.test("native fact attributes override generic action and preview help through the real port", () => {
  const facts = factHelp({
    name: "Work",
    details: "2 sessions",
    source: "From program Work",
  });
  const fixture = createRoot((dispose) => ({
    native: nativeAttributes(() => facts),
    dispose,
  }));
  try {
    for (const preview of [false, true]) {
      const result = {
        ...tooltip("Open details", preview),
        ...fixture.native.attributes,
      };
      assertEquals(result["data-otk-tooltip"], "facts");
      assertEquals(result["data-otk-help-name"], "Work");
      assertEquals(result["data-otk-help-details"], "2 sessions");
      assertEquals(result["data-otk-help-source"], "From program Work");
      assertEquals(result["aria-label"], facts["aria-label"]);
      assertEquals(result["aria-description"], "Open details");
    }
    assertEquals(tooltip("Open details")["data-otk-tooltip"], "action");
    assertEquals(tooltip("Preview", true)["data-otk-tooltip"], "preview");
  } finally {
    fixture.dispose();
  }
});

async function syntax(path: string): Promise<ts.SourceFile> {
  return ts.createSourceFile(
    path,
    await Deno.readTextFile(new URL(path, import.meta.url)),
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TSX,
  );
}

function findSyntax<T extends ts.Node>(
  root: ts.Node,
  predicate: (node: ts.Node) => node is T,
): T {
  let found: T | undefined;
  function visit(node: ts.Node) {
    if (predicate(node)) {
      assert(!found, "Expected one matching syntax node");
      found = node;
    }
    ts.forEachChild(node, visit);
  }
  visit(root);
  assertExists(found);
  return found;
}

function nativeOpening(root: ts.Node, tag: string) {
  return findSyntax(
    root,
    (node): node is ts.JsxOpeningLikeElement =>
      (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) &&
      node.tagName.getText() === tag,
  );
}

function attributeExpression(
  node: ts.JsxOpeningLikeElement,
  name: string,
): string {
  const attribute = node.attributes.properties.find((value) =>
    ts.isJsxAttribute(value) && value.name.getText() === name
  );
  assertExists(attribute);
  assert(ts.isJsxAttribute(attribute));
  assert(attribute.initializer && ts.isJsxExpression(attribute.initializer));
  assertExists(attribute.initializer.expression);
  return attribute.initializer.expression.getText();
}

function assertNativeHelpWiring(
  node: ts.JsxOpeningLikeElement,
  port: string,
  tooltipArguments: string[],
): void {
  const properties = node.attributes.properties;
  const helpIndex = properties.findIndex((value) =>
    ts.isJsxSpreadAttribute(value) && ts.isCallExpression(value.expression) &&
    value.expression.expression.getText() === "tooltip"
  );
  const factsIndex = properties.findIndex((value) =>
    ts.isJsxSpreadAttribute(value) &&
    value.expression.getText() === `${port}.attributes`
  );
  assert(helpIndex >= 0 && factsIndex > helpIndex);
  const help = properties[helpIndex];
  assert(ts.isJsxSpreadAttribute(help) && ts.isCallExpression(help.expression));
  assertEquals(
    help.expression.arguments.map((value) => value.getText()),
    tooltipArguments,
  );
  const labelIndex = properties.findIndex((value) =>
    ts.isJsxAttribute(value) && value.name.getText() === "aria-label"
  );
  assert(
    labelIndex > factsIndex,
    "Primitive-owned semantics follow help attributes",
  );
  assertStringIncludes(
    attributeExpression(node, "ref"),
    `${port}.ref(element)`,
  );
}

Deno.test("Popover fact attributes and refs traverse SurfaceDisclosure to the native trigger", async () => {
  // Structural wiring proof, not browser interaction proof: Deno cannot mount TSX here.
  const popover = await syntax("../components/surface/Popover.tsx");
  const surface = nativeOpening(popover, "SurfaceDisclosure");
  assertEquals(
    attributeExpression(surface, "attributes"),
    "triggerFacts.attributes",
  );
  assertStringIncludes(
    attributeExpression(surface, "ref"),
    "triggerFacts.ref(element)",
  );
  const disclosure = await syntax("../components/Disclosure.tsx");
  const preset = findSyntax(
    disclosure,
    (node): node is ts.FunctionDeclaration =>
      ts.isFunctionDeclaration(node) && node.name?.text === "SurfaceDisclosure",
  );
  const buttonPort = nativeOpening(preset, "DisclosureButton");
  assertEquals(
    attributeExpression(buttonPort, "attributes"),
    "props.attributes",
  );
  assertEquals(attributeExpression(buttonPort, "ref"), "props.ref");
  const primitive = findSyntax(
    disclosure,
    (node): node is ts.FunctionDeclaration =>
      ts.isFunctionDeclaration(node) && node.name?.text === "DisclosureButton",
  );
  const button = nativeOpening(primitive, "button");
  const nativePort = findSyntax(
    primitive,
    (node): node is ts.VariableDeclaration =>
      ts.isVariableDeclaration(node) && node.name.getText() === "helpNative",
  );
  assertExists(nativePort.initializer);
  assert(ts.isCallExpression(nativePort.initializer));
  assertEquals(nativePort.initializer.expression.getText(), "nativeAttributes");
  const readAttributes = nativePort.initializer.arguments[0];
  assert(ts.isArrowFunction(readAttributes));
  assertEquals(readAttributes.body.getText(), "props.attributes ?? {}");
  assertNativeHelpWiring(button, "helpNative", [
    "props.hint",
    "props.popup?.preview",
  ]);
  assertStringIncludes(
    attributeExpression(button, "ref"),
    "props.ref?.(element)",
  );
  assertEquals(attributeExpression(button, "aria-label"), "props.label");
  assertEquals(attributeExpression(button, "disabled"), "props.disabled");
  assertEquals(
    attributeExpression(button, "popovertarget"),
    "props.popup?.target",
  );
  assertStringIncludes(
    attributeExpression(button, "onClick"),
    "props.onActivate(event)",
  );
  assertStringIncludes(
    attributeExpression(button, "onMouseDown"),
    "props.preservePointerFocus?.()",
  );
  const link = nativeOpening(popover, "a");
  assertNativeHelpWiring(link, "triggerNative", [
    "hint()",
    "props.preview",
  ]);
  assertStringIncludes(
    attributeExpression(link, "ref"),
    "triggerNative.ref(element)",
  );
});

Deno.test("owner details binding supplies the existing shared reactive clock", async () => {
  const file = await syntax("../shell/owner-details.ts");
  const clockImport = findSyntax(
    file,
    (node): node is ts.ImportDeclaration =>
      ts.isImportDeclaration(node) &&
      ts.isStringLiteral(node.moduleSpecifier) &&
      node.moduleSpecifier.text === "../state/sidebar-time.ts",
  );
  assertStringIncludes(clockImport.importClause!.getText(), "sidebarTime");
  const call = findSyntax(
    file,
    (node): node is ts.CallExpression =>
      ts.isCallExpression(node) &&
      node.expression.getText() === "createOwnerDetails",
  );
  const options = call.arguments[0];
  assert(ts.isObjectLiteralExpression(options));
  const now = options.properties.find((property) =>
    property.name?.getText() === "now"
  );
  assertExists(now);
  assert(ts.isPropertyAssignment(now));
  assert(ts.isCallExpression(now.initializer));
  assertEquals(now.initializer.expression.getText(), "sidebarTime");
  assertEquals(now.initializer.arguments.map((value) => value.getText()), [
    "30_000",
  ]);
});
