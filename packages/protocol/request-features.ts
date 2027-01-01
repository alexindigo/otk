// SPDX-License-Identifier: LGPL-3.0-only
import { RequestMetadataRegistry } from "./request-metadata.ts";
import { coreRequestMetadata } from "./rpc.ts";
import { inboxRequestMetadata } from "./inbox.ts";
import { sessionActionsRequestMetadata } from "./capabilities/session-actions.ts";
import { sessionQueueRequestMetadata } from "./capabilities/session-queue.ts";
import { restoreRequestMetadata } from "./capabilities/restore.ts";
import { modelsRequestMetadata } from "./models.ts";
import { usageRequestMetadata } from "./usage.ts";
import { storageUsageRequestMetadata } from "./storage-usage.ts";
import { sourceRequestMetadata } from "./native-source.ts";
import { digestsRequestMetadata } from "./capabilities/digests.ts";
import { approvalsRequestMetadata } from "./approvals.ts";
import { layoutRequestMetadata } from "./preferences/layout.ts";
import { catalogRequestMetadata } from "./catalogs.ts";
import { projectEditRequestMetadata } from "./project-edit.ts";
import { providerRequestMetadata } from "./providers.ts";
import { terminalRequestMetadata } from "./terminals.ts";
import { localFileRequestMetadata } from "./local-files.ts";
import { ragRequestMetadata } from "./rag.ts";
import { targetsRequestMetadata } from "./targets.ts";
import { pluginsRequestMetadata } from "./plugins.ts";
/** Shipped composition; the registry itself imports no features. */
export function createRequestMetadata(): RequestMetadataRegistry {
  const registry = new RequestMetadataRegistry();
  for (
    const feature of [
      coreRequestMetadata,
      inboxRequestMetadata,
      sessionActionsRequestMetadata,
      sessionQueueRequestMetadata,
      restoreRequestMetadata,
      modelsRequestMetadata,
      usageRequestMetadata,
      storageUsageRequestMetadata,
      sourceRequestMetadata,
      digestsRequestMetadata,
      approvalsRequestMetadata,
      layoutRequestMetadata,
      catalogRequestMetadata,
      projectEditRequestMetadata,
      providerRequestMetadata,
      terminalRequestMetadata,
      localFileRequestMetadata,
      ragRequestMetadata,
      targetsRequestMetadata,
      pluginsRequestMetadata,
    ]
  ) {
    for (const [method, metadata] of Object.entries(feature)) {
      registry.register(method, metadata);
    }
  }
  return registry;
}
