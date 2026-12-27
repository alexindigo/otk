// SPDX-License-Identifier: LGPL-3.0-only
import type { Harness } from "@otk/harness";
import { diagnosticsLog } from "./diagnostics-log.ts";
import {
  OtkDb,
  Prefs,
  prefsMigrations,
  requestsMigrations,
  sessionOwnersMigrations,
} from "@otk/store";
import {
  type CoreServer,
  InstanceRegistry,
  prefsOptions,
  registerPrefs,
  registerPrompt,
  registerSessions,
  RpcRegistry,
  type ServiceConfig,
  startCore,
} from "./mod.ts";

/** Alternate application composition using a supplied backend and assets. */
export async function serveBackend(
  backend: Harness,
  cfg: ServiceConfig,
  staticRoot: string,
): Promise<CoreServer> {
  const diagnostic = diagnosticsLog(cfg.log.level);
  const store = new OtkDb(cfg.state.path, [
    prefsMigrations,
    requestsMigrations,
    sessionOwnersMigrations,
  ], { ...cfg.storage, diagnostic: (message) => diagnostic("info", message) });
  let handedOff = false;
  try {
    const prefs = new Prefs(store, prefsOptions),
      rpc = new RpcRegistry(backend, store);
    registerSessions(rpc, backend);
    registerPrompt(rpc, backend); // No prompt RPCs when this capability is absent.
    registerPrefs(rpc, backend, prefs);
    handedOff = true;
    return await startCore({
      cfg,
      instances: InstanceRegistry.standalone(backend),
      store,
      prefs,
      rpc,
      staticRoot,
    });
  } catch (error) {
    if (!handedOff) await store.close();
    throw error;
  }
}
