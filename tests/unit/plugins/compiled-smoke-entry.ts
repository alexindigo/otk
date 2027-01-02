// SPDX-License-Identifier: LGPL-3.0-only
import { fromFileUrl, join } from "@std/path";
import {
  approveUserPlugin,
  PluginCatalog,
} from "../../../core/plugins/catalog.ts";
import { PluginHost } from "../../../core/plugins/host.ts";
import manifest from "./fixtures/compiled-smoke/manifest.json" with {
  type: "json",
};
import { activate } from "./fixtures/compiled-smoke/service.js";
import type { SessionRecord, StopDecision } from "../../../core/plugins/rpc.ts";

async function builtinSmoke(state: string): Promise<void> {
  const catalog = new PluginCatalog(state);
  const ready = Promise.withResolvers<void>();
  const timer = setTimeout(
    () => ready.reject(new Error("Built-in babysitter startup deadline")),
    15_000,
  );
  let stored: SessionRecord | null = null;
  let text: string | undefined, lastPingAt: number | undefined;
  const host = new PluginHost({
    catalog,
    changed(status) {
      if (status.status === "ready") ready.resolve();
      if (status.status === "failed" || status.status === "degraded") {
        ready.reject(new Error(status.lastError));
      }
    },
    rpc(operation, args, authority) {
      if (!authority.current() || authority.pluginId !== "session-babysitter") {
        throw new Error("Unexpected built-in authority");
      }
      if (operation === "sessionData.get") return stored;
      if (operation === "sessionData.set") {
        stored = { value: args[1], revision: (stored?.revision ?? 0) + 1 };
        return { ok: true, revision: stored.revision };
      }
      if (operation === "actions.commitStopDecision") {
        const decision = args[0] as StopDecision;
        if (decision.expectedRevision !== stored?.revision) {
          throw new Error("Built-in state CAS mismatch");
        }
        text = decision.prompt?.text;
        stored = { value: decision.statePatch, revision: stored.revision + 1 };
        return { ok: true, revision: stored.revision, messageID: "msg_probe" };
      }
      if (operation === "controls.setTooltipMeta") {
        lastPingAt = (args[2] as { lastPingAt?: number } | null)?.lastPingAt;
        return;
      }
      throw new Error("Unexpected built-in RPC");
    },
  });
  try {
    const entry = (await catalog.discover()).find((entry) =>
      entry.source === "builtin" && entry.id === "session-babysitter"
    );
    if (!entry || entry.error) throw new Error("Missing built-in babysitter");
    await host.start(entry);
    await ready.promise;
    await host.dispatch("builtin", entry.id, "control.changed", {
      controlID: "babysit",
      sessionID: "smoke",
      on: true,
      controlRevision: 1,
      baselineTerminal: 10,
      at: 100,
    }, "smoke");
    await host.dispatch("builtin", entry.id, "session.settled", {
      sessionID: "smoke",
      terminal: 11,
      outcome: "succeeded",
      at: 200,
      occurrenceToken: "smoke",
      controlOn: true,
      controlRevision: 1,
      baselineTerminal: 10,
    }, "smoke");
    if (
      text !==
        "Are you sure it's time to stop? Should we be working on something instead of completely stopping?"
    ) throw new Error("Built-in did not ping");
    await host.dispatch("builtin", entry.id, "prompt.resolved", {
      sessionID: "smoke",
      terminal: 11,
      occurrenceKey: "babysit:11",
      state: "delivered",
      at: 300,
    }, "smoke");
    if (lastPingAt !== 300) throw new Error("Built-in did not promote tooltip");
    console.log(
      JSON.stringify({
        builtinBabysitter: "pinged-and-promoted",
        cwd: Deno.cwd(),
      }),
    );
  } finally {
    clearTimeout(timer);
    await host.close();
  }
}

