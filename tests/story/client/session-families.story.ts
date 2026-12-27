// SPDX-License-Identifier: LGPL-3.0-only
/** Active helpers appear beside their parent in the session row without being
 * opened, stay through blocked and finished-undelivered states, and leave once
 * their result is taken; an explicitly opened helper stays until closed. */
import { assert, assertEquals } from "@std/assert";
import type { Selection } from "@otk/client";
import { manualEnvironment } from "../../support/manual-environment.ts";
import { manualHistory } from "../../support/manual-history.ts";
import { clientPage } from "../kit/client-page.ts";
import { FakeHost } from "../kit/fake-host.ts";
import { step, story } from "../kit/story.ts";
import { drain, until } from "../kit/waits.ts";
import { workspace } from "../kit/workspace.ts";

const project = { sidecarId: "local", directory: "/project" };
const parent = "tstv1-readme";
const copy = "tstv1-copy";
const examples = "tstv1-examples";
const at = (sessionID: string): Selection => ({
  sidecarId: project.sidecarId,
  sessionID,
});

Deno.test("active helpers appear beside their parent, leave when taken, and opened ones stay until closed", async () => {
  const environment = manualEnvironment({ now: 1_000 });
  const history = manualHistory();
  const host = new FakeHost({ now: environment.now });
  const server = workspace(host, {
    directory: project.directory,
    sessions: [
      { id: parent },
      { id: copy, parentID: parent },
      { id: examples, parentID: parent },
    ],
    tasks: { Marketing: [parent] },
    opened: [parent],
  });
  const page = clientPage({ environment, host, history });

  const chrome = () => page.client.resources.tabs(project).taskNavigation();
  const summary = () =>
    chrome().crumbs.map((crumb) => ({
      key: crumb.key,
      family: crumb.family,
      link: crumb.link,
      lamp: crumb.lamp.state,
      current: crumb.current,
    }));
  const observe = () => ({
    crumbs: summary(),
    opened: server.opened(),
    writes: host.callsTo("sessions.opened").map(({ params }) => params),
  });
  const wait = <T>(read: () => T, awaited: string) =>
    until(read, awaited, { observe, abort: () => host.violation() });
  const crumbsBecome = (expected: ReturnType<typeof summary>) =>
    wait(
      () => JSON.stringify(summary()) === JSON.stringify(expected),
      `crumbs to become ${JSON.stringify(expected)}`,
    );

  await story("session families lifecycle", {
    host,
    revisions: () => page.client.session.state.clock,
    cleanup: [() => page.close()],
  }, [
    step("open the parent session", async () => {
      await page.start();
      await wait(() => host.connected === 1, "welcomed socket");
      server.baseline();
      assert(page.client.navigation.requestOpen(at(parent)));
      await crumbsBecome([
        {
          key: parent,
          family: parent,
          link: undefined,
          lamp: "none",
          current: true,
        },
      ]);
    }),
    step(
      "a helper starts working unopened and appears beside its parent",
      async () => {
        const openedBefore = host.callsTo("sessions.opened").length;
        server.setHelperState(copy, "working");
        server.publish();
        await crumbsBecome([
          {
            key: parent,
            family: parent,
            link: undefined,
            lamp: "none",
            current: true,
          },
          {
            key: copy,
            family: parent,
            link: "child",
            lamp: "working",
            current: false,
          },
        ]);
        // Surfacing an automatic helper never writes an opened mark.
        assertEquals(host.callsTo("sessions.opened").length, openedBefore);
        assertEquals(server.opened(), [parent]);
      },
    ),
    step("the helper blocks and stays beside its parent", async () => {
      server.setHelperState(copy, "blocked");
      server.publish();
      await crumbsBecome([
        {
          key: parent,
          family: parent,
          link: undefined,
          lamp: "none",
          current: true,
        },
        {
          key: copy,
          family: parent,
          link: "child",
          lamp: "blocked",
          current: false,
        },
      ]);
    }),
    step("the helper finishes without delivery and stays", async () => {
      server.setHelperState(copy, "finished");
      server.publish();
      await crumbsBecome([
        {
          key: parent,
          family: parent,
          link: undefined,
          lamp: "none",
          current: true,
        },
        {
          key: copy,
          family: parent,
          link: "child",
          lamp: "finished",
          current: false,
        },
      ]);
    }),
    step("its result is taken and it leaves", async () => {
      server.setHelperState(copy, "none");
      server.publish();
      await crumbsBecome([
        {
          key: parent,
          family: parent,
          link: undefined,
          lamp: "none",
          current: true,
        },
      ]);
    }),
    step(
      "an explicitly opened helper stays after its result is taken until closed",
      async () => {
        server.setHelperState(copy, "working");
        server.setHelperState(examples, "working");
        server.publish();
        await crumbsBecome([
          {
            key: parent,
            family: parent,
            link: undefined,
            lamp: "none",
            current: true,
          },
          {
            key: copy,
            family: parent,
            link: "child",
            lamp: "working",
            current: false,
          },
          {
            key: examples,
            family: parent,
            link: "peer",
            lamp: "working",
            current: false,
          },
        ]);
        // Clicking the second helper opens it without moving siblings.
        assert(page.client.navigation.requestOpen(at(examples)));
        await crumbsBecome([
          {
            key: parent,
            family: parent,
            link: undefined,
            lamp: "none",
            current: false,
          },
          {
            key: copy,
            family: parent,
            link: "child",
            lamp: "working",
            current: false,
          },
          {
            key: examples,
            family: parent,
            link: "peer",
            lamp: "working",
            current: true,
          },
        ]);
        await wait(() => server.opened().includes(examples), "examples opened");
        server.publish();
        // Return to parent, then both helpers' results are taken.
        assert(page.client.navigation.requestOpen(at(parent)));
        server.setHelperState(copy, "none");
        server.setHelperState(examples, "none");
        server.publish();
        // Unopened `copy` leaves; explicitly opened `examples` stays until closed.
        await crumbsBecome([
          {
            key: parent,
            family: parent,
            link: undefined,
            lamp: "none",
            current: true,
          },
          {
            key: examples,
            family: parent,
            link: "child",
            lamp: "none",
            current: false,
          },
        ]);
        assert(await page.client.navigation.close(at(examples)));
        await wait(
          () => !server.opened().includes(examples),
          "examples closed",
        );
        server.publish();
        await drain();
        await crumbsBecome([
          {
            key: parent,
            family: parent,
            link: undefined,
            lamp: "none",
            current: true,
          },
        ]);
      },
    ),
  ]);
});
