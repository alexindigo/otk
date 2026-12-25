// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { test } from "../../../tests/support/resources.ts";
import {
  permissionEntry as entry,
  permissionHost,
} from "../../../tests/support/hosted-approvals.ts";
import { waitFor } from "../../../tests/support/wait-for.ts";
import { V2Client } from "../client.ts";
import { V2Pending } from "../pending.ts";

const tick = () => new Promise((resolve) => setTimeout(resolve, 10));

test("native permission 404 retires automatic reply through resync and snapshot replacement", async () => {
  const { db, store, index, attach } = await permissionHost();
  const root = "opcv2-ses_root", location = { directory: "/owned" };
  const request = {
    id: "per_gone",
    sessionID: "ses_root",
    action: "read",
    resources: ["file.ts"],
  };
  let posts = 0;
  const checked = Promise.withResolvers<void>();
  const absence = Promise.withResolvers<void>();
  const client = new V2Client(
    { endpoint: { url: "http://localhost:4000" }, pid: 1, version: "2.2.6" },
    1000,
    new AbortController().signal,
    async (input, init) => {
      const method = init?.method ??
        (input instanceof Request ? input.method : "GET");
      if (method !== "POST") {
        if (!posts) return Response.json({ data: [request] });
        checked.resolve();
        await absence.promise;
        return Response.json({ data: [] });
      }
      posts++;
      return Promise.resolve(
        Response.json({ message: "settled elsewhere" }, { status: 404 }),
      );
    },
  );
  const pending = new V2Pending(
    () => client,
    (id) => index.getMetadata(id),
    () => {},
  );
  const feature = attach(pending.permissions);
  try {
    pending.acceptPermission(location, request);
    store.setAuto(root, true);
    index.reset([entry(root)]);
    await checked.promise;
    assertEquals(pending.settled("permission", request.id), false);
    assertEquals(
      store.list([root], undefined, 100).some((row) =>
        row.outcome === "confirmed"
      ),
      false,
    );
    absence.resolve();
    await waitFor(
      async () =>
        (await pending.permissions.listPermissions(root)).length === 0,
      Boolean,
    );
    assertEquals(
      pending.settled("permission", request.id),
      false,
      "Inventory absence must not permanently tombstone in #settled (B1)",
    );
    assertEquals(posts, 1);
    assertEquals(store.list([root], undefined, 100).length, 1);
    pending.settle("permission", request.id, "ses_root");
    for (let n = 0; n < 4; n++) {
      pending.replacePermissions(location, [request]);
      pending.acceptPermission(location, request);
      feature.connection("reconnecting");
      index.reset([entry(root)]);
      feature.connection("connected");
      await tick();
    }
    assertEquals(await pending.permissions.listPermissions(root), []);
    assertEquals(posts, 1);
    assertEquals(store.list([root], undefined, 100).length, 1);
  } finally {
    absence.resolve();
    feature.close();
    db.close();
  }
});
