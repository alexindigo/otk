// SPDX-License-Identifier: LGPL-3.0-only
import { basename, dirname, fromFileUrl, join, toFileUrl } from "@std/path";
import { parseJson } from "@otk/json";
import { encodeBase64 } from "@std/encoding/base64";
import type { PluginPanelSummary, PluginSkillSummary } from "@otk/protocol";
import { parse as parseYaml } from "yaml";
import {
  type PluginManifest,
  type PluginSource,
  validateManifest,
} from "./manifest.ts";

export interface CatalogPolicy {
  enabled: boolean;
  approvedDigest?: string;
}
export interface PluginEntry {
  source: PluginSource;
  id: string;
  directory: string;
  manifest?: PluginManifest;
  enabled: boolean;
  paused: boolean;
  overridesBuiltin: boolean;
  digest?: string;
  approvedDigest?: string;
  approvalExpired: boolean;
  error?: string;
  panels?: PluginPanelSummary[];
  skills?: PluginSkillSummary[];
}
export interface PluginInstallation {
  source: PluginSource;
  manifest: PluginManifest;
  readRoot: string;
  entry?: URL;
  digest: string;
  panels?: PluginPanelSummary[];
  skills?: PluginSkillSummary[];
  assets: ReadonlyMap<string, Uint8Array>;
}
interface FileSnapshot {
  path: string;
  bytes: Uint8Array;
}

