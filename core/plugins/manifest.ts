// SPDX-License-Identifier: LGPL-3.0-only
export const pluginHooks = [
  "session.runEnded",
  "session.settled",
  "control.changed",
  "prompt.resolved",
  "session.reconcile",
] as const;
export type PluginHook = typeof pluginHooks[number];
export type PluginSource = "builtin" | "user";
export interface ComposerControl {
  id: string;
  kind: "toggle";
  slot: "composer.settings";
  after: "owner";
  icon: "baby";
  label: string;
  rootOnly: boolean;
  requiresSettlement: boolean;
}
export interface PluginManifest {
  manifestVersion: 1;
  id: string;
  name: string;
  version: string;
  description?: string;
  license?: string;
  runtime: { server: string };
  hooks: PluginHook[];
  capabilities: { network: false; sendPrompt: boolean };
  ui: { composerControls: ComposerControl[] };
}
export const pluginIDPattern = /^[a-z0-9][a-z0-9-]{0,63}$/;

function record(
  value: unknown,
  keys: readonly string[],
): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError("Expected manifest object");
  }
  const result = value as Record<string, unknown>;
  if (Object.keys(result).some((key) => !keys.includes(key))) {
    throw new TypeError("Unknown manifest field");
  }
  return result;
}
function text(value: unknown, max: number): string {
  if (
    typeof value !== "string" || !value.length || value.length > max ||
    !/^[\x20-\x7e]+$/.test(value)
  ) throw new TypeError("Invalid manifest text");
  return value;
}
function flag(value: unknown, fallback: boolean): boolean {
  if (value === undefined) return fallback;
  if (typeof value !== "boolean") throw new TypeError("Expected boolean");
  return value;
}
function control(value: unknown): ComposerControl {
  const item = record(value, [
    "id",
    "kind",
    "slot",
    "after",
    "icon",
    "label",
    "rootOnly",
    "requiresSettlement",
  ]);
  if (
    typeof item.id !== "string" || !pluginIDPattern.test(item.id) ||
    item.kind !== "toggle" || item.slot !== "composer.settings" ||
    item.after !== "owner" || item.icon !== "baby" || item.rootOnly !== true
  ) {
    throw new TypeError("Invalid composer control");
  }
  return {
    id: item.id,
    kind: item.kind,
    slot: item.slot,
    after: item.after,
    icon: item.icon,
    label: text(item.label, 80),
    rootOnly: true,
    requiresSettlement: flag(item.requiresSettlement, false),
  };
}
export function validateManifest(
  value: unknown,
  directoryName: string,
): PluginManifest {
  const item = record(value, [
    "manifestVersion",
    "id",
    "name",
    "version",
    "description",
    "license",
    "runtime",
    "hooks",
    "capabilities",
    "ui",
  ]);
  if (
    item.manifestVersion !== 1 || typeof item.id !== "string" ||
    !pluginIDPattern.test(item.id) || item.id !== directoryName
  ) {
    throw new TypeError("Invalid manifest identity");
  }
  const runtime = record(item.runtime, ["server"]);
  const server = text(runtime.server, 240);
  if (
    !/\.(?:m?js)$/.test(server) || /[\\:%?#]/.test(server) ||
    server.split("/").some((part) => !part || part === "." || part === "..")
  ) {
    throw new TypeError("Server entry must be a contained relative JS module");
  }
  if (
    !Array.isArray(item.hooks) ||
    item.hooks.some((hook) => !pluginHooks.includes(hook as PluginHook)) ||
    new Set(item.hooks).size !== item.hooks.length
  ) {
    throw new TypeError("Invalid plugin hooks");
  }
  const capabilities = record(item.capabilities, ["network", "sendPrompt"]);
  if (capabilities.network !== false) {
    throw new TypeError("Network is unsupported");
  }
  const ui = item.ui === undefined ? {} : record(item.ui, ["composerControls"]);
  const controls = ui.composerControls === undefined ? [] : ui.composerControls;
  if (!Array.isArray(controls) || controls.length > 4) {
    throw new TypeError("Too many composer controls");
  }
  const composerControls = controls.map(control);
  if (
    new Set(composerControls.map((item) => item.id)).size !==
      composerControls.length
  ) {
    throw new TypeError("Duplicate composer control");
  }
  return {
    manifestVersion: 1,
    id: item.id,
    name: text(item.name, 100),
    version: text(item.version, 64),
    ...(item.description === undefined
      ? {}
      : { description: text(item.description, 512) }),
    ...(item.license === undefined ? {} : { license: text(item.license, 100) }),
    runtime: { server },
    hooks: item.hooks as PluginHook[],
    capabilities: {
      network: false,
      sendPrompt: flag(capabilities.sendPrompt, false),
    },
    ui: { composerControls },
  };
}
export function pluginNamespace(source: PluginSource, id: string): string {
  if (!pluginIDPattern.test(id)) throw new TypeError("Invalid plugin ID");
  return `otk-plugin:${source}:${id}`;
}
