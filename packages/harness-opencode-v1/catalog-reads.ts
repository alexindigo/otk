// SPDX-License-Identifier: LGPL-3.0-only
import type { DirectoryCatalogValues, Files } from "@otk/contract";
import type { NativeCatalogReaders } from "./native-reads.ts";
import type { Client } from "./client.ts";
import { type Agent, mapAgents } from "./agents.ts";
import { mapCommands } from "./commands.ts";
import { readModelCatalog } from "./models.ts";
import { mapResources, type NativeResource } from "./resources.ts";
import { mapQuestion } from "./questions.ts";
import type { RawPermission, RawQuestion } from "./types.ts";
import { mapPermission } from "./map.ts";
import { opencodeV1SessionID as ids } from "./ids.ts";
import type { NativeSessionMetadata } from "./session-metadata.ts";
import { readCatalogFiles } from "./catalog-files.ts";
import { type NativeReadAdmission, NativeReadiness } from "./readiness.ts";
import { readProject, readRepository } from "./project-presentation.ts";

interface CatalogLocation {
  directory: string;
}

/** Native endpoint knowledge stays with the contributing feature. No retained worker catalog. */
export function catalogReaders(
  client: Client,
  admission: NativeReadAdmission | undefined,
  metadataAdmission = client.admission,
  files?: Pick<Files, "ignored">,
): NativeCatalogReaders {
  const metadata = new NativeReadiness(client.wait, metadataAdmission);
  const modelAdmission = admission &&
    ((signal: AbortSignal) => admission(signal, "isolated"));
  return {
    "catalog.project": ({ directory }: CatalogLocation, signal: AbortSignal) =>
      readProject(client, directory, signal),
    "catalog.repository": (
      { directory }: CatalogLocation,
      signal: AbortSignal,
    ) => readRepository(client, directory, signal),
    "activity.status": async (
      { directory }: CatalogLocation,
      signal: AbortSignal,
    ) => {
      const statuses = await client.json<
        Record<
          string,
          {
            type: NativeSessionMetadata["status"];
            attempt?: number;
            message?: string;
            next?: number;
          }
        >
      >("/session/status", {
        lane: "background",
        query: { directory },
        signal,
      });
      return Object.entries(statuses).map(([id, status]) => ({
        id: ids.encode(id),
        status: status.type,
        ...(status.type === "retry"
          ? {
            retry: {
              attempt: status.attempt!,
              message: status.message!,
              next: status.next!,
            },
          }
          : {}),
      }));
    },
    "activity.permissions": async (
      { directory }: CatalogLocation,
      signal: AbortSignal,
    ) =>
      (await client.json<RawPermission[]>("/permission", {
        lane: "background",
        query: { directory },
        signal,
      })).map((request) => mapPermission(request, Date.now())),
    "catalog.agents": async (
      { directory }: CatalogLocation,
      signal: AbortSignal,
    ) => {
      const raw = await client.json<Agent[]>("/agent", {
        lane: "interactive",
        query: { directory },
        signal,
      });
      const value = mapAgents(raw);
      return value;
    },
    "catalog.commands": async (
      { directory }: CatalogLocation,
      signal: AbortSignal,
    ) =>
      mapCommands(
        await client.json("/command", {
          lane: "interactive",
          query: { directory },
          signal,
        }),
      ),
    "catalog.skills": async (
      { directory }: CatalogLocation,
      signal: AbortSignal,
    ) =>
      (await client.json<
        NonNullable<NonNullable<DirectoryCatalogValues["skills"]>["value"]>
      >("/skill", {
        lane: "interactive",
        query: { directory },
        signal,
      })).map(({ name, description }) => ({ name, description })),
    "catalog.models": ({ directory }: CatalogLocation, signal: AbortSignal) =>
      readModelCatalog(client, directory, signal, modelAdmission),
    "catalog.resources": async (
      { directory }: CatalogLocation,
      signal: AbortSignal,
    ) =>
      mapResources(
        await client.json<Record<string, NativeResource>>(
          "/experimental/resource",
          { lane: "interactive", query: { directory }, signal },
        ),
      ),
    "catalog.questions": async (
      { directory }: CatalogLocation,
      signal: AbortSignal,
    ) =>
      (await client.json<RawQuestion[]>("/question", {
        lane: "background",
        query: { directory },
        signal,
      })).map(mapQuestion),
    "catalog.files": (
      { directory, path }: CatalogLocation & { path: string },
      signal: AbortSignal,
    ) => readCatalogFiles(client, directory, path, signal, metadata, files),
  };
}
