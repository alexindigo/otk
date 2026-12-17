// SPDX-License-Identifier: LGPL-3.0-only
import { V2Client } from "./client.ts";
import { discoverV2 } from "./discovery.ts";
import { V2Shells } from "./shells.ts";
import { runBoundedConcurrency } from "./startup-chunks.ts";

/** Check an already running place without starting a persistent adapter. */
export async function readPlaceActivity(
  serviceFile: string,
  timeout: number,
  signal: AbortSignal,
): Promise<number> {
  const client = new V2Client(
    await discoverV2(serviceFile, signal),
    timeout,
    signal,
  );
  return await readActiveSessions(client, signal);
}

export async function readActiveSessions(
  client: V2Client,
  signal: AbortSignal,
): Promise<number> {
  const [active, locations] = await Promise.all([
    client.read((api) => api.session.active({ signal }), signal, "interactive"),
    client.read(
      (api) => api.debug.location.list({ signal }),
      signal,
      "interactive",
    ),
  ]);
  const sessions = new Set(Object.keys(active));
  const shells = await new V2Shells().snapshot(
    client,
    locations,
    signal,
    "interactive",
  );
  for (const shell of shells) sessions.add(shell.sessionID);
  await runBoundedConcurrency(locations, 8, async (location) => {
    const [permissions, forms] = await Promise.all([
      client.read(
        (api) => api.permission.request.list({ location }, { signal }),
        signal,
        "interactive",
      ),
      client.read(
        (api) => api.form.list({ location }, { signal }),
        signal,
        "interactive",
      ),
    ]);
    for (const row of [...permissions.data, ...forms.data]) {
      if (row.sessionID !== "global") sessions.add(row.sessionID);
    }
  }, signal);
  return sessions.size;
}
