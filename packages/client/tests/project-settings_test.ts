// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";
import {
  createCatalogCodecs,
  type DirectoryCatalog,
  type ExecutionProfile,
  type HarnessRoster,
} from "@otk/protocol";
import { createDirectoryCatalogs } from "../directory-catalogs.ts";
import {
  createNativeProjectSettings,
  type NativeProjectRoute,
  nativeProjectRoute,
} from "../native-project-settings.ts";
import type { ProjectSettingsValue } from "../project-settings.ts";

const snapshot: ProjectSettingsValue = {
  directory: "/project",
  projectID: "native",
  values: { name: "Project", icon: "", color: "", startScript: "" },
  fields: ["name"],
  colors: [],
  hints: [],
};
const container = { kind: "container", profile: "profile" } as const;
const running = {
  ...container,
  availability: "ready",
  instance: "instance",
  catalogs: false,
  permissions: false,
} as const;

function nativeSettingsFixture(route: NativeProjectRoute) {
  const reads: AbortSignal[] = [];
  const read = Promise.withResolvers<ProjectSettingsValue>();
  let changed: (() => void) | undefined;
  let writes = 0, releases = 0;
  const native = createNativeProjectSettings({
    target: { directory: snapshot.directory },
    route: () => route,
    connectionVersion: () => 1,
    policyRevision: () => 0,
    watch(listener) {
      changed = listener;
      return () => {
        changed = undefined;
        releases++;
      };
    },
    acquire() {
      throw new Error("No catalog for this fixture");
    },
    read(_route, signal) {
      reads.push(signal);
      return read.promise;
    },
    update() {
      writes++;
      return Promise.resolve();
    },
  });
  return {
    native,
    reads,
    resolve: read.resolve,
    reject: read.reject,
    change(next: NativeProjectRoute) {
      route = next;
      changed?.();
    },
    get writes() {
      return writes;
    },
    get releases() {
      return releases;
    },
  };
}

Deno.test("nativeProjectRoute requires the project's own container, not the connected host", () => {
  const host = {
    id: "host",
    label: "Host",
    kind: "opencode",
    version: "2",
    status: "connected",
    capabilities: ["projectEdit", "catalogs"],
  } as const;
  const roster: HarnessRoster = {
    default: host.id,
    instances: [host, { ...host, id: "instance", kind: "opencode-in-docker" }],
  };
  const scope = { kind: "project", id: "canonical" } as const;
  const desired = { mode: "container", scope, template: "dev" } as const;
  const profile: ExecutionProfile = {
    key: "profile",
    label: "Project",
    template: "dev",
    templateLabel: "Dev",
    scope,
    scopes: [scope],
    controls: true,
    sessions: 0,
    status: "not-started",
  };
  const input = { connected: true, roster, capabilities: host.capabilities };
  const execution = {
    scope,
    desired,
    setting: desired,
    targetProfile: profile.key,
  };
  assertEquals(nativeProjectRoute(input, execution, profile), {
    ...container,
    availability: "unavailable",
  });
  assertEquals(
    nativeProjectRoute(input, execution, {
      ...profile,
      instance: "instance",
      status: "running",
    }),
    { ...running, catalogs: true },
  );
  assertEquals(nativeProjectRoute(input, undefined, undefined), {
    kind: "host",
    availability: "ready",
    instance: "host",
    catalogs: true,
    permissions: false,
  });
});

Deno.test("createNativeProjectSettings stays inline until the container is ready and loads the original occurrence in place", async () => {
  const f = nativeSettingsFixture({
    ...container,
    availability: "unavailable",
  });
  assertEquals(
    f.native.section.feedback?.text,
    "Native project settings are available once this project's container is running",
  );
  assertEquals(f.native.section.editor, undefined);
  assertEquals(f.reads, []);

  f.change(running);
  const loading = f.native.settled();
  assertEquals(f.native.section.feedback?.kind, "pending");
  await Promise.resolve();
  assertEquals(f.reads.length, 1);
  f.resolve(snapshot);
  await loading;
  const editor = f.native.section.editor!;
  assertEquals(editor.state.values.name, "Project");
  assertEquals(f.native.section.feedback, undefined);
  editor.edit("name", "Draft");
  f.change({ ...container, availability: "unavailable" });
  assertEquals(f.native.section.editor, editor);
  assertEquals(editor.state.values.name, "Draft");
  assertEquals(editor.state.canSave, false);
  f.change({ kind: "retargeted", availability: "retargeted" });
  assertEquals(editor.state.availability, "retargeted");
  await editor.save();
  assertEquals(f.writes, 0);
  f.native.dispose();
});

Deno.test("createNativeProjectSettings close aborts the read, ignores late completion, and releases once", async () => {
  const f = nativeSettingsFixture(running);
  const loading = f.native.settled();
  await Promise.resolve();
  assertEquals(f.reads.length, 1);
  f.native.dispose();
  f.native.dispose();
  assert(f.reads[0].aborted);
  assertEquals(f.releases, 1);
  f.resolve(snapshot);
  await loading;
  assertEquals(f.native.section.editor, undefined);
});

Deno.test("createNativeProjectSettings close releases a catalog still waiting for native data", async () => {
  const watched = Promise.withResolvers<DirectoryCatalog>();
  let releases = 0, reads = 0;
  const catalogs = createDirectoryCatalogs({
    watch: () => ({
      result: watched.promise,
      release() {
        releases++;
      },
    }),
    demand: () => Promise.resolve(),
    refresh: () => Promise.resolve(),
    codecs: createCatalogCodecs(),
  });
  const native = createNativeProjectSettings({
    target: snapshot,
    route: () => ({ ...running, catalogs: true }),
    connectionVersion: () => 1,
    policyRevision: () => 0,
    watch: () => () => {},
    acquire: () => catalogs.acquire(snapshot.directory, { inline: true }),
    read: () => {
      reads++;
      return Promise.resolve(snapshot);
    },
    update: () => Promise.resolve(),
  });
  const loading = native.settled();
  await Promise.resolve();
  assertEquals(native.section.feedback?.kind, "pending");
  native.dispose();
  await loading;
  assertEquals(releases, 1);
  assertEquals(reads, 0);
});

Deno.test("createNativeProjectSettings publishes native read failures inline without an editor", async () => {
  const f = nativeSettingsFixture(running);
  const loading = f.native.settled();
  f.reject(new Error("Native unavailable"));
  await loading;
  assertEquals(f.native.section.feedback?.kind, "info");
  assertEquals(f.native.section.editor, undefined);
  f.native.dispose();
});
