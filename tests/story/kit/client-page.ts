// SPDX-License-Identifier: LGPL-3.0-only
/** One OTK page without a browser: the real client runtime on a manual
 * environment and the scripted host, bound the way the Solid shell binds it.
 * Reload it by closing it and opening another one on the same environment and
 * history, which hold what a browser tab keeps. */
import {
  type ClientRuntime,
  createClientRuntime,
  createDisclosures,
  createState,
} from "@otk/client";
import type { ManualEnvironment } from "../../support/manual-environment.ts";
import type { ManualHistory } from "../../support/manual-history.ts";
import type { FakeHost } from "./fake-host.ts";

export interface ClientPageOptions {
  environment: ManualEnvironment;
  host: FakeHost;
  history: ManualHistory;
}

export interface ClientPage {
  readonly client: ClientRuntime;
  /** Operation reports the page showed the user, in order. */
  readonly reports: readonly unknown[];
  /** Restore the tab's saved work, then start navigation and connections. */
  start(): Promise<void>;
  /** Unload: write the reload checkpoint, then release every owner. */
  close(): void;
}

export function clientPage(o: ClientPageOptions): ClientPage {
  const reports: unknown[] = [];
  const client = createClientRuntime(o.environment, {
    factory: createState,
    api: o.host.api,
    reportOperation: (report) => void reports.push(report),
    confirm: () => Promise.resolve(true),
    forkReplyTime: String,
    disclosures: () => createDisclosures({ factory: createState }),
    retireTranscriptScope: () => {},
    presence: () => ({ focused: true, visible: true }),
    reloadPage: () => {},
    exportCheckpoint: () => {},
    history: o.history,
    transport: o.host.boundaries(),
  });
  const { navigation, resources, session } = client;
  // The shell component owns these two bindings, not the runtime.
  const observePane = () => navigation.observePane(navigation.pane().session);
  const releases = [
    resources.observe({
      frame: (id, frame, accepted) => {
        if (accepted) session.receive(id, frame);
      },
      removed: session.removeServer,
    }),
    navigation.subscribe(observePane),
    session.subscribe(observePane),
  ];
  let closed = false;
  return {
    client,
    reports,
    async start() {
      await client.reload.ready;
      if (closed) return;
      navigation.start();
      client.sidecars.start();
    },
    close() {
      if (closed) return;
      closed = true;
      o.environment.exitPage();
      navigation.stop();
      client.revert.dispose();
      session.stop();
      resources.stop();
      for (const release of releases) release();
      client.dispose();
    },
  };
}
