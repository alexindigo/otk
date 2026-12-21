// SPDX-License-Identifier: LGPL-3.0-only
import {
  errorMessage,
  isHydrationLimit,
  MAX_HYDRATION_LIMIT,
  MIN_HYDRATION_LIMIT,
  MIN_MESSAGE_REPLAY_BYTES,
} from "@otk/protocol";
// Service-only port of globnotes-layered-config/server/config/loader.ts.
import { parse } from "@std/toml";
import { join } from "@std/path";
import { diagnosticsLog } from "../diagnostics-log.ts";
import {
  type LeafType,
  type Schema,
  SERVICE_SCHEMA,
  type ServiceConfig,
} from "./schema.ts";
export type LeafValue = string | number | boolean | string[];
export type Tree = { [node: string]: LeafValue | Tree };
export class ConfigError extends Error {
  constructor(readonly problems: string[]) {
    super("config problems:\n" + problems.join("\n"));
  }
}
export const envName = (p: string): string =>
  "OTK_" + p.replaceAll(".", "_").toUpperCase();
const isObject = (v: unknown): v is Tree =>
  typeof v === "object" && v !== null && !Array.isArray(v);
export function schemaLeaves(
  schema: Schema,
  prefix = "",
): [string, LeafType][] {
  return Object.entries(schema).flatMap(([key, node]) => {
    const p = prefix ? `${prefix}.${key}` : key;
    return typeof node === "string"
      ? [[p, node] as [string, LeafType]]
      : schemaLeaves(node, p);
  });
}
function get(tree: Tree, parts: string[]): LeafValue | Tree | undefined {
  let node: LeafValue | Tree | undefined = tree;
  for (const p of parts) {
    if (!isObject(node)) return undefined;
    node = node[p];
  }
  return node;
}
function set(tree: Tree, parts: string[], value: LeafValue): void {
  let node = tree;
  for (const p of parts.slice(0, -1)) {
    if (!isObject(node[p])) node[p] = {};
    node = node[p] as Tree;
  }
  node[parts.at(-1)!] = value;
}
export function mergeLeafWise(target: Tree, source: Tree): void {
  for (const [key, value] of Object.entries(source)) {
    if (isObject(value) && isObject(target[key])) {
      mergeLeafWise(target[key] as Tree, value);
    } else target[key] = structuredClone(value);
  }
}
function matches(value: unknown, type: LeafType): boolean {
  if (type === "string") return typeof value === "string";
  if (type === "bool") return typeof value === "boolean";
  if (type === "list") {
    return Array.isArray(value) && value.every((v) => typeof v === "string");
  }
  return typeof value === "number" && Number.isFinite(value) &&
    (type === "float" || Number.isSafeInteger(value));
}
function imageRoot(value: string): boolean {
  if (value === "{checkouts}") return true;
  const path = value.startsWith("~/")
    ? value.slice(2)
    : value.startsWith("/")
    ? value.slice(1)
    : undefined;
  return path !== undefined &&
    path.split("/").every((part) =>
      part && part !== "." && part !== ".." &&
      (part === "{project}" || !/[{}\\\p{Cc}]/u.test(part))
    );
}
export function parseEnvValue(
  raw: string,
  type: LeafType,
): LeafValue | undefined {
  if (type === "string") return raw;
  if (type === "list") {
    return raw === "" ? [] : raw.split(",").map((s) => s.trim());
  }
  if (type === "bool") {
    return raw === "true" ? true : raw === "false" ? false : undefined;
  }
  if (raw === "" || (type === "int" && !/^-?\d+$/.test(raw))) return undefined;
  const value = Number(raw);
  return matches(value, type) ? value : undefined;
}
function layer(
  tree: Tree,
  schema: Schema,
  target: Tree,
  label: string,
  errors: string[],
  prefix = "",
): void {
  for (const [key, value] of Object.entries(tree)) {
    const p = prefix ? `${prefix}.${key}` : key;
    const s = Object.hasOwn(schema, key) ? schema[key] : undefined;
    const problem = (message: string) =>
      errors.push(`${p} (${envName(p)}): ${message} in ${label}`);
    if (!s) {
      problem("unknown node");
      continue;
    }
    if (typeof s === "string") {
      if (!matches(value, s)) problem(`expected ${s}`);
      else set(target, p.split("."), value as LeafValue);
    } else if (!isObject(value)) problem("expected a section");
    else layer(value, s, target, label, errors, p);
  }
}
function read(file: string, required: boolean, errors: string[]): Tree | null {
  try {
    return parse(Deno.readTextFileSync(file)) as Tree;
  } catch (e) {
    if (e instanceof Deno.errors.NotFound && !required) return null;
    errors.push(`${file}: ${errorMessage(e)}`);
    return null;
  }
}
export interface LoadSources {
  defaultsPath: string;
  overlayPath?: string;
  authState?: Tree;
  env: Record<string, string>;
}

