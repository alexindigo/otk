// SPDX-License-Identifier: LGPL-3.0-only
import { parseJson } from "@otk/json";
import { decodeBase64, encodeBase64 } from "@std/encoding/base64";
import { isAbsolute } from "@std/path";
import { isSessionID, type TerminalTarget } from "@otk/protocol";
import type { ProcessInfo } from "./frames.ts";

export interface TerminalOwner {
  dir: string;
  session: string;
  target?: TerminalTarget;
  instance?: string;
}
export interface TerminalScope {
  directory: string;
  instance?: string;
}

/** Host shells are shared per checkout. Only the original Other profile
 * could launch an unqualified container shell; placement never inherits it. */
export function terminalInScope(
  owner: TerminalOwner | undefined,
  scope: TerminalScope,
): boolean {
  return owner?.dir === scope.directory &&
    (owner.target !== "container" ||
      (owner.instance ?? "other") === scope.instance);
}
function valid(value: unknown): value is TerminalOwner {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const owner = value as TerminalOwner;
  return typeof owner.dir === "string" && isAbsolute(owner.dir) &&
    !owner.dir.includes("\0") && typeof owner.session === "string" &&
    isSessionID(owner.session) &&
    (owner.instance === undefined ||
      typeof owner.instance === "string" && owner.instance.length > 0 &&
        (owner.target === "container" || owner.instance === "host")) &&
    (owner.target === undefined || owner.target === "container" ||
      owner.target === "host");
}
export function terminalGroup(owner: TerminalOwner): string {
  if (!valid(owner)) throw new Error("Invalid terminal ownership");
  return "otk1:" + encodeBase64(new TextEncoder().encode(JSON.stringify(owner)))
    .replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}
export function terminalOwner(group: string): TerminalOwner | undefined {
  if (!/^otk1:[A-Za-z0-9_-]+$/.test(group)) return;
  try {
    const encoded = group.slice(5).replaceAll("-", "+").replaceAll("_", "/");
    const value = parseJson(new TextDecoder("utf-8", { fatal: true }).decode(
      decodeBase64(encoded.padEnd(Math.ceil(encoded.length / 4) * 4, "=")),
    ));
    if (valid(value) && terminalGroup(value) === group) return value;
  } catch { /* Unknown and malformed daemon groups are not OTK terminals. */ }
}
/** The daemon exposes Linux comm, not process identity or a background-job list. */
export function terminalRunning(process: ProcessInfo): boolean {
  if (process.mode !== "pty" || process.lifecycle.status !== "running") {
    return false;
  }
  const foreground = process.pty?.foreground_process?.replace(/^-/, "");
  const program = process.command[0]?.split("/").at(-1)?.replace(/^-/, "");
  if (!foreground || !program) return false;
  const shell = new TextDecoder().decode(
    new TextEncoder().encode(program).slice(0, 15),
  );
  return foreground !== shell;
}
