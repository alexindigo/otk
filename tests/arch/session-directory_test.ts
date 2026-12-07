// SPDX-License-Identifier: LGPL-3.0-only
// D85 for the Session Directory (plan decision 3): every session read goes
// through it. The sidecar's native session reads run only inside
// `SessionReads`; the browser reads message pages only from the transcript.
import { assertEquals } from "@std/assert";
import { productionSources } from "./analysis.ts";

const reads =
  "getSession|listMessages|snapshotMessages|identities|listSessions";

/** Native session reads that bypass `SessionReads`: a call on a harness core,
 * directly or through a local name bound to one. */
export function directNativeReads(text: string): string[] {
  const direct = new RegExp(
    `\\bharness\\s*\\.\\s*core\\s*\\??\\.\\s*(?:${reads})\\s*\\??\\.?\\s*\\(`,
    "g",
  );
  const found = [...text.matchAll(direct)].map((match) => match[0]);
  const names = new Set<string>();
  for (
    const match of text.matchAll(
      /\b(?:const|let)\s+(\w+)\s*=\s*[\w.?]*\bharness\s*\??\.\s*core\b/g,
    )
  ) names.add(match[1]);
  for (
    const match of text.matchAll(
      /\b(?:const|let)\s*\{([^}]*)\}\s*=\s*[\w.?]*\bharness\b(?!\s*\.)/g,
    )
  ) {
    for (const part of match[1].split(",")) {
      const [name, alias] = part.split(":").map((value) => value.trim());
      if (name === "core") names.add(alias || name);
    }
  }
  for (const name of names) {
    const call = new RegExp(
      `\\b${name}\\s*\\??\\.\\s*(?:${reads})\\s*\\??\\.?\\s*\\(`,
      "g",
    );
    found.push(...[...text.matchAll(call)].map((match) => match[0]));
  }
  return found;
}

/** Browser message-page reads. */
export function messagePageReads(text: string): string[] {
  return [
    ...text.matchAll(
      /\b(?:call|rpc|start|prepare|request)\s*\(\s*["'`]session\.messages["'`]/g,
    ),
  ].map((match) => match[0]);
}

Deno.test("D85 Directory checks recognize bypassing reads", () => {
  assertEquals(directNativeReads(`target.harness.core.getSession(id)`), [
    "harness.core.getSession(",
  ]);
  assertEquals(
    directNativeReads(
      `ctx.sessionTarget(id).harness.core\n  .identities([id])`,
    ),
    ["harness.core\n  .identities("],
  );
  assertEquals(
    directNativeReads(
      `const core = target.harness.core;\nawait core.snapshotMessages?.(id)`,
    ),
    ["core.snapshotMessages?.("],
  );
  assertEquals(
    directNativeReads(
      `const { core, capabilities } = target.harness;\ncore.listMessages(id)`,
    ),
    ["core.listMessages("],
  );
  // Effects and capability checks on a core are not reads.
  assertEquals(
    directNativeReads(
      `const core = target.harness.core;\ncore.prompt(id); if (core.snapshotMessages) {}`,
    ),
    [],
  );
  // The guarded view is the sanctioned route.
  assertEquals(
    directNativeReads(
      `const core = ctx.sessionReads.for(target);\ncore.getSession(id)`,
    ),
    [],
  );
  assertEquals(messagePageReads(`rpc.call("session.messages", p)`), [
    `call("session.messages"`,
  ]);
  assertEquals(messagePageReads(`kind === "session-messages"`), []);
});

Deno.test("D85: native session reads run only inside SessionReads", async () => {
  const offenders: string[] = [];
  for (const [file, text] of await productionSources()) {
    if (
      !/^(core|application\.ts)/.test(file) ||
      file === "core/index/session-reads.ts"
    ) continue;
    for (const read of directNativeReads(text)) {
      offenders.push(`${file}: ${read}`);
    }
  }
  assertEquals(offenders, []);
});

Deno.test("D85: the browser reads message pages only in the transcript owner", async () => {
  const offenders: string[] = [];
  for (const [file, text] of await productionSources()) {
    if (
      !/^(packages\/client|packages\/ui|web\/src)\//.test(file) ||
      file === "packages/client/transcript.ts"
    ) continue;
    for (const read of messagePageReads(text)) {
      offenders.push(`${file}: ${read}`);
    }
  }
  assertEquals(offenders, []);
});

/** Publishing into the notification hub. */
export function hubPublishes(text: string): string[] {
  return [
    ...text.matchAll(
      /\bnew\s+NotificationHub\b|\b\w*[hH]ub\s*\??\.\s*(?:publish|replace)\s*\(/g,
    ),
  ].map((match) => match[0]);
}

Deno.test("D85 Notice Center check recognizes hub publishers", () => {
  assertEquals(hubPublishes(`hub.publish(note)`), ["hub.publish("]);
  assertEquals(hubPublishes(`this.hub?.replace(a, b)`), ["hub?.replace("]);
  assertEquals(hubPublishes(`const h = new NotificationHub(p)`), [
    "new NotificationHub",
  ]);
  assertEquals(hubPublishes(`ctx.request?.publish?.(frame)`), []);
});

Deno.test("D85: only the Notice Center's module publishes notices", async () => {
  const offenders: string[] = [];
  for (const [file, text] of await productionSources()) {
    if (
      !/^(packages\/client|packages\/ui|web\/src)\//.test(file) ||
      file === "packages/ui/shell/notifications.ts" ||
      file === "packages/client/notifications.ts"
    ) continue;
    for (const call of hubPublishes(text)) offenders.push(`${file}: ${call}`);
  }
  assertEquals(offenders, []);
});
