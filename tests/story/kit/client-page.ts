// SPDX-License-Identifier: LGPL-3.0-only
/** One OTK page without a browser: the real client runtime on a manual
 * environment and the scripted host, started and stopped the way the Solid
 * shell does. Reload it by closing it and opening another one on the same
 * environment and history, which hold what a browser tab keeps. */
import {
  type ClientRuntime,
  createClientRuntime,
  createDisclosures,
  createState,
} from "@otk/client";
import type { ManualEnvironment } from "../../support/manual-environment.ts";
import type { ManualHistory } from "../../support/manual-history.ts";
import { fixtureRequestPolicy } from "../../support/request-wire.ts";
import { type FakeHost, network } from "./fake-host.ts";

export interface ClientPageOptions {
  environment: ManualEnvironment;
  host: FakeHost;
  history: ManualHistory;
  /** Whether the user is at the page; always, unless the story says. */
  presence?: ManualPresence;
  /** Servers the page uses besides the one that served it. */
  others?: readonly FakeHost[];
  /** The OTK build that served the page. */
  build?: string;
}

/** The user leaves the page and comes back to it. */
export interface ManualPresence {
  readonly away: boolean;
  leave(): void;
  comeBack(): void;
  observe(listener: () => void): () => void;
}

export function manualPresence(): ManualPresence {
  const listeners = new Set<() => void>();
  let away = false;
  const move = (next: boolean) => {
    away = next;
    for (const listener of [...listeners]) listener();
  };
  return {
    get away() {
      return away;
    },
    leave: () => move(true),
    comeBack: () => move(false),
    observe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

export interface ClientPage {
  readonly client: ClientRuntime;
  /** Operation reports the page showed the user, in order. */
  readonly reports: readonly unknown[];
  /** How often the page asked the browser to reload it. */
  readonly reloads: number;
  /** Restore the tab's saved work, then start navigation and connections. */
  start(): Promise<void>;
  /** Unload: write the reload checkpoint, then release every owner. */
  close(): void;
}

export function clientPage(o: ClientPageOptions): ClientPage {
  const reports: unknown[] = [];
  let reloads = 0;
  const client = createClientRuntime(o.environment, {
    factory: createState,
    api: o.host.api,
    build: o.build,
    // The served page carries the policy, so it can retry before any reply.
    policy: fixtureRequestPolicy,
    reportOperation: (report) => void reports.push(report),
    confirm: () => Promise.resolve(true),
    forkReplyTime: String,
    disclosures: () => createDisclosures({ factory: createState }),
    retireTranscriptScope: () => {},
    presence: () => ({
      focused: !o.presence?.away,
      visible: !o.presence?.away,
    }),
    ...(o.presence ? { observePresence: o.presence.observe } : {}),
    reloadPage: () => void reloads++,
    exportCheckpoint: () => {},
    history: o.history,
    transport: network(o.host, ...o.others ?? []),
  });
  const { navigation, resources, session } = client;
  let closed = false;
  return {
    client,
    reports,
    get reloads() {
      return reloads;
    },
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
      client.dispose();
    },
  };
}
