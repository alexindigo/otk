// SPDX-License-Identifier: LGPL-3.0-only
import type {
  Call,
  ContractFailure,
  SessionsCreateCapability,
} from "@otk/contract";
import { keyedNativeID } from "@otk/contract";
import { nativeEffect, type V2Client, V2MissingSession } from "./client.ts";
import { opencodeV2SessionID } from "./ids.ts";
import {
  type NativeSession,
  reportedSessionRead,
  session,
} from "./metadata.ts";

/** Use the native identifier shape without requiring a pre-dispatch reservation. */
function nativeCreateID(key: string): Promise<string> {
  return keyedNativeID("ses", "otk/session-create/v2", key);
}

async function findNative(
  client: V2Client,
  sessionID: string,
  signal: AbortSignal,
) {
  try {
    return await client.read(
      function get(api) {
        return api.session.get({ sessionID }, { signal });
      },
      signal,
      "interactive",
    );
  } catch (error) {
    if (error instanceof V2MissingSession) return undefined;
    throw error;
  }
}

export function sessionCreation(
  current: () => V2Client,
  observed: (raw: NativeSession, idempotencyKey: string) => void,
): Required<SessionsCreateCapability> {
  return {
    idempotency: "witness",
    async find({ idempotencyKey }, { signal }) {
      const nativeID = await nativeCreateID(idempotencyKey);
      const raw = await findNative(current(), nativeID, signal);
      return raw ? { session: reportedSessionRead(session(raw)) } : {};
    },
    async create({ workspace, title, parentID, idempotencyKey }, call: Call) {
      const { signal } = call;
      const directory = workspace.kind === "directory" && workspace.path;
      if (!directory) {
        throw {
          outcome: "rejected",
          code: "params",
          text: "A session directory is required.",
        } satisfies ContractFailure;
      }
      const parent = parentID === undefined
        ? undefined
        : opencodeV2SessionID.decode(parentID);
      const nativeID = await nativeCreateID(idempotencyKey);
      const client = current();
      const operation = nativeEffect(call);
      return await client.sequence(nativeID, async function createOnce() {
        const existing = await findNative(client, nativeID, signal);
        if (existing) {
          if (
            existing.location.directory !== directory ||
            existing.parentID !== parent
          ) {
            throw {
              outcome: "rejected",
              code: "params",
              text: "The creation key already belongs to another destination.",
            } satisfies ContractFailure;
          }
          return { session: reportedSessionRead(session(existing)) };
        }
        if (parent !== undefined) {
          const raw = await findNative(client, parent, signal);
          if (!raw) throw new V2MissingSession();
          if (raw.location.directory !== directory) {
            throw {
              outcome: "rejected",
              code: "params",
              text: "Child session directory must match its parent",
            } satisfies ContractFailure;
          }
        }
        const raw = await client.effect(function create(api) {
          return api.session.create({
            id: nativeID,
            ...(parent === undefined
              ? {
                location: { directory },
                metadata: { "otk.task-create": idempotencyKey },
              }
              : { parentID: parent }),
            ...(title === undefined ? {} : { title }),
          });
        }, operation);
        observed(raw, idempotencyKey);
        return { session: reportedSessionRead(session(raw)) };
      }, operation);
    },
  };
}
