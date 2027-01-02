// SPDX-License-Identifier: LGPL-3.0-only
import {
  type FileRendererDecl,
  pluginIconKeys,
  type PluginPanelDecl,
  type PluginSkillDecl,
  type PluginToolDecl,
} from "@otk/protocol";
import { parseJson } from "@otk/json";
export type { FileRendererDecl, PluginPanelDecl } from "@otk/protocol";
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
  runtime?: { server?: string; client?: string };
  hooks: PluginHook[];
  capabilities: { network: false; sendPrompt: boolean };
  ui: { composerControls: ComposerControl[]; panels?: PluginPanelDecl[] };
  fileRenderers?: FileRendererDecl[];
  tools?: PluginToolDecl[];
  skills?: PluginSkillDecl[];
}
export const pluginIDPattern = /^[a-z0-9][a-z0-9-]{0,63}$/;
export const panelIDPattern = /^[a-z0-9][a-z0-9-]{0,31}$/;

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
function runtimePath(value: unknown): string {
  const path = text(value, 240);
  if (
    !/\.(?:m?js)$/.test(path) || /[\\:%?#]/.test(path) ||
    path.split("/").some((part) => !part || part === "." || part === "..")
  ) throw new TypeError("Runtime entry must be a contained relative JS module");
  return path;
}
function panelAssetPath(value: unknown, extension: "svg" | "css"): string {
  const path = text(value, 240);
  if (
    !path.endsWith(`.${extension}`) || /[\\:%?#]/.test(path) ||
    path.split("/").some((part) => !part || part === "." || part === "..")
  ) throw new TypeError("Panel asset must be a contained relative path");
  return path;
}
export function validatePanels(value: unknown): PluginPanelDecl[] | undefined {
  if (value === undefined) return;
  if (!Array.isArray(value) || value.length > 4) {
    throw new TypeError("Invalid plugin panels");
  }
  const ids = new Set<string>();
  return value.map((raw) => {
    const item = record(raw, ["id", "title", "description", "icon", "styles"]);
    if (
      typeof item.id !== "string" || !panelIDPattern.test(item.id) ||
      ids.has(item.id)
    ) {
      throw new TypeError("Invalid or duplicate panel ID");
    }
    ids.add(item.id);
    const icon =
      pluginIconKeys.includes(item.icon as typeof pluginIconKeys[number])
        ? item.icon as string
        : panelAssetPath(item.icon, "svg");
    return {
      id: item.id,
      title: text(item.title, 60),
      icon,
      ...(item.description === undefined
        ? {}
        : { description: text(item.description, 200) }),
      ...(item.styles === undefined
        ? {}
        : { styles: panelAssetPath(item.styles, "css") }),
    };
  });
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
    "fileRenderers",
    "tools",
    "skills",
  ]);
  if (
    item.manifestVersion !== 1 || typeof item.id !== "string" ||
    !pluginIDPattern.test(item.id) || item.id !== directoryName
  ) {
    throw new TypeError("Invalid manifest identity");
  }
  const runtime = item.runtime === undefined
    ? undefined
    : record(item.runtime, ["server", "client"]);
  const hooks = item.hooks === undefined ? [] : item.hooks;
  if (
    !Array.isArray(hooks) ||
    hooks.some((hook) => !pluginHooks.includes(hook as PluginHook)) ||
    new Set(hooks).size !== hooks.length
  ) {
    throw new TypeError("Invalid plugin hooks");
  }
  const capabilities = item.capabilities === undefined
    ? { network: false }
    : record(item.capabilities, ["network", "sendPrompt"]);
  if (capabilities.network !== false) {
    throw new TypeError("Network is unsupported");
  }
  const ui = item.ui === undefined
    ? {}
    : record(item.ui, ["composerControls", "panels"]);
  const panels = validatePanels(ui.panels);
  if (panels?.length && runtime?.client === undefined) {
    throw new TypeError("Plugin panels require runtime.client");
  }
  const controls = ui.composerControls === undefined ? [] : ui.composerControls;
  if (!Array.isArray(controls) || controls.length > 4) {
    throw new TypeError("Too many composer controls");
  }
  const composerControls = controls.map(control);
  const fileRenderers = validateFileRenderers(item.fileRenderers);
  const tools = validateTools(item.tools, item.id);
  const skills = validateSkills(item.skills);
  if (tools?.length && runtime?.server === undefined) {
    throw new TypeError("Plugin tools require runtime.server");
  }
  if (fileRenderers?.length && runtime?.server === undefined) {
    throw new TypeError("File renderers require runtime.server");
  }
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
    ...(runtime === undefined ? {} : {
      runtime: {
        ...(runtime.server === undefined
          ? {}
          : { server: runtimePath(runtime.server) }),
        ...(runtime.client === undefined
          ? {}
          : { client: runtimePath(runtime.client) }),
      },
    }),
    hooks: hooks as PluginHook[],
    capabilities: {
      network: false,
      sendPrompt: flag(capabilities.sendPrompt, false),
    },
    ui: { composerControls, ...(panels === undefined ? {} : { panels }) },
    ...(fileRenderers === undefined ? {} : { fileRenderers }),
    ...(tools === undefined ? {} : { tools }),
    ...(skills === undefined ? {} : { skills }),
  };
}
export function validateTools(
  value: unknown,
  pluginId: string,
): PluginToolDecl[] | undefined {
  if (value === undefined) return;
  if (!Array.isArray(value) || value.length > 32) {
    throw new TypeError("Invalid plugin tools");
  }
  const names = new Set<string>();
  return value.map((raw) => {
    const item = record(raw, [
      "name",
      "description",
      "inputSchema",
      "readOnlyHint",
    ]);
    if (
      typeof item.name !== "string" ||
      !/^[a-z][a-z0-9_-]{0,47}$/.test(item.name) ||
      `otk_${pluginId}_${item.name}`.length > 64 || names.has(item.name)
    ) {
      throw new TypeError("Invalid or duplicate tool name");
    }
    names.add(item.name);
    const schema = item.inputSchema;
    if (
      !schema || typeof schema !== "object" || Array.isArray(schema) ||
      ![Object.prototype, null].includes(Object.getPrototypeOf(schema)) ||
      Reflect.get(schema, "type") !== "object"
    ) throw new TypeError("Invalid tool inputSchema");
    const json = JSON.stringify(schema);
    if (!json || new TextEncoder().encode(json).length > 16 * 1024) {
      throw new TypeError("Tool inputSchema exceeds 16 KiB");
    }
    // Round-trip rejects non-JSON values rather than advertising a different schema.
    if (!jsonSchemaValue(schema)) {
      throw new TypeError("Tool inputSchema must be JSON");
    }
    return {
      name: item.name,
      description: text(item.description, 512),
      inputSchema: parseJson<Record<string, unknown>>(json),
      readOnlyHint: flag(item.readOnlyHint, false),
    };
  });
}
function jsonSchemaValue(value: unknown): boolean {
  if (
    value === null || typeof value === "string" || typeof value === "boolean"
  ) return true;
  if (typeof value === "number") return Number.isFinite(value);
  if (Array.isArray(value)) return value.every(jsonSchemaValue);
  return !!value && typeof value === "object" &&
    [Object.prototype, null].includes(Object.getPrototypeOf(value)) &&
    Object.values(value).every(jsonSchemaValue);
}
export function validateSkills(value: unknown): PluginSkillDecl[] | undefined {
  if (value === undefined) return;
  if (!Array.isArray(value) || value.length > 8) {
    throw new TypeError("Invalid plugin skills");
  }
  const names = new Set<string>();
  return value.map((raw) => {
    const item = record(raw, ["name", "path"]);
    if (
      typeof item.name !== "string" || !pluginIDPattern.test(item.name) ||
      names.has(item.name)
    ) {
      throw new TypeError("Invalid or duplicate skill name");
    }
    names.add(item.name);
    const path = text(item.path, 200);
    if (
      /[\\:%?#]/.test(path) ||
      path.split("/").some((part) => !part || part === "." || part === "..")
    ) {
      throw new TypeError("Skill path must be a contained relative directory");
    }
    return { name: item.name, path };
  });
}
export function validateFileRenderers(
  value: unknown,
): FileRendererDecl[] | undefined {
  if (value === undefined) return;
  if (!Array.isArray(value) || value.length > 4) {
    throw new TypeError("Invalid file renderers");
  }
  const ids = new Set<string>(), extensions = new Set<string>();
  return value.map((raw) => {
    const item = record(raw, [
      "id",
      "label",
      "extensions",
      "supportsLineHighlight",
    ]);
    if (
      typeof item.id !== "string" || !pluginIDPattern.test(item.id) ||
      ids.has(item.id)
    ) {
      throw new TypeError("Invalid renderer ID");
    }
    ids.add(item.id);
    if (
      !Array.isArray(item.extensions) || !item.extensions.length ||
      item.extensions.length > 16
    ) {
      throw new TypeError("Invalid renderer extensions");
    }
    const normalized = item.extensions.map((extension: unknown) => {
      if (
        typeof extension !== "string" ||
        !/^\.[a-z0-9][a-z0-9+-]{0,15}$/i.test(extension)
      ) {
        throw new TypeError("Invalid renderer extension");
      }
      const lower = extension.toLowerCase();
      if (extensions.has(lower)) {
        throw new TypeError("Duplicate renderer extension");
      }
      extensions.add(lower);
      return lower;
    });
    return {
      id: item.id,
      label: text(item.label, 80),
      extensions: normalized,
      supportsLineHighlight: flag(item.supportsLineHighlight, false),
    };
  });
}
export function pluginNamespace(source: PluginSource, id: string): string {
  if (!pluginIDPattern.test(id)) throw new TypeError("Invalid plugin ID");
  return `otk-plugin:${source}:${id}`;
}
