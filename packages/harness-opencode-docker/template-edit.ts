// SPDX-License-Identifier: LGPL-3.0-only
import { dirname, join } from "@std/path";
import { createHash } from "node:crypto";
import {
  type DockerEnvironment,
  protectedContainerPaths,
  validateContainerPaths,
} from "./config.ts";
import { removeFile } from "./registration.ts";
import {
  type ContainerPathField,
  containerPathFields,
  type ContainerTemplate,
  containerTemplateDirectory,
  parseTemplate,
  validateContainerTemplate,
} from "./template.ts";
import { SHIPPED_TEMPLATE } from "./templates.ts";

export interface ContainerPathEdit {
  readonly add?: readonly string[];
  readonly remove?: readonly string[];
}

export class TemplatePathEditError extends Error {
  constructor(
    readonly code:
      | "stale"
      | "unsafe-edit"
      | "invalid-path"
      | "shipped-template",
    message: string,
  ) {
    super(message);
  }
}

function unsafe(message: string): never {
  throw new TemplatePathEditError("unsafe-edit", message);
}

function lineEnd(source: string, offset: number): number {
  const end = source.indexOf("\n", offset);
  return end < 0 ? source.length : end + 1;
}

/** Skip a TOML string without interpreting its content. The pinned parser
 * remains the authority for escape sequences, values and grammar. */
function stringEnd(source: string, start: number): number {
  const quote = source[start];
  const block = source.startsWith(quote.repeat(3), start);
  for (let at = start + (block ? 3 : 1); at < source.length; at++) {
    if (quote === '"' && source[at] === "\\") {
      at++;
    } else if (!block && source[at] === quote) {
      return at + 1;
    } else if (block && source.startsWith(quote.repeat(3), at)) {
      at += 3;
      while (source[at] === quote) at++;
      return at;
    } else if (!block && source[at] === "\n") break;
  }
  return unsafe("Cannot safely locate the end of a TOML string");
}

function scanValue(source: string, start: number) {
  let end = start, depth = 0, comment = false;
  for (let at = start; at < source.length; at++) {
    const char = source[at];
    if (char === '"' || char === "'") {
      end = stringEnd(source, at);
      at = end - 1;
    } else if (char === "#") {
      if (!depth) break;
      comment = true;
      at = lineEnd(source, at) - 1;
    } else if (char === "\n" && !depth) break;
    else if (/\S/.test(char)) {
      if (char === "[" || char === "{") depth++;
      if (char === "]" || char === "}") depth--;
      end = at + 1;
    }
  }
  return { end, comment };
}

type Assignment = ReturnType<typeof scanValue> & {
  start: number;
  key: string;
  lineEnd: number;
};

function keyEnd(source: string, start: number, separator: "=" | "]") {
  let at = start;
  for (; at < source.length; at++) {
    if (source[at] === '"' || source[at] === "'") {
      at = stringEnd(source, at) - 1;
    } else if (source[at] === separator) return at;
    else if (source[at] === "\n" || source[at] === "#") break;
  }
  return unsafe("Cannot safely locate a TOML key");
}

function keyRoot(raw: string): string {
  return Object.keys(parseTemplate(`${raw} = true`) as object)[0];
}

function locateAssignment(source: string, field: ContainerPathField) {
  let match: Assignment | undefined;
  let firstTable: number | undefined;
  let lastPath: Assignment | undefined;
  let network: Assignment | undefined;
  const topKeys = new Set<string>();
  let line = 0;
  while (line < source.length) {
    let start = line;
    while (source[start] === " " || source[start] === "\t") start++;
    const char = source[start];
    if (char === "[") {
      firstTable ??= line;
      const key = source[start + 1] === "[" ? start + 2 : start + 1;
      if (keyRoot(source.slice(key, keyEnd(source, key, "]"))) === field) {
        unsafe(`Edit ${field} as a list before the first TOML table`);
      }
    } else if (char && !"#\r\n".includes(char)) {
      const equal = keyEnd(source, start, "=");
      const raw = source.slice(start, equal);
      const key = keyRoot(raw);
      let value = equal + 1;
      while (source[value] === " " || source[value] === "\t") value++;
      const position = scanValue(source, value);
      const assignment = {
        ...position,
        start,
        key,
        lineEnd: lineEnd(source, position.end),
      };
      if (key === field) {
        if (firstTable !== undefined) {
          unsafe(`Move ${field} before the first TOML table`);
        }
        if (match) unsafe(`Remove the duplicate ${field} assignment`);
        if (position.comment) unsafe(`Move comments outside the ${field} list`);
        match = assignment;
      }
      if (firstTable === undefined) {
        // A parser may collapse repeated keys. Detect repeated assignments
        // before selecting the replacement span.
        const parsed = JSON.stringify(parseTemplate(`${raw} = true`));
        if (topKeys.has(parsed)) unsafe("Remove duplicate TOML assignments");
        topKeys.add(parsed);
        if (containerPathFields.some((item) => item === key)) {
          lastPath = assignment;
        }
        if (key === "network") network = assignment;
      }
      line = assignment.lineEnd;
      continue;
    }
    line = lineEnd(source, start);
  }
  return {
    match,
    insert: (lastPath ?? network)?.lineEnd ?? firstTable ?? source.length,
  };
}

