// SPDX-License-Identifier: LGPL-3.0-only
import type { Harness } from "@otk/harness";
import { V2Catalogs } from "@otk/harness-opencode-v2-server";
import type { IndexEntry, Message, ModelCatalog } from "@otk/protocol";
import { ProgramStore } from "@otk/store";
import { ProgramContainerRuntime } from "../../core/features/program-container-runtime.ts";
import {
  InstanceRegistry,
  type InstanceRuntime,
} from "../../core/instances.ts";
import { cfg } from "./config.ts";
import { inboxBrowserFixture } from "./inbox-browser.ts";

function withModelCatalog(
  backend: Harness,
  model: { id: string; name: string },
): Harness {
  const settings = cfg();
  const catalog: ModelCatalog = {
    defaultState: "unknown",
    providers: [{
      id: "openai",
      name: "OpenAI",
      models: [{ ...model, variants: [], status: "active", free: false }],
    }],
  };
  const publisher = new V2Catalogs(
    () => {
      throw new Error("Helper scene has no native client");
    },
    async (id, signal) => (await backend.core.getSession(id, signal)).directory,
    settings.digest,
    { ...settings.catalogs, requestms: settings.harness.requestms },
    () => {},
  );
  const reader = publisher.standalone;
  reader.read = function fixtureRead(kind, _input, { signal }) {
    signal?.throwIfAborted();
    switch (kind) {
      case "catalog.models":
        return Promise.resolve(catalog);
      case "catalog.agents":
      case "catalog.commands":
      case "catalog.skills":
      case "catalog.resources":
      case "catalog.resourceTemplates":
      case "catalog.project":
      case "catalog.repository":
      case "catalog.config":
        return Promise.resolve([]);
      default:
        return Promise.reject(
          new Error(`Unexpected helper catalog read: ${kind}`),
        );
    }
  } as typeof reader.read;
  return {
    ...backend,
    catalogSnapshots: (snapshots) =>
      publisher.catalogs.bindSnapshots(snapshots),
    core: {
      ...backend.core,
      async stop() {
        await publisher.stop();
        await backend.core.stop();
      },
    },
    capabilities: {
      ...backend.capabilities,
      models: publisher.models,
      catalogs: {
        watch: (...args) => publisher.watch(...args),
        demand: (...args) => publisher.demand(...args),
        refresh: (...args) => publisher.refresh(...args),
      },
    },
  };
}

/** Only the helper-model scene opts in to this two-instance fixture. */
export function helperModelFixture(
  root: string,
  sessionID: string,
  messages: Record<string, Message[]>,
) {
  const devID = "p-0123456789abcdef0123";
  const template = "dev-agents", label = "Dev agents";
  const programContainers = new ProgramContainerRuntime(
    template,
    [{
      name: template,
      label,
      kind: "injected",
      opencode: "2.2.6",
      network: "host",
      mounts: [],
    }],
    undefined,
    () => Promise.reject(new Error("Helper scene uses a pre-existing profile")),
  );
  const ownsParent = (entry: IndexEntry) =>
    entry.id === sessionID || entry.parentID === sessionID;
  let dev: InstanceRuntime;
  return inboxBrowserFixture(root, [], messages, undefined, (store) => {
    const id = new ProgramStore(store).create(
      cfg().auth.username.toLowerCase() || "local",
      label,
    );
    programContainers.add({
      instance: dev,
      lifecycle: {
        startContainer: () => Promise.resolve(),
        stopContainer: () => Promise.resolve(),
      },
      scope: { kind: "program", id },
      generation: 1,
      template,
    });
    programContainers.publishStatus(devID, "running");
  }, {
    capabilities: {},
    now: Date.now,
    programContainers,
    instances(backend) {
      const host = withModelCatalog(backend((entry) => !ownsParent(entry)), {
        id: "gpt-6.2-sol",
        name: "GPT-6.2 Sol",
      });
      const instances = new InstanceRegistry(
        {
          id: "host",
          kind: host.core.kind,
          pluginNamespace: host.core.kind,
          upgradeOwner: "host",
        },
        host,
        undefined,
        true,
      );
      dev = instances.add(
        {
          id: devID,
          kind: "opencode-in-docker",
          pluginNamespace: host.core.kind,
          upgradeOwner: devID,
        },
        withModelCatalog(backend(ownsParent), {
          id: "gpt-5.4",
          name: "GPT-5.4",
        }),
      );
      return instances;
    },
  });
}
