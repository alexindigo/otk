// SPDX-License-Identifier: LGPL-3.0-only
import {
  type ClientSession,
  createSession as clientSession,
  type IndexChanges,
  type ModelCatalogConnection,
  type Selection,
  type SidecarConnection,
} from "@otk/client";
import type { IndexEntry } from "@otk/protocol";
import { solidState } from "./binding.ts";
import { createEffect } from "solid-js";
export function createSession(
  connection: (id: string) => SidecarConnection,
  entry: (sidecarId: string, id: string) => IndexEntry | undefined,
  catalogConnection?: (selection: Selection) => ModelCatalogConnection,
  changes?: (server: string) => IndexChanges | undefined,
  catalogs?: Parameters<typeof clientSession>[6],
  entities?: Parameters<typeof clientSession>[7],
  disclosures?: Parameters<typeof clientSession>[8],
  retireTranscriptScope?: Parameters<typeof clientSession>[9],
  reportOperation?: Parameters<typeof clientSession>[10],
  localCache?: Parameters<typeof clientSession>[11],
  onSessionOwner?: Parameters<typeof clientSession>[12],
  projectReleased?: Parameters<typeof clientSession>[13],
  retainEntry?: Parameters<typeof clientSession>[14],
): ClientSession {
  const session = clientSession(
    connection,
    entry,
    solidState,
    catalogConnection,
    undefined,
    changes,
    catalogs,
    entities,
    disclosures,
    retireTranscriptScope,
    reportOperation,
    localCache,
    onSessionOwner,
    projectReleased,
    retainEntry,
  );
  if (catalogConnection) {
    createEffect(() => {
      const selected = session.state.selection;
      return selected && catalogConnection(selected);
    }, () => session.models?.connect());
  }
  return session;
}
