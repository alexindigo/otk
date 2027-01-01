// SPDX-License-Identifier: LGPL-3.0-only
import { fromFileUrl } from "@std/path";
import { PluginCatalog } from "../../../core/plugins/catalog.ts";
import { PluginHost } from "../../../core/plugins/host.ts";
import { sandboxProbe } from "../../../core/plugins/sandbox-probe.ts";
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
    const probe = await sandboxProbe(state);
    if (probe.allowed !== (probe.positive && probe.denied)) {
      throw new Error("Dishonest probe result");
    }
    if (Deno.version.deno === "2.9.6" && probe.allowed) {
      throw new Error(
        "Expected external-import probe to fail closed on compiled Deno 2.9.6",
      );
    }
    if (!probe.allowed && !probe.reason) {
      throw new Error("Missing refusal reason");
    }
    console.log(
      JSON.stringify({ embeddedWorker: "restricted", externalProbe: probe }),
    );
  } finally {
    clearTimeout(timer);
    await host.close();
    await Deno.remove(state, { recursive: true });
  }
}
if (import.meta.main) await compiledSmoke();
