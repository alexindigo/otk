// SPDX-License-Identifier: LGPL-3.0-only
import type { InstanceID } from "@otk/contract";
import { assertEquals } from "@std/assert";
import { hostContractAdapter } from "../../../core/reports/host.ts";
import { cfg } from "../../../tests/support/config.ts";
import { testPublication } from "../../../tests/support/transcript-publication.ts";
import { registration } from "../registration.ts";

Deno.test("the main V1 session read releases its hosted admission lease with its receiver", async function testHostedSessionAdmission() {
  const settings = cfg();
  const lease = {
    releases: 0,
    release() {
      if (this === lease) this.releases++;
    },
  };
  const backend = registration(settings, function native(input) {
    assertEquals(new URL(String(input)).pathname, "/session/held");
    return Promise.resolve(Response.json({
      id: "held",
      title: "Native session",
      directory: "/work",
      projectID: "p",
      time: { created: 1, updated: 2 },
    }));
  });
  const host = hostContractAdapter({
    registration: backend,
    environment: { id: "test", epoch: 1, facets: {} },
    settings: {},
    publication: testPublication(settings.messages),
    adapter(report) {
      return backend.create({
        instanceID: "test" as InstanceID,
        report,
        admission: {
          acquire({ lane }) {
            assertEquals(lane, "foreground");
            return Promise.resolve(lease);
          },
        },
        log() {},
      });
    },
    bridgeDeps: {
      diagnostic() {},
      now: Date.now,
      recoveryPolicy: settings.messages,
    },
  });
  try {
    assertEquals((await host.core.getSession("opcv1-held")).id, "opcv1-held");
    assertEquals(lease.releases, 1);
  } finally {
    await host.core.stop();
  }
});