async function approvedUserSmoke(state: string): Promise<void> {
  const directory = join(state, "plugins", "approved-user");
  await Deno.mkdir(directory, { recursive: true });
  await Deno.writeTextFile(
    join(directory, "manifest.json"),
    JSON.stringify({
      manifestVersion: 1,
      id: "approved-user",
      name: "Approved user",
      version: "1",
      runtime: { server: "service.js" },
    }),
  );
  await Deno.writeTextFile(
    join(directory, "service.js"),
    'export async function activate(ctx) { await ctx.sessionData.set("smoke", { approved: true }); }',
  );
  const { digest } = await approveUserPlugin(directory, state);
  const catalog = new PluginCatalog(state, join(state, "no-builtins"));
  const ready = Promise.withResolvers<void>();
  const timer = setTimeout(
    () => ready.reject(new Error("Approved user startup deadline")),
    15_000,
  );
  let observed = false;
  const host = new PluginHost({
    catalog,
    changed(status) {
      if (status.status === "ready") ready.resolve();
      if (status.status === "failed" || status.status === "degraded") {
        ready.reject(new Error(status.lastError));
      }
    },
    rpc(operation, args, authority) {
      if (
        operation !== "sessionData.set" || authority.source !== "user" ||
        authority.pluginId !== "approved-user" || !authority.current() ||
        (args[1] as { approved?: boolean })?.approved !== true
      ) throw new Error("Unexpected user activation");
      observed = true;
      return { ok: true, revision: 1 };
    },
  });
  try {
    const entry = (await catalog.discover(() => ({
      enabled: true,
      approvedDigest: digest,
    })))[0];
    if (!entry || entry.error || entry.approvalExpired) {
      throw new Error("Approved user unavailable");
    }
    await host.start(entry);
    await ready.promise;
    if (!observed) throw new Error("No approved user Worker result");
    console.log(JSON.stringify({ approvedUserPlugin: "activated", digest }));
  } finally {
    clearTimeout(timer);
    await host.close();
  }
}

async function markdownSmoke(state: string): Promise<void> {
  const catalog = new PluginCatalog(state),
    ready = Promise.withResolvers<void>();
  const host = new PluginHost({
    catalog,
    rpc: () => {
      throw new Error("Unexpected Markdown RPC");
    },
    changed(status) {
      if (status.status === "ready") ready.resolve();
      if (status.status === "failed" || status.status === "degraded") {
        ready.reject(new Error(status.lastError));
      }
    },
  });
  try {
    const entry = (await catalog.discover()).find((entry) =>
      entry.id === "markdown-renderer"
    );
    if (!entry || entry.error) {
      throw new Error("Missing built-in Markdown renderer");
    }
    await host.start(entry);
    await ready.promise;
    const result = await host.request<{ html: string }>(
      "builtin",
      entry.id,
      "render",
      "markdown",
      {
        name: "compiled.md",
        text: "# Compiled Markdown\n\n- [x] task\n\n==highlight==\n",
      },
    );
    if (
      !result.html.includes(">Compiled Markdown</h1>") ||
      !result.html.includes('type="checkbox"') ||
      !result.html.includes("<mark>highlight</mark>")
    ) {
      throw new Error("Compiled Markdown did not render");
    }
    console.log(
      JSON.stringify({
        builtinMarkdown: "rendered-heading-task-highlight",
        cwd: Deno.cwd(),
      }),
    );
  } finally {
    await host.close();
  }
}

async function compiledSmoke(): Promise<void> {
  if (typeof activate !== "function" || manifest.id !== "compiled-smoke") {
    throw new Error("Missing embedded smoke fixture");
  }
  const tmp = Deno.env.get("TMPDIR");
  if (!tmp || tmp === "/tmp" || tmp.startsWith("/tmp/")) {
    throw new Error("Disk-backed TMPDIR required");
  }
  const state = await Deno.makeTempDir({
    dir: tmp,
    prefix: "compiled-plugin-",
  });
  let resolve!: () => void, reject!: (error: Error) => void;
  const ready = new Promise<void>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  const timer = setTimeout(
    () => reject(new Error("Embedded Worker startup deadline")),
    15_000,
  );
  const catalog = new PluginCatalog(
    state,
    fromFileUrl(new URL("./fixtures/", import.meta.url)),
  );
  let observed = false;
  const host = new PluginHost({
    catalog,
    changed(status) {
      if (status.status === "ready") resolve();
      if (status.status === "failed" || status.status === "degraded") {
        reject(new Error(status.lastError));
      }
    },
    rpc(operation, args, authority) {
      if (operation !== "sessionData.set" || !authority.current()) {
        throw new Error("Unexpected smoke RPC");
      }
      const value = args[1] as Record<string, boolean>;
      if (
        Object.keys(value).length !== 4 || !Object.values(value).every(Boolean)
      ) throw new Error("Worker permissions were not enforced");
      observed = true;
      return { ok: true, revision: 1 };
    },
  });
  try {
    const entry = (await catalog.discover()).find((entry) =>
      entry.id === "compiled-smoke"
    );
    if (!entry || entry.error) {
      throw new Error("Missing embedded fixture catalog");
    }
    await host.start(entry);
    await ready;
    if (!observed) throw new Error("No embedded Worker result");
    await builtinSmoke(state);
    await markdownSmoke(state);
    await approvedUserSmoke(state);
    console.log(
      JSON.stringify({
        embeddedWorker: "restricted",
        approvedUserPlugin: "activated",
      }),
    );
  } finally {
    clearTimeout(timer);
    await host.close();
    await Deno.remove(state, { recursive: true });
  }
}
if (import.meta.main) await compiledSmoke();
