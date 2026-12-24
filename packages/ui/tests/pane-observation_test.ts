// SPDX-License-Identifier: LGPL-3.0-only
/** The runtime observes the committed pane after Solid ran the pane's effects,
 * so an Open is never reported shown before the shell rendered it. */
import { assertEquals } from "@std/assert";
import {
  createClientRuntime,
  createDisclosures,
  type Selection,
} from "@otk/client";
import { createEffect, createRoot } from "solid-js";
import { manualEnvironment } from "../../../tests/support/manual-environment.ts";
import { manualHistory } from "../../../tests/support/manual-history.ts";
import { FakeHost } from "../../../tests/story/kit/fake-host.ts";
import { drain } from "../../../tests/story/kit/waits.ts";
import { solidState } from "../state/binding.ts";

async function verifyPaneOrder(): Promise<void> {
  const environment = manualEnvironment();
  const host = new FakeHost({ now: environment.now });
  const client = createClientRuntime(environment, {
    factory: solidState,
    api: host.api,
    reportOperation: () => {},
    confirm: () => Promise.resolve(true),
    forkReplyTime: String,
    disclosures: () => createDisclosures({ factory: solidState }),
    retireTranscriptScope: () => {},
    presence: () => ({ focused: true, visible: true }),
    reloadPage: () => {},
    exportCheckpoint: () => {},
    history: manualHistory(),
    transport: host.boundaries(),
  });
  const { navigation, session } = client;
  const events: string[] = [];
  const { observePane } = navigation;
  navigation.observePane = (selection) => {
    events.push(`observed ${selection?.sessionID}`);
    observePane(selection);
  };
  createEffect(
    () => navigation.state.settings ? undefined : navigation.pane().session,
    (shown?: Selection) => void events.push(`rendered ${shown?.sessionID}`),
  );
  const settle = async (change: () => void) => {
    events.length = 0;
    change();
    await drain();
    return [...events];
  };
  try {
    await client.reload.ready;
    await drain();
    const open = (sessionID: string) => () =>
      session.open({ sidecarId: "local", sessionID });
    assertEquals(await settle(open("a")), ["rendered a", "observed a"]);
    assertEquals(await settle(open("b")), ["rendered b", "observed b"]);
    assertEquals(
      await settle(navigation.showSettings),
      ["rendered undefined", "observed undefined"],
    );
    assertEquals(
      await settle(navigation.closeSettings),
      ["rendered b", "observed b"],
    );
  } finally {
    session.stop();
    client.resources.stop();
    client.dispose();
  }
}

if (import.meta.main) {
  await createRoot(async (dispose) => {
    try {
      await verifyPaneOrder();
    } finally {
      dispose();
    }
  });
} else {
  Deno.test("the pane is observed after Solid rendered it", async () => {
    // Solid's effects run only in its browser build.
    const result = await new Deno.Command(Deno.execPath(), {
      args: [
        "run",
        "--allow-env=COMPANION_CENSUS",
        "--conditions=browser",
        import.meta.filename!,
      ],
    }).output();
    assertEquals(result.code, 0, new TextDecoder().decode(result.stderr));
  });
}
