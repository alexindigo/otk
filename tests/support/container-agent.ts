// SPDX-License-Identifier: LGPL-3.0-only
import type {
  Adapter,
  Context,
  EnvironmentView,
  SessionFact,
  SessionID,
} from "@otk/contract";
import type { ContainerAdapterRegistration } from "../../main.ts";

export interface ContainerAgentEvent {
  event: "start" | "stop";
  instance: string;
  place?: string;
  epoch?: number;
}

/** A second container adapter that only tests register. Its sessions outlive
 * one start of OTK, as a native store in the container would. */
export function containerAgent(kind = "fixture-agent") {
  const stores = new Map<string, Map<SessionID, SessionFact>>();
  const events: ContainerAgentEvent[] = [];

  async function probe({ facets }: EnvironmentView, context: Context) {
    const call = { signal: AbortSignal.timeout(30_000) };
    const { handle } = await facets.process!.run({ argv: ["true"] }, call);
    const outcome = await facets.process!.wait!({ handle }, call);
    if (outcome.code !== 0) context.log({ text: `${kind}: probe failed` });
    return outcome.code === 0;
  }

  function create(context: Context): Adapter {
    const instance = context.instanceID;
    const sessions = stores.get(instance) ?? new Map<SessionID, SessionFact>();
    stores.set(instance, sessions);
    let stream: string | undefined;
    function find(id: SessionID): SessionFact {
      const session = sessions.get(id);
      if (!session) {
        throw { outcome: "rejected", code: "session.not-found", text: id };
      }
      return session;
    }
    return {
      async start({ environment }) {
        if (!await probe(environment, context)) {
          throw {
            outcome: "unavailable",
            code: "dependency-missing",
            text: "The fixture cannot run a program here.",
          };
        }
        const { id: place, epoch } = environment;
        events.push({ event: "start", instance, place, epoch });
        ({ stream } = context.report.open({}));
        context.report.status({ state: "connected", runtimeVersion: "1" });
        context.report.projects({ stream, authority: "unknown" });
        context.report.sessions({
          stream,
          upsert: [...sessions.values()],
          bootstrapped: true,
        });
        return {};
      },
      stop() {
        events.push({ event: "stop", instance });
        if (stream) context.report.close({ stream });
        stream = undefined;
        return Promise.resolve({});
      },
      retire: () => Promise.resolve({}),
      sessions: {
        identities: ({ ids }) =>
          Promise.resolve({
            items: ids.flatMap((id) => sessions.get(id) ?? []),
          }),
        get: ({ id }) => Promise.resolve().then(() => ({ session: find(id) })),
        list: () => Promise.resolve({ items: [...sessions.values()] }),
        children: () => Promise.resolve({ items: [] }),
      },
      messages: { list: () => Promise.resolve({ items: [] }) },
      capabilities: {
        "sessions.create": {
          create({ workspace, title }) {
            const id = `fixv1-${crypto.randomUUID()}` as SessionID;
            const now = Date.now();
            const session = {
              id,
              workspace,
              title,
              created: now,
              updated: now,
            };
            sessions.set(id, session);
            return Promise.resolve({ session });
          },
        },
      },
    };
  }

  const registration: ContainerAdapterRegistration = {
    core: 1,
    kind,
    displayName: "Fixture Agent",
    description: "Runs only in tests.",
    sessionCodes: { mint: "fixv1", accept: ["fixv1"] },
    create,
  };
  return { registration, events };
}
