// SPDX-License-Identifier: LGPL-3.0-only
import { fromFileUrl, join } from "@std/path";
import {
  type Capabilities,
  ContentReplay,
  type Harness,
  type HarnessSink,
} from "@otk/harness";
import type { SessionMetadata } from "@otk/protocol";
import { startApplication } from "../../application.ts";
import { InstanceRegistry } from "../../core/instances.ts";
import { cfg } from "./config.ts";
import { resources } from "./resources.ts";
import { fixturePage } from "./message-pages.ts";

/** Pending request IDs a fixture scene serves through its capabilities. */
export interface FixtureRequests {
  permissions?: readonly string[];
  questions?: readonly string[];
  forms?: readonly string[];
}

/** External backend scenes publish both their payloads and native input keys:
 * a permission, question or form dock is admitted only when its ID is in fresh
 * session evidence. This is the one shape every fixture scene publishes.
 * Omitted kinds keep their current facts. Questions and forms use the split
 * inventories (which replace the legacy combined `inputs` keys); forms count
 * toward `attention.questions`, as the native adapters report them. */
export function fixtureRequestFacts(
  entry: Pick<SessionMetadata, "attention" | "activity">,
  requests: FixtureRequests,
): Pick<SessionMetadata, "attention" | "activity"> {
  const activity = { ...entry.activity };
  const attention = { ...entry.attention };
  const inventory = (keys: readonly string[]) => ({
    keys: [...keys],
    fresh: true,
  });
  if (requests.permissions) {
    activity.permissions = inventory(requests.permissions);
    attention.permissions = requests.permissions.length;
  }
  if (requests.questions || requests.forms) {
    const split = activity.questions !== undefined ||
      activity.forms !== undefined;
    const questions = requests.questions
      ? inventory(requests.questions)
      : (split ? activity.questions : activity.inputs) ?? inventory([]);
    const forms = requests.forms
      ? inventory(requests.forms)
      : activity.forms ?? inventory([]);
    activity.questions = questions;
    activity.forms = forms;
    attention.questions = questions.keys.length + forms.keys.length;
  }
  return { attention, activity };
}

/** Publish a core-backed scene's pending request IDs (see fixtureRequestFacts). */
export function publishFixtureRequests(
  app: Awaited<ReturnType<typeof startApplication>>,
  sessionID: string,
  requests: FixtureRequests,
): void {
  const entry = app.index.getMetadata(sessionID);
  if (!entry) throw new Error(`Missing fixture session: ${sessionID}`);
  app.index.upsertMetadata({
    ...entry,
    ...fixtureRequestFacts(entry, requests),
  });
}

/** Request IDs of pending payloads. */
export const requestIDs = (pending: readonly { id: string }[]): string[] =>
  pending.map(({ id }) => id);

/** Real core composition with caller-supplied optional backend capabilities. */
export async function coreBackendFixture(
  root: string,
  capabilities: Capabilities = {},
  identity = "tstv1-core",
  options:
    & Pick<
      NonNullable<Parameters<typeof startApplication>[3]>,
      "diagnostics" | "sources"
    >
    & Pick<Harness["core"], "snapshotMessages">
    & {
      emptyTranscript?: boolean;
      instances?: (backend: Harness) => InstanceRegistry;
      beforeStart?: (settings: ReturnType<typeof cfg>) => void;
    } = {},
) {
  const scope = resources();
  const settings = cfg();
  settings.auth.type = "none";
  settings.server.port = 0;
  settings.state.path = join(root, "state");
  const session = {
    id: identity,
    directory: root,
    projectID: "project",
    title: "Core-only backend",
    time: { created: 1, updated: 1 },
    archived: false,
  };
  const replay = new ContentReplay({
    ...settings.messages,
    nonce: () => crypto.randomUUID(),
    emit: (...args) => emit(...args),
  });
  const page = (messages: import("@otk/protocol").Message[], before?: string) =>
    fixturePage(identity, messages, before, session, replay.clock(identity));
  const {
    snapshotMessages,
    emptyTranscript,
    instances,
    beforeStart,
    ...applicationOptions
  } = options;
  let publisher: HarnessSink | undefined;
  const backend: Harness = {
    core: {
      kind: "external",
      version: "1",
      start(sink) {
        publisher = sink;
        sink.connection("connected");
        sink.indexReset([{
          id: session.id,
          directory: root,
          projectID: "project",
          title: session.title,
          timeCreated: 1,
          timeUpdated: 1,
          archived: false,
          status: "idle",
          attention: {
            permissions: 0,
            questions: 0,
            childPermissions: 0,
            childQuestions: 0,
          },
        }]);
        return Promise.resolve();
      },
      stop: () => Promise.resolve(),
      subscriptions() {},
      identities: (ids) =>
        Promise.resolve(
          ids.includes(identity) ? [{ id: identity, directory: root }] : [],
        ),
      getSession: () => Promise.resolve(session),
      createSession: () => Promise.resolve(session),
      listChildren: () => Promise.resolve([]),
      listSessions: (input) => {
        // These external-backend scenes publish their provider facts through the
        // shared fixture index. Demand must include later scenario additions.
        const values = app.index.catalog(input.directory).filter((entry) =>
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
      listMessages: () =>
        Promise.resolve(page(
          emptyTranscript ? [] : [{
            id: "message",
            sessionID: identity,
            role: "user",
            time: { created: 1 },
            parts: [{
              id: "text",
              kind: "text",
              synthetic: false,
              blocks: [{
                b: "paragraph",
                inline: [{ i: "text", text: "Core transcript" }],
              }],
            }],
          }],
        )),
      snapshotMessages,
    },
    capabilities,
  };
  beforeStart?.(settings);
  const app = await startApplication(
    settings,
    instances?.(backend) ?? InstanceRegistry.standalone(backend),
    fromFileUrl(new URL("../../web/dist/", import.meta.url)),
    applicationOptions,
  );
  const stop = app.stop.bind(app);
  const emit = app.connections.content.bind(app.connections);
  app.connections.content = (id, event, clock) => {
    if (clock) emit!(id, event, clock);
    else replay.publish(id, event);
  };
  app.stop = scope.defer("core backend application", stop);
  return {
    app,
    session,
    page,
    /** Publish native metadata synchronously through the fixture publisher. */
    publishSessions(...rows: SessionMetadata[]) {
      if (!publisher) {
        throw new Error("Missing fixture session publisher");
      }
      for (const row of rows) publisher.indexUpsert(row);
      for (const row of rows) {
        if (!app.index.getMetadata(row.id)) {
          throw new Error(`Unpublished fixture session: ${row.id}`);
        }
      }
      return Promise.resolve();
    },
    clock: (id = identity) => replay.clock(id),
    url: `http://127.0.0.1:${app.server.addr.port}`,
  };
}
