// SPDX-License-Identifier: LGPL-3.0-only
import type { Harness } from "@otk/harness";
import { diagnosticsLog } from "./diagnostics-log.ts";
import {
  Finishes,
  Frecency,
  Prefs,
  processStorage,
  requestReadProjections,
} from "@otk/store";
import { randomID } from "@otk/protocol";
import {
  type CoreServer,
  frecencyOptions,
  IndexStore,
  InstanceRegistry,
  prefsOptions,
  registerPrefs,
  registerPrompt,
  registerSessions,
  RpcRegistry,
  type ServiceConfig,
  startCore,
} from "./mod.ts";
import { DurableRequestRepository } from "./requests/durable-repository.ts";
import { DurableStorageRequests } from "./requests/storage.ts";
import { openApplicationDurableStore } from "./storage/durable-store.ts";
import { bindWorkerHistory } from "./storage/history-runtime.ts";
import { projectPreferenceAcks } from "./storage/preference-acks.ts";
import {
  sessionOwnershipReads,
  workerOwnership,
} from "./storage/ownership-runtime.ts";

/** Alternate application composition using a supplied backend and assets. */
export async function serveBackend(
  backend: Harness,
  cfg: ServiceConfig,
  staticRoot: string,
): Promise<CoreServer> {
  const diagnostic = diagnosticsLog(cfg.log.level);
  const layoutEpoch = randomID();
  let apply: ReturnType<typeof projectPreferenceAcks>;
  const writer = await openApplicationDurableStore({
    statePath: cfg.state.path,
    busyms: cfg.storage.busyms,
    layoutEpoch,
    reads(queries) {
      const prefs = new Prefs(queries, prefsOptions);
      apply = projectPreferenceAcks(
        { layoutEpoch },
        prefs,
        new Frecency(queries, frecencyOptions),
      );
      return {
        prefs,
        ownership: sessionOwnershipReads(queries),
        finishes: new Finishes(queries),
        requests: requestReadProjections(queries),
      };
    },
    apply: (publication) => apply(publication),
  });
  try {
    const { prefs, finishes } = writer.read;
    const index = new IndexStore();
    const ownership = workerOwnership(writer, diagnostic);
    const releaseHistory = bindWorkerHistory(
      index,
      writer,
      ownership,
      finishes,
    );
    const rpc = new RpcRegistry(backend, undefined);
    registerSessions(rpc, backend);
    registerPrompt(rpc, backend); // No prompt RPCs when this capability is absent.
    registerPrefs(rpc, backend, prefs);
    return startCore({
      cfg,
      instances: InstanceRegistry.standalone(backend),
      index,
      diagnostic,
      durable: {
        ownership,
        availability: processStorage,
        receipts: new DurableStorageRequests(
          new DurableRequestRepository(writer),
        ),
        close() {
          releaseHistory();
          return writer.close();
        },
      },
      prefs,
      rpc,
      staticRoot,
    });
  } catch (error) {
    await writer.close();
    throw error;
  }
}
