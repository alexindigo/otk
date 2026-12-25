// SPDX-License-Identifier: LGPL-3.0-only
import type { HarnessInstance } from "@otk/protocol";
import type { ServiceConfig } from "../../core/mod.ts";
import { type ContainerAdapterRegistration, start } from "../../main.ts";
import { resources } from "./resources.ts";
import { WsClient } from "./ws-client.ts";

/** A client whose requests may wait longer, such as for a first download. */
class PatientClient extends WsClient {
  constructor(url: string, readonly patience: number) {
    super(url);
  }
  override wait(
    predicate: Parameters<WsClient["wait"]>[0],
    timeout = this.patience,
  ) {
    return super.wait(predicate, timeout);
  }
}

/** Run the production composition in this process with extra adapters. */
export async function bootContainerAdapters(
  settings: ServiceConfig,
  extraContainerAdapters: readonly ContainerAdapterRegistration[],
  directory?: string,
  patience = 30_000,
) {
  const app = await start(
    settings,
    undefined,
    undefined,
    undefined,
    undefined,
    { extraContainerAdapters },
  );
  const stop = resources().defer("container adapters", () => app.stop());
  const client = new PatientClient(
    `http://127.0.0.1:${app.server.addr.port}`,
    patience,
  );
  const close = resources().defer("container client", () => client.close());
  await client.connect(directory);
  return {
    client,
    async stop() {
      await close();
      await stop();
    },
    /** Published adapters without the host: full rosters plus row updates. */
    adapters(): readonly HarnessInstance[] {
      const rows = new Map<string, HarnessInstance>();
      let host: string | undefined;
      for (const frame of client.frames) {
        if (frame.t !== "welcome" && frame.t !== "harness") continue;
        if (frame.roster) {
          host = frame.roster.default;
          rows.clear();
          for (const row of frame.roster.instances) rows.set(row.id, row);
        } else if (frame.t === "harness" && frame.target) {
          rows.set(frame.target.id, frame.target);
        }
      }
      return [...rows.values()].filter(({ id }) => id !== host);
    },
  };
}
