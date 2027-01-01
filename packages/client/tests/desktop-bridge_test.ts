// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { OTHER_PROGRAM_ID } from "@otk/protocol";
import {
  createDesktopBridge,
  type DesktopMessage,
  desktopPort,
  desktopPrograms,
  linkProject,
  projectDesktopProgram,
  webUrl,
} from "../desktop-bridge.ts";
import type { ProjectSelection } from "../project-navigation.ts";
import type { ServerResources } from "../server-resources.ts";

const work = { id: "work", name: "Work" };
const play = { id: "play", name: "Play" };
const local = (directory: string) => ({ sidecarId: "local", directory });

function fixture() {
  const state = {
    ready: true,
    programs: [work, play],
    members: {
      "/work": "work",
      "/play": "play",
      "/free": OTHER_PROGRAM_ID,
      "/new": "pending:1",
      "/stale": "deleted",
    } as Record<string, string>,
    sessions: { "s-play": "/play" } as Record<string, string>,
    project: local("/work") as ProjectSelection | undefined,
  };
  const resources = {
    programs: () => ({
      get ready() {
        return state.ready;
      },
      get programs() {
        return state.programs;
      },
    }),
    projectProgram: ({ directory }: ProjectSelection) =>
      state.ready ? state.members[directory] : undefined,
    entry: (_: string, id: string) =>
      state.sessions[id] ? { directory: state.sessions[id] } : undefined,
  } as unknown as ServerResources;
  const sent: DesktopMessage[] = [];
  const bridge = createDesktopBridge({
    port: { send: (message) => sent.push(message) },
    resources,
    project: () => state.project,
  });
  return {
    state,
    resources,
    bridge,
    take: () => sent.splice(0),
    publish: () => bridge.publish(bridge.snapshot()),
  };
}

Deno.test("only a version 1 desktop object gives a port, and messages are JSON text", () => {
  const sent: string[] = [];
  const postMessage = (json: string) => sent.push(json);
  assertEquals(desktopPort({}), undefined);
  for (
    const otkDesktop of [
      null,
      { postMessage },
      { version: 2, postMessage },
      { version: "1", postMessage },
      { version: 1 },
    ]
  ) assertEquals(desktopPort({ otkDesktop }), undefined);
  assertEquals(sent, []);
  desktopPort({ otkDesktop: { version: 1, postMessage } })!
    .send({ type: "currentProgram", programId: "work" });
  assertEquals(sent, ['{"type":"currentProgram","programId":"work"}']);
});

Deno.test("only http and https links have a web address", () => {
  assertEquals(
    webUrl("https://example.test/a?b=1"),
    "https://example.test/a?b=1",
  );
  assertEquals(webUrl("http://127.0.0.1:8080"), "http://127.0.0.1:8080/");
  for (
    const text of [
      "javascript:alert(1)",
      "file:///etc/passwd",
      "mailto:a@example.test",
      "data:text/html,hi",
      "/relative",
      "https:///foo",
      "http://\\foo",
      "http:foo",
      "https://example.test/a\nb",
      "",
    ]
  ) assertEquals(webUrl(text), undefined, text);
});

Deno.test("a shared Program is its id and name, once the server created it", () => {
  assertEquals(
    desktopPrograms([
      { ...work, named: true } as typeof work,
      { id: "pending:1", name: "New" },
    ]),
    [work],
  );
});

Deno.test("a project resolves to its local Program, Other or not loaded", () => {
  const { resources, state } = fixture();
  const program = (project?: ProjectSelection) =>
    projectDesktopProgram(resources, project);
  assertEquals(program(local("/work")), "work");
  assertEquals(program(local("/free")), "other");
  assertEquals(program(local("/new")), "other");
  assertEquals(program(local("/stale")), "other");
  assertEquals(program({ sidecarId: "remote", directory: "/work" }), "other");
  assertEquals(program(undefined), "other");
  state.ready = false;
  assertEquals(program(local("/work")), undefined);
});

Deno.test("a link belongs to its session's project before the shown directory", () => {
  const { resources } = fixture();
  const owner = (sessionID?: string, directory?: string) =>
    linkProject(resources, { sidecarId: "local", sessionID, directory });
  assertEquals(owner("s-play", "/work"), local("/play"));
  assertEquals(owner("unknown", "/work"), local("/work"));
  assertEquals(owner(undefined, "/work"), local("/work"));
  assertEquals(owner("unknown"), undefined);
  assertEquals(linkProject(resources, undefined), undefined);
});

Deno.test("Programs and the current Program are sent at start and on change only", () => {
  const { state, publish, take } = fixture();
  state.ready = false;
  publish();
  assertEquals(take(), [], "an unloaded list is not an empty list");
  state.ready = true;
  publish();
  assertEquals(take(), [
    { type: "programs", programs: [work, play] },
    { type: "currentProgram", programId: "work" },
  ]);
  publish();
  assertEquals(take(), []);
  state.project = local("/play");
  publish();
  assertEquals(take(), [{ type: "currentProgram", programId: "play" }]);
  state.project = undefined;
  publish();
  assertEquals(take(), [{ type: "currentProgram", programId: "other" }]);
  state.programs = [{ id: "work", name: "Renamed" }];
  publish();
  assertEquals(take(), [
    { type: "programs", programs: [{ id: "work", name: "Renamed" }] },
  ]);
});

Deno.test("a link opens under its owner's Program, else the current one", () => {
  const { bridge, take } = fixture();
  const url = "https://example.test/";
  assertEquals(
    bridge.open(url, { sidecarId: "local", sessionID: "s-play" }),
    true,
  );
  assertEquals(bridge.open(url), true);
  assertEquals(bridge.open(url), true, "a repeated click opens again");
  assertEquals(take(), [
    { type: "openUrl", url, programId: "play" },
    { type: "openUrl", url, programId: "work" },
    { type: "openUrl", url, programId: "work" },
  ]);
  assertEquals(bridge.open("mailto:a@example.test"), false);
  assertEquals(take(), []);
});

Deno.test("a link stays with the browser while its Program is not loaded", () => {
  const { bridge, state, take } = fixture();
  state.ready = false;
  assertEquals(bridge.open("https://example.test/"), false);
  assertEquals(take(), []);
  state.ready = true;
  state.project = undefined;
  assertEquals(bridge.open("https://example.test/"), true);
  assertEquals(take(), [
    { type: "openUrl", url: "https://example.test/", programId: "other" },
  ]);
});
