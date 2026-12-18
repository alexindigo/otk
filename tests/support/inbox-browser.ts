// SPDX-License-Identifier: LGPL-3.0-only
import { fromFileUrl, join } from "@std/path";
import type { Capabilities, Harness, HarnessSink } from "@otk/harness";
import type { ContentSession, IndexEntry, Message } from "@otk/protocol";
import {
  OtkDb,
  permissionMigrations,
  programsMigrations,
  projectsMigrations,
  tasksMigrations,
} from "@otk/store";
import { startApplication } from "../../application.ts";
import { InstanceRegistry } from "../../core/instances.ts";
import { cfg } from "./config.ts";
import { resources } from "./resources.ts";
import { fixturePage } from "./message-pages.ts";
import { copyTree } from "./snapshots.ts";

type FixtureBackend = (owns?: (entry: IndexEntry) => boolean) => Harness;
type FixtureInitialize = (store: OtkDb, entries: IndexEntry[]) => void;
// Direct-writer compositions publish synchronously and have no join port.
type FixtureSink = HarnessSink & {
  joinPublication?(current: () => boolean): Promise<void>;
};

/** Seed the disposable fixture DB, never the application's writer. */
export async function seedInboxBrowserFixture(
  settings: ReturnType<typeof cfg>,
  initialize: FixtureInitialize,
  entries: IndexEntry[],
): Promise<void> {
  const store = new OtkDb(settings.state.path, [
    projectsMigrations,
    programsMigrations,
    tasksMigrations,
    permissionMigrations,
  ], settings.storage);
  try {
    await initialize(store, entries);
  } finally {
    store.close();
  }
}