/** Snapshot all bytes, not just imported modules. Never follow user symlinks. */
async function snapshotTree(root: string): Promise<FileSnapshot[]> {
  const files: FileSnapshot[] = [];
  async function walk(directory: string, prefix: string): Promise<void> {
    const stat = await Deno.lstat(directory);
    if (!stat.isDirectory || stat.isSymlink) {
      throw new TypeError("Invalid plugin directory");
    }
    for await (const entry of Deno.readDir(directory)) {
      const path = join(directory, entry.name);
      const relative = prefix + entry.name;
      const before = await Deno.lstat(path);
      if (before.isSymlink) {
        throw new TypeError("Plugin symlinks are forbidden");
      }
      if (before.isDirectory) await walk(path, relative + "/");
      else if (before.isFile) {
        const bytes = await Deno.readFile(path);
        const after = await Deno.lstat(path);
        if (
          !after.isFile || after.isSymlink || before.ino !== after.ino ||
          before.size !== after.size ||
          before.mtime?.getTime() !== after.mtime?.getTime()
        ) {
          throw new TypeError("Plugin changed during verification");
        }
        files.push({ path: relative, bytes });
      } else throw new TypeError("Plugin contains a non-regular file");
    }
  }
  await walk(root, "");
  return files.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
}
async function digestFiles(files: FileSnapshot[]): Promise<string> {
  // Length framing makes path/byte boundaries unambiguous, including empty files.
  const encoder = new TextEncoder();
  const chunks = files.flatMap((file) => [
    encoder.encode(
      `${encoder.encode(file.path).length}:${file.path}:${file.bytes.length}:`,
    ),
    file.bytes,
  ]);
  const bytes = new Uint8Array(
    chunks.reduce((sum, chunk) => sum + chunk.length, 0),
  );
  let at = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, at);
    at += chunk.length;
  }
  return [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))]
    .map((byte) => byte.toString(16).padStart(2, "0")).join("");
}
export async function pluginDigest(directory: string): Promise<string> {
  return await digestFiles(await snapshotTree(directory));
}
function snapshotManifest(files: FileSnapshot[], id: string): PluginManifest {
  const file = files.find((file) => file.path === "manifest.json");
  if (!file) throw new TypeError("Missing plugin manifest");
  const manifest = validateManifest(
    parseJson(new TextDecoder().decode(file.bytes)),
    id,
  );
  for (const kind of ["server", "client"] as const) {
    const path = manifest.runtime?.[kind];
    if (path !== undefined && !files.some((file) => file.path === path)) {
      throw new TypeError(`Missing plugin ${kind} module`);
    }
  }
  snapshotPanels(files, manifest);
  snapshotSkills(files, manifest);
  return manifest;
}
export function snapshotSkills(
  files: readonly { path: string; bytes: Uint8Array }[],
  manifest: PluginManifest,
): PluginSkillSummary[] | undefined {
  return manifest.skills?.map((skill) => {
    const prefix = `${skill.path}/`;
    const file = files.find((file) => file.path === `${prefix}SKILL.md`);
    if (!file || file.bytes.length > 64 * 1024) {
      throw new TypeError("Missing or oversized SKILL.md");
    }
    const markdown = new TextDecoder("utf-8", { fatal: true }).decode(
      file.bytes,
    );
    const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(markdown);
    if (!frontmatter) throw new TypeError("Skill requires YAML frontmatter");
    const metadata: unknown = parseYaml(frontmatter[1]);
    if (
      !metadata || typeof metadata !== "object" || Array.isArray(metadata) ||
      Reflect.get(metadata, "name") !== skill.name ||
      typeof Reflect.get(metadata, "description") !== "string"
    ) {
      throw new TypeError(
        "Skill frontmatter name and description are required",
      );
    }
    const description = String(Reflect.get(metadata, "description")).trim();
    if (!description || description.length > 512) {
      throw new TypeError("Invalid skill description");
    }
    return {
      ...skill,
      description,
      files: files.filter((f) => f.path.startsWith(prefix)).map((f) =>
        f.path.slice(prefix.length)
      ),
    };
  });
}
function snapshotPanels(
  files: FileSnapshot[],
  manifest: PluginManifest,
): PluginPanelSummary[] | undefined {
  return manifest.ui.panels?.map((panel) => {
    if (panel.styles && !files.some((file) => file.path === panel.styles)) {
      throw new TypeError("Missing panel stylesheet");
    }
    if (!panel.icon.endsWith(".svg")) return { ...panel };
    const file = files.find((file) => file.path === panel.icon);
    if (!file || file.bytes.length > 32 * 1024) {
      throw new TypeError("Missing or oversized panel icon");
    }
    new TextDecoder("utf-8", { fatal: true }).decode(file.bytes);
    return {
      ...panel,
      iconDataUri: `data:image/svg+xml;base64,${encodeBase64(file.bytes)}`,
    };
  });
}
function installationAssets(
  files: FileSnapshot[],
): ReadonlyMap<string, Uint8Array> {
  return new Map(files.map((file) => [file.path, file.bytes]));
}
async function removeStage(directory: string): Promise<void> {
  try {
    await Deno.remove(directory, { recursive: true });
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound)) throw error;
  }
}
/** Staging uses captured bytes, never copies from paths after digest approval. */
async function stageFiles(
  statePath: string,
  id: string,
  digest: string,
  files: FileSnapshot[],
): Promise<string> {
  const parent = join(statePath, "plugin-staging", id);
  const target = join(parent, digest);
  await Deno.mkdir(parent, { recursive: true });
  try {
    if (await pluginDigest(target) !== digest) {
      throw new TypeError("Staging digest mismatch");
    }
    return target;
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound)) throw error;
  }
  const temporary = await Deno.makeTempDir({ dir: parent, prefix: ".stage-" });
  try {
    for (const file of files) {
      const path = join(temporary, file.path);
      await Deno.mkdir(dirname(path), { recursive: true });
      await Deno.writeFile(path, file.bytes, { mode: 0o444, createNew: true });
    }
    await Deno.rename(temporary, target);
  } finally {
    await removeStage(temporary);
  }
  return target;
}
export async function prepareUserPlugin(
  directory: string,
  statePath: string,
  approvedDigest: string,
): Promise<PluginInstallation> {
  const files = await snapshotTree(directory);
  const id = basename(directory);
  const manifest = snapshotManifest(files, id);
  const digest = await digestFiles(files);
  if (digest !== approvedDigest) throw new TypeError("Plugin approval expired");
  const readRoot = await stageFiles(statePath, id, digest, files);
  return {
    source: "user",
    digest,
    manifest,
    readRoot,
    panels: snapshotPanels(files, manifest),
    skills: snapshotSkills(files, manifest),
    assets: installationAssets(files),
    entry: manifest.runtime?.server
      ? toFileUrl(join(readRoot, manifest.runtime.server))
      : undefined,
  };
}
export async function approveUserPlugin(
  directory: string,
  statePath: string,
): Promise<{ digest: string; installation: PluginInstallation }> {
  const files = await snapshotTree(directory);
  const manifest = snapshotManifest(files, basename(directory));
  const digest = await digestFiles(files);
  const readRoot = await stageFiles(statePath, manifest.id, digest, files);
  return {
    digest,
    installation: {
      source: "user",
      digest,
      manifest,
      readRoot,
      panels: snapshotPanels(files, manifest),
      skills: snapshotSkills(files, manifest),
      assets: installationAssets(files),
      entry: manifest.runtime?.server
        ? toFileUrl(join(readRoot, manifest.runtime.server))
        : undefined,
    },
  };
}
export class PluginCatalog {
  readonly builtinRoot: string;
  constructor(
    readonly statePath: string,
    builtinRoot = fromFileUrl(new URL("../../plugins/", import.meta.url)),
  ) {
    this.builtinRoot = builtinRoot;
  }

