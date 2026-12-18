// SPDX-License-Identifier: LGPL-3.0-only
import {
  dirname,
  isAbsolute,
  join,
  normalize,
  resolve,
  SEPARATOR,
} from "@std/path";
import { HarnessError } from "@otk/harness";
import { previewProjectDirectory, projectBaseTemplate } from "@otk/protocol";
import { validateKey } from "@otk/store";
import { ExecutionFailure } from "../requests/failures.ts";
export const MAX_NATIVE_PATH = 4096;
export function projectPath(path: string): string {
  validateKey(path, {
    maxLength: MAX_NATIVE_PATH,
    blank: false,
    invalid: () => new HarnessError("params", "Invalid project path"),
  });
  return resolve(
    path.startsWith("~/") ? join(Deno.env.get("HOME")!, path.slice(2)) : path,
  );
}
export function projectDirectoryParam(value: unknown): string {
  try {
    if (typeof value !== "string") {
      throw new HarnessError("params", "Expected directory string");
    }
    return projectPath(value);
  } catch (error) {
    throw new ExecutionFailure({
      code: "project.directory.invalid",
      field: "directory",
      retry: "new-intent",
      facts: {
        reason: "Enter a valid project directory path.",
        outcome: "rejected",
      },
    }, error);
  }
}
export function validateProjectName(value: unknown): string {
  if (
    typeof value === "string" && !/[\p{Cc}\\/{}*?]/u.test(value)
  ) {
    const name = value.trim();
    if (name && name !== "." && name !== "..") return name;
  }
  throw new ExecutionFailure({
    code: "project.name.invalid",
    field: "name",
    retry: "new-intent",
    facts: {
      reason: "Enter a valid project folder name.",
      outcome: "rejected",
    },
  });
}

export function resolveProjectDirectoryFromTemplates(
  name: string,
  templates: readonly string[],
): string {
  const template = projectBaseTemplate(templates);
  if (template) return projectPath(previewProjectDirectory(template, name));
  throw new ExecutionFailure({
    code: "project.template.missing",
    field: "name",
    retry: "new-intent",
    facts: {
      reason: "Set a path template with {project} in Settings.",
      outcome: "rejected",
    },
  });
}

export async function assertProjectDirectory(
  directory: string,
  stat: typeof Deno.stat = Deno.stat,
): Promise<void> {
  let info: Deno.FileInfo;
  try {
    info = await stat(directory);
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) {
      throw new ExecutionFailure({
        code: "project.directory.missing",
        field: "directory",
        retry: "new-intent",
        facts: {
          reason: "Directory does not exist.",
          outcome: "rejected",
        },
      }, error);
    }
    if (error instanceof Deno.errors.NotADirectory) {
      throw new ExecutionFailure({
        code: "project.directory.invalid",
        field: "directory",
        retry: "new-intent",
        facts: {
          reason: "Path is not a directory.",
          outcome: "rejected",
        },
      }, error);
    }
    if (error instanceof Deno.errors.PermissionDenied) {
      throw new ExecutionFailure({
        code: "project.directory.denied",
        field: "directory",
        retry: "new-intent",
        facts: {
          reason: "Permission denied reading that directory.",
          outcome: "rejected",
        },
      }, error);
    }
    throw error;
  }
  if (!info.isDirectory) {
    throw new ExecutionFailure({
      code: "project.directory.invalid",
      field: "directory",
      retry: "new-intent",
      facts: {
        reason: "Path is not a directory.",
        outcome: "rejected",
      },
    });
  }
}

export async function ensureProjectDirectory(
  directory: string,
  create: boolean,
  stat: typeof Deno.stat = Deno.stat,
  mkdir: typeof Deno.mkdir = Deno.mkdir,
): Promise<void> {
  try {
    return await assertProjectDirectory(directory, stat);
  } catch (error) {
    if (
      !create || !(error instanceof ExecutionFailure) ||
      error.failure.code !== "project.directory.missing"
    ) throw error;
  }
  try {
    await mkdir(directory, { recursive: true });
  } catch (error) {
    if (error instanceof Deno.errors.PermissionDenied) {
      throw new ExecutionFailure({
        code: "project.directory.denied",
        field: "directory",
        retry: "new-intent",
        facts: {
          reason: "Permission denied creating that directory.",
          outcome: "rejected",
        },
      }, error);
    }
    if (
      error instanceof Deno.errors.AlreadyExists ||
      error instanceof Deno.errors.NotADirectory
    ) return await assertProjectDirectory(directory, stat);
    throw error;
  }
}
export function pathTemplate(template: string): string {
  const path = projectPath(template);
  const parts = normalize(path).split(SEPARATOR);
  if (
    !isAbsolute(path) || parts.filter((p) => p === "{project}").length > 1 ||
    parts.some((p) => p !== "{project}" && /[{}*?]/.test(p))
  ) {
    throw new HarnessError(
      "params",
      "Use one {project} directory segment in a path template",
    );
  }
  return path;
}
/** Bounded template expansion, never a recursive walk of unrelated directories. */
export async function scanProjects(
  templates: readonly string[],
  signal?: AbortSignal,
): Promise<string[]> {
  signal?.throwIfAborted();
  const found = new Set<string>();
  for (const template of templates) {
    signal?.throwIfAborted();
    const path = pathTemplate(template),
      parts = path.split(SEPARATOR),
      wildcard = parts.indexOf("{project}");
    let candidates = [path];
    try {
      if (wildcard >= 0) {
        const parent = parts.slice(0, wildcard).join(SEPARATOR) || SEPARATOR;
        candidates = [];
        for await (const child of Deno.readDir(parent)) {
          signal?.throwIfAborted();
          if (child.isDirectory) {
            candidates.push(
              join(parent, child.name, ...parts.slice(wildcard + 1)),
            );
          }
        }
      }
      for (const candidate of candidates) {
        signal?.throwIfAborted();
        try {
          if (
            (await Deno.stat(candidate)).isDirectory &&
            !(await isWorktree(candidate))
          ) found.add(candidate);
        } catch (error) {
          if (!(error instanceof Deno.errors.NotFound)) throw error;
        }
      }
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
    }
  }
  return [...found].sort();
}

/** Git's linked-worktree metadata has commondir + a backlink, unlike submodules.
 * Read only these small files: no Git process or native backend instance. */
async function isWorktree(directory: string): Promise<boolean> {
  const dot = join(directory, ".git");
  try {
    if (!(await Deno.stat(dot)).isFile) return false;
    const match = /^gitdir:\s*(.+)\s*$/m.exec(await Deno.readTextFile(dot));
    if (!match) return false;
    const metadata = resolve(directory, match[1].trim());
    const common = (await Deno.readTextFile(join(metadata, "commondir")))
      .trim();
    const backlink = (await Deno.readTextFile(join(metadata, "gitdir"))).trim();
    return resolve(metadata, common) !== metadata &&
      resolve(dirname(join(metadata, "gitdir")), backlink) === dot;
  } catch (error) {
    if (
      error instanceof Deno.errors.NotFound ||
      error instanceof Deno.errors.NotADirectory
    ) return false;
    throw error;
  }
}
