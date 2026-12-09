// SPDX-License-Identifier: LGPL-3.0-only
import {
  DurableStore,
  readProgramContainerSetting,
  type StoreQueries,
  type WriterPublication,
} from "@otk/store";
import { randomID } from "@otk/protocol";
import type {
  ApplicationWrite,
  ApplicationWriterConfig,
} from "./durable-commands.ts";
import type { SessionReferenceGeneration } from "../features/session-reference-commands.ts";

export function openApplicationDurableStore<Reads>(options: {
  statePath: string;
  busyms: number;
  layoutEpoch?: string;
  referenceAuthority?: SessionReferenceGeneration;
  reads: (queries: StoreQueries) => Reads;
  apply?: (publication: WriterPublication<ApplicationWrite>) => undefined;
}): Promise<DurableStore<ApplicationWrite, Reads, ApplicationWriterConfig>> {
  const { layoutEpoch = randomID(), referenceAuthority, ...store } = options;
  return openDurableStore({
    ...store,
    config: { layoutEpoch, mode: "application", referenceAuthority },
  });
}

/** The legacy Other fallback adopts only its feature, then joins shutdown
 * before the serving composition opens the database. */
export async function readStartupProgramContainer(
  statePath: string,
  busyms: number,
  program: string,
): Promise<ReturnType<typeof readProgramContainerSetting>> {
  const store = await openDurableStore({
    statePath,
    busyms,
    config: { layoutEpoch: randomID(), mode: "startup-program-policy" },
    reads: (queries) => () => readProgramContainerSetting(queries, program),
  });
  try {
    return store.read();
  } finally {
    await store.close();
  }
}

function openDurableStore<Reads>(store: {
  statePath: string;
  busyms: number;
  config: ApplicationWriterConfig;
  reads: (queries: StoreQueries) => Reads;
  apply?: (publication: WriterPublication<ApplicationWrite>) => undefined;
}): Promise<DurableStore<ApplicationWrite, Reads, ApplicationWriterConfig>> {
  return DurableStore.open({
    ...store,
    workerURL: new URL("./durable-worker.ts", import.meta.url),
  });
}
