// SPDX-License-Identifier: LGPL-3.0-only
import {
  ContainerPathsStore,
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

/** Adopt only the programs feature, and close before serving opens storage. */
async function readStartupPrograms<T>(
  statePath: string,
  busyms: number,
  read: (queries: StoreQueries) => T,
): Promise<T> {
  const store = await openDurableStore({
    statePath,
    busyms,
    config: { layoutEpoch: randomID(), mode: "startup-program-policy" },
    reads: (queries) => () => read(queries),
  });
  try {
    return store.read();
  } finally {
    await store.close();
  }
}

export function readStartupProgramContainer(
  statePath: string,
  busyms: number,
  program: string,
) {
  return readStartupPrograms(
    statePath,
    busyms,
    (queries) => readProgramContainerSetting(queries, program),
  );
}

export function readStartupPathMaterializations(
  statePath: string,
  busyms: number,
  instances: readonly string[],
): Promise<ReadonlySet<string>> {
  return readStartupPrograms(statePath, busyms, (queries) => {
    const paths = new ContainerPathsStore(queries);
    return new Set(
      instances.filter((instance) => paths.isMaterialized(instance)),
    );
  });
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