  async discover(
    policy: (source: PluginSource, id: string) => CatalogPolicy | undefined =
      () => undefined,
  ): Promise<PluginEntry[]> {
    const result: PluginEntry[] = [];
    for (const source of ["builtin", "user"] as const) {
      const root = source === "builtin"
        ? this.builtinRoot
        : join(this.statePath, "plugins");
      let entries: Deno.DirEntry[];
      try {
        entries = await Array.fromAsync(Deno.readDir(root));
      } catch (error) {
        if (error instanceof Deno.errors.NotFound) continue;
        throw error;
      }
      for (
        const entry of entries.sort((a, b) => a.name.localeCompare(b.name))
      ) {
        if (!entry.isDirectory && !entry.isSymlink) continue;
        const saved = policy(source, entry.name);
        const item: PluginEntry = {
          source,
          id: entry.name,
          directory: join(root, entry.name),
          enabled: saved?.enabled ?? source === "builtin",
          paused: false,
          overridesBuiltin: false,
          approvedDigest: saved?.approvedDigest,
          approvalExpired: false,
        };
        try {
          const files = await snapshotTree(item.directory);
          item.manifest = snapshotManifest(files, entry.name);
          item.panels = snapshotPanels(files, item.manifest);
          item.skills = snapshotSkills(files, item.manifest);
          item.digest = await digestFiles(files);
          if (source === "user") {
            item.approvalExpired = !!saved?.enabled &&
              saved.approvedDigest !== item.digest;
          }
        } catch {
          // Unvalidated IDs and plugin-controlled errors never become display identity.
          item.error = "Invalid plugin directory or manifest";
        }
        result.push(item);
      }
    }
    for (const item of result) {
      if (item.source === "user") {
        item.overridesBuiltin = result.some((other) =>
          other.source === "builtin" && other.id === item.id
        );
      } else {
        item.paused = result.some((other) =>
          other.source === "user" && other.id === item.id &&
          other.enabled && !other.error && !other.approvalExpired &&
          !!other.approvedDigest
        );
      }
    }
    return result;
  }
  async prepare(entry: PluginEntry): Promise<PluginInstallation> {
    if (!entry.enabled || entry.paused || entry.error) {
      throw new TypeError("Plugin is not enabled");
    }
    if (entry.source === "user") {
      if (!entry.approvedDigest) {
        throw new TypeError("User plugin needs approval");
      }
      return await prepareUserPlugin(
        entry.directory,
        this.statePath,
        entry.approvedDigest,
      );
    }
    const files = await snapshotTree(entry.directory);
    const manifest = snapshotManifest(files, entry.id);
    return {
      source: "builtin",
      digest: await digestFiles(files),
      manifest,
      readRoot: entry.directory,
      panels: snapshotPanels(files, manifest),
      skills: snapshotSkills(files, manifest),
      assets: installationAssets(files),
      entry: manifest.runtime?.server
        ? toFileUrl(join(entry.directory, manifest.runtime.server))
        : undefined,
    };
  }
}