/** Deterministic external backend through the real shipped core and inbox stores. */
export async function inboxBrowserFixture(
  root: string,
  origins: string[] = [],
  messages: Record<string, Message[]> = {},
  assets?: string,
  initialize?: FixtureInitialize,
  setup?: {
    capabilities: Capabilities;
    seed?(entries: IndexEntry[]): void;
    projectSeeds?(
      entries: IndexEntry[],
    ): Promise<readonly import("@otk/harness").ProjectSeed[]>;
    now(): number;
    environment?: Readonly<Record<string, string>>;
    auth?: Partial<ReturnType<typeof cfg>["auth"]>;
    port?: number;
    programContainers?:
      import("../../core/features/program-container-runtime.ts").ProgramContainerRuntime;
    instances?(backend: FixtureBackend): InstanceRegistry;
  },
) {
  const scope = resources();
  const names = ["otk", "atmosphera", "globnotes", "luch"],
    entries: IndexEntry[] = [];
  for (const [n, name] of names.entries()) {
    const directory = join(root, "projects", name);
    await Deno.mkdir(directory, { recursive: true });
    entries.push({
      id: `tstv1-${name}`,
      directory,
      projectID: name,
      title: ["Execution", "Approval", "Research", "Quiet session"][n],
      timeCreated: 1,
      timeUpdated: 1,
      archived: false,
      status: "idle",
      digest: { state: "digesting", revision: 0, turns: {} },
      attention: {
        permissions: 0,
        questions: 0,
        childPermissions: 0,
        childQuestions: 0,
      },
    });
  }
  entries.push({
    ...entries[2],
    id: "tstv1-other-finished",
    title: "Other session",
  });
  setup?.seed?.(entries);
  const projectSeeds = await setup?.projectSeeds?.(entries);
  const newSessionTemplate = entries[0];
  const publishers: { owns(entry: IndexEntry): boolean; sink: FixtureSink }[] =
    [];
  const publisher = (entry: IndexEntry | undefined) =>
    (publishers.length === 1
      ? publishers[0]
      : publishers.find(({ owns }) => entry && owns(entry)))!.sink;
  const content = (entry: IndexEntry): ContentSession => ({
    id: entry.id,
    directory: entry.directory,
    projectID: entry.projectID,
    title: entry.title,
    ...(entry.parentID ? { parentID: entry.parentID } : {}),
    archived: false,
    time: { created: entry.timeCreated, updated: entry.timeUpdated },
  });
  // This external harness simulates positive native work/input/terminal facts
  // on every insertion path. Status and attention counts are scenario controls,
  // not application supervision inputs; explicit activity wins.
  const evidence = (
    entry: IndexEntry,
    previous?: IndexEntry,
    requests?: { permissions: string[]; inputs: string[] },
  ): IndexEntry["activity"] => ({
    terminal: entry.status === "idle" && previous?.activity?.work?.keys.length
      ? (setup?.now() ?? Date.now())
      : previous?.activity?.terminal,
    terminalOrigin:
      entry.status === "idle" && previous?.activity?.work?.keys.length
        ? "live"
        : previous?.activity?.terminalOrigin,
    work: {
      keys: entry.status === "idle" ? [] : [`fixture-run:${entry.id}`],
      fresh: true,
    },
    inputs: {
      keys: requests?.inputs ?? Array.from(
        { length: entry.attention.questions },
        (_, n) => `question:${entry.id}:${n}`,
      ),
      fresh: true,
    },
    permissions: {
      keys: requests?.permissions ?? Array.from(
        { length: entry.attention.permissions },
        (_, n) => `permission:${entry.id}:${n}`,
      ),
      fresh: true,
    },
  });
  const update = (
    id: string,
    patch: Partial<IndexEntry>,
    requests?: { permissions: string[]; inputs: string[] },
  ) => {
    const at = entries.findIndex((e) => e.id === id), previous = entries[at];
    const entry: IndexEntry = {
      ...previous,
      ...patch,
      timeUpdated: previous.timeUpdated + 1,
    };
    if (requests) {
      entry.attention = {
        ...entry.attention,
        permissions: requests.permissions.length,
        questions: requests.inputs.length,
      };
    }
    entry.activity = patch.activity ?? evidence(entry, previous, requests);
    entries[at] = entry;
    publisher(entry).indexUpsert(entry);
  };
  const backend: FixtureBackend = (owns = () => true) => ({
    core: {
      kind: "external",
      version: "1",
      async start(value) {
        publishers.push({ owns, sink: value });
        value.connection("connected");
        value.indexReset(entries.filter(owns));
        if (projectSeeds) await value.projectSeeds?.(projectSeeds);
        return Promise.resolve();
      },
      stop: () => Promise.resolve(),
      subscriptions() {},
      identities: (ids) =>
        Promise.resolve(
          entries.filter((e) => owns(e) && ids.includes(e.id)).map((
            { id, directory, parentID },
          ) => ({ id, directory, parentID })),
        ),
      getSession: (id) =>
        Promise.resolve(content(entries.find((e) => owns(e) && e.id === id)!)),
      listChildren: (id) =>
        Promise.resolve(
          entries.filter((e) => owns(e) && e.parentID === id).map(content),
        ),
      listSessions: (input) => {
        const values = entries.filter((entry) =>
          owns(entry) &&
          (typeof input.parentID === "string" ||
            entry.directory === input.directory) &&
          (input.parentID === undefined ||
            (input.parentID === null
              ? !entry.parentID
              : entry.parentID === input.parentID)) &&
          (!input.query ||
            entry.title.toLowerCase().includes(input.query.toLowerCase()))
        )
          .sort((a, b) =>
            b.timeUpdated - a.timeUpdated || b.id.localeCompare(a.id)
          );
        const offset = input.before ? Number(input.before) : 0,
          limit = input.limit ?? 20;
        return Promise.resolve({
          items: values.slice(offset, offset + limit),
          older: offset + limit < values.length ? String(offset + limit) : null,
          generation: "fixture",
        });
      },
      listMessages: (id, opts) =>
        Promise.resolve(
          fixturePage(
            id,
            messages[id] ?? [{
              id: `${id.slice(6)}-message`,
              sessionID: id,
              role: "user",
              time: {
                created: setup
                  ? entries.find((entry) => entry.id === id)!.timeCreated
                  : 1,
              },
              parts: [{
                id: `${id.slice(6)}-text`,
                kind: "text",
                synthetic: false,
                blocks: [{
                  b: "paragraph",
                  inline: [{
                    i: "text",
                    text: `Transcript for ${id.slice(6)}`,
                  }],
                }],
              }],
            }],
            opts.before,
            content(entries.find((entry) => owns(entry) && entry.id === id)!),
          ),
        ),
      createSession(input) {
        const entry = {
          ...newSessionTemplate,
          id: `tstv1-${crypto.randomUUID()}`,
          directory: input.directory,
          title: input.title ?? "New session",
          parentID: input.parentID,
        };
        entries.push(entry);
        publisher(entry).indexUpsert(entry);
        return Promise.resolve(content(entry));
      },
    },
    capabilities: {
      prompt: {
        prompt: () => Promise.resolve(),
        abort: () => Promise.resolve(),
      },
      ...setup?.capabilities,
    },
  });
  const settings = cfg();
  settings.auth = { ...settings.auth, type: "none", ...setup?.auth };
  settings.server.port = setup?.port ?? 0;
  settings.server.origins = origins;
  settings.state.path = join(root, "state");
  let staticRoot = fromFileUrl(new URL("../../web/dist/", import.meta.url));
  if (assets !== undefined) {
    // Prepared consumer builds can be retired independently of a live
    // fixture. Keep its document and lazy assets together until it stops.
    staticRoot = await scope.tempDir("inbox-assets-");
    await copyTree(assets, staticRoot);
    if (!(await Deno.stat(join(staticRoot, "index.html"))).isFile) {
      throw new Error(`Expected a built consumer index in ${assets}`);
    }
  }
  const standalone = () => {
    const harness = backend();
    const id = "standalone", kind = harness.core.kind;
    return new InstanceRegistry(
      { id, kind, pluginNamespace: kind, upgradeOwner: id },
      harness,
    );
  };
  const instances = setup?.instances?.(backend) ?? standalone();
  // The instances factory can prepare fixture state used by initialize.
  if (initialize) await seedInboxBrowserFixture(settings, initialize, entries);
  const app = await startApplication(
    settings,
    instances,
    staticRoot,
    {
      environment: setup?.environment,
      programContainers: setup?.programContainers,
    },
  );
  const stop = app.stop.bind(app);
  app.stop = scope.defer("inbox application", stop);
  function enqueueAdd(entry: IndexEntry): FixtureSink {
    // A new native session has no earlier facts; copied activity is not its own.
    entry = { ...entry, activity: evidence(entry) };
    entries.push(entry);
    const sink = publisher(entry);
    sink.indexUpsert(entry);
    return sink;
  }
  return {
    app,
    entries,
    update,
    publish(
      sessionID: string,
      operation: Parameters<HarnessSink["content"]>[1],
    ) {
      publisher(entries.find((entry) => entry.id === sessionID)).content(
        sessionID,
        operation,
      );
    },
    add(entry: IndexEntry) {
      enqueueAdd(entry);
    },
    /** Add rows and join their owner's publication before consuming them. */
    async addPublished(...rows: IndexEntry[]): Promise<void> {
      for (const sink of new Set(rows.map(enqueueAdd))) {
        await sink.joinPublication?.(() => true);
      }
    },
    url: `http://127.0.0.1:${app.server.addr.port}`,
  };
}

/** Browser-only mocked clock; production has no clock/debug escape hatch. */
export const inboxClockScript =
  `(()=>{globalThis.inboxNow=Date.now();Date.now=()=>globalThis.inboxNow;const interval=globalThis.setInterval;globalThis.setInterval=(fn,delay,...args)=>{if(delay===30000)globalThis.inboxTick=fn;return interval(fn,delay,...args)}})()`;
