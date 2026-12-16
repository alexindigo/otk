// SPDX-License-Identifier: LGPL-3.0-only
import type { Client } from "./client.ts";
import type { Directory } from "./directory.ts";
import type { DirectoryCatalogs } from "./catalogs.ts";
export interface NativeResource {
  name: string;
  description?: string;
  mimeType?: string;
  uri: string;
  client: string;
}
export function mapResources(resources: Record<string, NativeResource>) {
  return Object.values(resources).map((resource) => ({
    name: resource.name,
    description: resource.description,
    mime: resource.mimeType || "text/plain",
    uri: resource.uri,
    server: resource.client,
  }));
}
export function resources(
  client: Client,
  directory: Directory,
  catalogs?: DirectoryCatalogs,
) {
  return {
    async listResources(sessionID: string, signal?: AbortSignal) {
      if (catalogs) {
        return await catalogs.get(
          await directory.resolve(sessionID, signal),
          "resources",
          signal,
        );
      }
      const resources = await client.json<Record<string, NativeResource>>(
        "/experimental/resource",
        {
          lane: "interactive",
          query: { directory: await directory.resolve(sessionID, signal) },
          signal,
        },
      );
      return mapResources(resources);
    },
  };
}
