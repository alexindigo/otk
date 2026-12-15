// SPDX-License-Identifier: LGPL-3.0-only
import { hostedRegistration } from "../../../tests/support/hosted-registration.ts";
import { registration } from "../registration.ts";
import { inspectHostedCapabilities } from "../../../tests/support/wire-consumers.ts";
import { cfg, fixture } from "../../../tests/support/config.ts";
import { test } from "../../../tests/support/resources.ts";

test("native capability consumers require their actual installed ports and reject absent extensions", async () => {
  const settings = cfg();
  settings.harness.db = `${await fixture()}/missing.db`;
  const adapter = hostedRegistration(registration(settings), settings.messages);
  try {
    inspectHostedCapabilities(adapter);
  } finally {
    await adapter.core.stop();
  }
});