function existingPaths(
  source: string,
  match: Assignment | undefined,
): string[] {
  if (!match) return [];
  const value = parseTemplate(source.slice(match.start, match.end)) as Record<
    string,
    unknown
  >;
  const list = value[match.key];
  if (!Array.isArray(list) || list.some((entry) => typeof entry !== "string")) {
    unsafe(`${match.key}: edit this as a list of strings`);
  }
  return list as string[];
}

function changedPaths(
  paths: readonly string[],
  edit: ContainerPathEdit,
): string[] {
  const next = paths.filter((path) => !edit.remove?.includes(path));
  for (const add of edit.add ?? []) {
    if (next.includes(add)) {
      throw new TemplatePathEditError(
        "invalid-path",
        `Duplicate bind path: ${add}`,
      );
    }
    next.push(add);
  }
  return next;
}

export function editTemplatePaths(
  source: string,
  field: ContainerPathField,
  edit: ContainerPathEdit,
): string {
  try {
    parseTemplate(source);
    const { match, insert } = locateAssignment(source, field);
    const previous = existingPaths(source, match);
    const next = changedPaths(previous, edit);
    if (JSON.stringify(next) === JSON.stringify(previous)) return source;
    const assignment = `${field} = [${
      next.map((path) => JSON.stringify(path)).join(", ")
    }]`;
    if (match) {
      return source.slice(0, match.start) + assignment +
        source.slice(match.end);
    }
    const newline = source.includes("\r\n") ? "\r\n" : "\n";
    const before = source.slice(0, insert);
    return before + (before && !before.endsWith("\n") ? newline : "") +
      assignment + newline + source.slice(insert);
  } catch (error) {
    if (error instanceof TemplatePathEditError) throw error;
    return unsafe("Cannot safely edit this TOML file; check its syntax");
  }
}

function templatePath(name: string, env: DockerEnvironment): string {
  if (name === SHIPPED_TEMPLATE.name) {
    throw new TemplatePathEditError(
      "shipped-template",
      "Shipped template; add paths per container instead",
    );
  }
  if (!/^[a-z][a-z0-9-]*$/.test(name)) return unsafe("Invalid template name");
  return join(containerTemplateDirectory(env), `${name}.toml`);
}

function revisionOf(bytes: Uint8Array | string): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export async function readTemplateFile(name: string, env: DockerEnvironment) {
  const bytes = await Deno.readFile(templatePath(name, env));
  return templateFileContent(bytes);
}

function templateFileContent(bytes: Uint8Array) {
  return {
    source: new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
      bytes,
    ),
    revision: revisionOf(bytes),
  };
}

function guardTemplateWrite(path: string, expected: string) {
  try {
    const stat = Deno.lstatSync(path);
    if (stat.isSymlink) {
      return unsafe("Template is a link; edit the target file directly");
    }
    if (!stat.isFile) return unsafe("Template is not a regular file");
    const bytes = Deno.readFileSync(path);
    if (revisionOf(bytes) === expected) {
      return { bytes, mode: stat.mode! & 0o7777 };
    }
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound)) throw error;
  }
  throw new TemplatePathEditError(
    "stale",
    "Template changed on disk; review the updated paths and try again",
  );
}

async function validateTemplateEdit(
  source: string,
  name: string,
  env: DockerEnvironment,
  statePath: string,
): Promise<ContainerTemplate> {
  try {
    const template = validateContainerTemplate(parseTemplate(source), name);
    const home = env.HOME ?? "";
    await validateContainerPaths(
      template,
      home,
      protectedContainerPaths(home, env, statePath),
    );
    return template;
  } catch (error) {
    throw new TemplatePathEditError(
      "invalid-path",
      error instanceof Error ? error.message : "Cannot validate template paths",
    );
  }
}

export async function writeTemplatePaths(
  name: string,
  field: ContainerPathField,
  edit: ContainerPathEdit,
  expected: string,
  env: DockerEnvironment,
  statePath: string,
  beforeWrite?: (template: ContainerTemplate) => Promise<void>,
): Promise<{ revision: string }> {
  const path = templatePath(name, env);
  const { mode, bytes } = guardTemplateWrite(path, expected);
  const { source, revision } = templateFileContent(bytes);
  const next = editTemplatePaths(source, field, edit);
  const template = await validateTemplateEdit(next, name, env, statePath);
  await beforeWrite?.(template);
  if (next === source) {
    guardTemplateWrite(path, expected);
    return { revision };
  }
  const stage = await Deno.makeTempFile({
    dir: dirname(path),
    prefix: ".paths-",
  });
  try {
    await Deno.writeTextFile(stage, next);
    using file = await Deno.open(stage, { write: true });
    await Deno.chmod(stage, mode);
    await file.sync();
    // No async boundary separates the final compare from rename. Rename does
    // not follow a destination symlink even if replaced externally in between.
    guardTemplateWrite(path, expected);
    Deno.renameSync(stage, path);
    return { revision: revisionOf(next) };
  } finally {
    await removeFile(stage);
  }
}
