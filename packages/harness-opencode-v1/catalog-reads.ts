// SPDX-License-Identifier: LGPL-3.0-only
import type { DigestPort, ProviderReaders } from "@otk/harness";
import type { SkillOption } from "@otk/protocol";
import type { Client } from "./client.ts";
import { type Agent, mapAgents } from "./agents.ts";
import { mapCommands } from "./commands.ts";
import { readModelCatalog } from "./models.ts";
import { mapResources, type NativeResource } from "./resources.ts";
import { mapQuestion } from "./questions.ts";
import type { RawPermission, RawQuestion } from "./types.ts";
import { mapPermission } from "./map.ts";
import { opencodeV1SessionID as ids } from "./ids.ts";
import type { SessionMetadata } from "@otk/protocol";
import { readCatalogFiles } from "./catalog-files.ts";
import { NativeReadiness } from "./readiness.ts";
import { readProject, readRepository } from "./project-presentation.ts";

/** Native endpoint knowledge stays with the contributing feature. No retained worker catalog. */
export function catalogReaders(
  client: Client,
  admission: DigestPort["admission"],
  metadataAdmission = client.admission,
): ProviderReaders {
  const metadata = new NativeReadiness(client.wait, metadataAdmission);
  const modelAdmission = admission &&
    ((signal: AbortSignal) => admission(signal, "isolated"));
  return {
    "catalog.project": ({ directory }, signal) =>
      readProject(client, directory, signal),
    "catalog.repository": ({ directory }, signal) =>
      readRepository(client, directory, signal),
    "activity.status": async ({ directory }, signal) => {
      const statuses = await client.json<
        Record<
          string,
          {
            type: SessionMetadata["status"];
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
    "activity.permissions": async ({ directory }, signal) =>
      (await client.json<RawPermission[]>("/permission", {
        lane: "background",
        query: { directory },
        signal,
      })).map((request) => ({
        ...mapPermission(request, Date.now()),
        tool: request.tool ?? undefined,
      })),
    "catalog.agents": async ({ directory }, signal) => {
      const raw = await client.json<Agent[]>("/agent", {
        lane: "interactive",
        query: { directory },
        signal,
      });
      const value = mapAgents(raw);
      return value;
    },
    "catalog.commands": async ({ directory }, signal) =>
      mapCommands(
        await client.json("/command", {
          lane: "interactive",
          query: { directory },
          signal,
        }),
      ),
    "catalog.skills": async ({ directory }, signal) =>
      (await client.json<SkillOption[]>("/skill", {
        lane: "interactive",
        query: { directory },
        signal,
      })).map(({ name, description }) => ({ name, description })),
    "catalog.models": ({ directory }, signal) =>
      readModelCatalog(client, directory, signal, modelAdmission),
    "catalog.resources": async ({ directory }, signal) =>
      mapResources(
        await client.json<Record<string, NativeResource>>(
          "/experimental/resource",
          { lane: "interactive", query: { directory }, signal },
        ),
      ),
    "catalog.questions": async ({ directory }, signal) =>
      (await client.json<RawQuestion[]>("/question", {
        lane: "background",
        query: { directory },
        signal,
      })).map(mapQuestion),
    "catalog.files": ({ directory, path }, signal) =>
      readCatalogFiles(client, directory, path, signal, metadata),
  };
}