// Private startup provenance, never a setting or a browser projection.
const loadedConfigPaths = new WeakMap<ServiceConfig, readonly string[]>();

export function protectedConfigPaths(
  cfg: ServiceConfig,
  env: Readonly<Record<string, string>>,
): readonly (string | undefined)[] {
  return [
    operatorConfigDirectory(env),
    env.OTK_CONFIG,
    ...loadedConfigPaths.get(cfg) ?? [],
  ];
}

export function operatorConfigDirectory(
  env: Readonly<Record<string, string>>,
): string | undefined {
  const configHome = env.XDG_CONFIG_HOME ||
    (env.HOME ? join(env.HOME, ".config") : undefined);
  return configHome ? join(configHome, "otk") : undefined;
}
export function loadServiceConfig(
  sources: LoadSources,
  schema = SERVICE_SCHEMA,
): { config: ServiceConfig; loaded: string[]; envOverridden: string[] } {
  const errors: string[] = [],
    loaded: string[] = [],
    envOverridden: string[] = [];
  const tree: Tree = {};
  const leaves = schemaLeaves(schema);
  const defaults = read(sources.defaultsPath, true, errors);
  if (defaults) {
    layer(defaults, schema, tree, sources.defaultsPath, errors);
    loaded.push(sources.defaultsPath);
    for (const [p] of leaves) {
      if (get(defaults, p.split(".")) === undefined) {
        errors.push(`${p} (${envName(p)}): missing leaf in defaults`);
      }
    }
  }
  if (sources.authState) {
    layer(
      { auth: sources.authState },
      schema,
      tree,
      "generated auth state",
      errors,
    );
  }
  const configDir = operatorConfigDirectory(sources.env);
  const explicit = sources.env.OTK_CONFIG;
  const candidates = explicit !== undefined ? [explicit] : [
    configDir ? join(configDir, "otk.toml") : undefined,
    sources.overlayPath,
  ];
  for (const overlay of candidates) {
    if (overlay === undefined) continue;
    const data = read(overlay, explicit !== undefined, errors);
    if (data) {
      layer(data, schema, tree, overlay, errors);
      loaded.push(overlay);
      break;
    }
    if (errors.length) break;
  }
  const envLeaves = new Map(
    leaves.map((leaf) => [envName(leaf[0]).toLowerCase(), leaf]),
  );
  for (const [name, raw] of Object.entries(sources.env)) {
    if (!name.startsWith("OTK_") || name === "OTK_CONFIG") continue;
    // Match the suffix ignoring case, still accepting dots as separators.
    const leaf = envLeaves.get(name.toLowerCase().replaceAll(".", "_"));
    if (!leaf) {
      const p = name.slice(4).toLowerCase().replaceAll("_", ".");
      errors.push(`${p} (${name}): unknown node or section`);
      continue;
    }
    const [p, type] = leaf;
    const value = parseEnvValue(raw, type);
    if (value === undefined) errors.push(`${p} (${name}): expected ${type}`);
    else {
      set(tree, p.split("."), value);
      envOverridden.push(p);
    }
  }
  if (isObject(tree.storage)) {
    const value = tree.storage.busyms;
    if (
      typeof value === "number" && (!Number.isSafeInteger(value) || value < 0)
    ) {
      errors.push(
        "storage.busyms (OTK_STORAGE_BUSYMS): expected nonnegative safe integer",
      );
    }
  }
  const digest = tree.digest;
  if (isObject(digest)) {
    for (const [key, value] of Object.entries(digest)) {
      if (typeof value !== "number") continue;
      if (
        key === "cpu"
          ? value <= 0 || value > 1
          : value <= 0 || !Number.isSafeInteger(value) ||
            (key === "batch" && value > 200)
      ) {
        errors.push(
          `digest.${key} (${envName(`digest.${key}`)}): ${
            key === "cpu"
              ? "expected 0 < value <= 1"
              : key === "batch"
              ? "expected integer 1..200"
              : "expected positive integer"
          }`,
        );
      }
    }
  }
  const messages = tree.messages;
  if (isObject(messages)) {
    for (const [key, value] of Object.entries(messages)) {
      if (
        typeof value === "number" &&
        (!Number.isSafeInteger(value) || value <= 0 ||
          (key === "replaybytes" && value < MIN_MESSAGE_REPLAY_BYTES))
      ) {
        errors.push(
          `messages.${key} (${envName(`messages.${key}`)}): ${
            key === "replaybytes"
              ? `expected safe integer >= ${MIN_MESSAGE_REPLAY_BYTES} bookkeeping bytes`
              : "expected positive safe integer"
          }`,
        );
      }
    }
  }
  for (
    const section of [
      "requests",
      "connection",
      "catalogs",
      "attachments",
      "images",
    ] as const
  ) {
    const values = tree[section];
    if (!isObject(values)) continue;
    for (const [key, value] of Object.entries(values)) {
      if (
        typeof value === "number" &&
        (!Number.isSafeInteger(value) || value <= 0)
      ) {
        errors.push(
          `${section}.${key} (${
            envName(`${section}.${key}`)
          }): expected positive safe integer`,
        );
      }
    }
  }
  if (isObject(tree.images) && Array.isArray(tree.images.roots)) {
    for (const value of tree.images.roots) {
      if (!imageRoot(value)) {
        errors.push(
          `images.roots (OTK_IMAGES_ROOTS): invalid root template ${
            JSON.stringify(value)
          }`,
        );
      }
    }
  }
  const connection = tree.connection;
  if (isObject(connection)) {
    if (Number(connection.retrymax) < Number(connection.retrybase)) {
      errors.push(
        "connection.retrymax (OTK_CONNECTION_RETRYMAX): must be >= connection.retrybase",
      );
    }
    if (Number(connection.silencems) <= Number(connection.pingms)) {
      errors.push(
        "connection.silencems (OTK_CONNECTION_SILENCEMS): must exceed connection.pingms",
      );
    }
  }
  const requests = tree.requests;
  if (isObject(requests)) {
    if (Number(requests.inputbytes) < Number(requests.maxpending)) {
      errors.push(
        "requests.inputbytes (OTK_REQUESTS_INPUTBYTES): must hold at least one byte per pending key",
      );
    }
    if (Number(requests.resultbytes) < Number(requests.resumebatch)) {
      errors.push(
        "requests.resultbytes (OTK_REQUESTS_RESULTBYTES): must hold at least one byte per resume item",
      );
    }
  }
  if (
    isObject(tree.harness) && typeof tree.harness.requestms === "number" &&
    tree.harness.requestms <= 0
  ) {
    errors.push(
      "harness.requestms (OTK_HARNESS_REQUESTMS): expected positive safe integer",
    );
  }
  if (
    isObject(tree.log) &&
    !["warn", "info", "debug"].includes(String(tree.log.level))
  ) {
    errors.push("log.level (OTK_LOG_LEVEL): expected warn, info or debug");
  }
  const hydration = tree.hydration;
  if (isObject(hydration)) {
    for (const key of ["recentSessionsPerProject", "tasksPageSize"] as const) {
      const value = hydration[key];
      if (typeof value === "number" && !isHydrationLimit(value)) {
        errors.push(
          `hydration.${key} (${
            envName(`hydration.${key}`)
          }): expected integer ${MIN_HYDRATION_LIMIT}..${MAX_HYDRATION_LIMIT}`,
        );
      }
    }
  }
  if (errors.length) throw new ConfigError(errors);
  return {
    config: tree as unknown as ServiceConfig,
    loaded,
    envOverridden: envOverridden.sort(),
  };
}
function statePath(
  cfg: ServiceConfig,
  env: Record<string, string>,
): string {
  return cfg.state.path ||
    join(
      env.XDG_STATE_HOME || join(env.HOME!, ".local/state"),
      "otk",
      String(cfg.server.port),
    );
}
export function config(sources: Omit<LoadSources, "authState">): ServiceConfig {
  const { env } = sources;
  const initial = loadServiceConfig(sources).config;
  const path = statePath(initial, env);
  const errors: string[] = [];
  const authState = read(
    join(path, "auth.toml"),
    false,
    errors,
  );
  if (errors.length) throw new ConfigError(errors);
  const result = loadServiceConfig({
    ...sources,
    authState: authState ?? undefined,
  });
  loadedConfigPaths.set(result.config, result.loaded.slice(1));
  result.config.state.path = path;
  const diagnostic = diagnosticsLog(result.config.log.level);
  if (result.config.harness.type === "opencode1") {
    diagnostic(
      "warn",
      'harness.type (OTK_HARNESS_TYPE): "opencode1" is deprecated; use "opencode-v1".',
    );
    result.config.harness.type = "opencode-v1";
  }
  for (const p of result.loaded) diagnostic("info", `config: loaded ${p}`);
  if (result.envOverridden.length) {
    diagnostic(
      "info",
      `config: env overrides ${result.envOverridden.join(", ")}`,
    );
  }
  return result.config;
}
