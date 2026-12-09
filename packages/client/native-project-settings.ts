// SPDX-License-Identifier: LGPL-3.0-only
import type {
  CapabilityName,
  DirectoryCatalogKinds,
  ExecutionProfile,
  ExecutionState,
  HarnessRoster,
} from "@otk/protocol";
import type { DirectoryCatalogLease } from "./directory-catalogs.ts";
import type { CatalogOwner } from "./catalog-resource.ts";
import type { Feedback } from "./failures.ts";
import { instance } from "./harnesses.ts";
import { createProjectEditor, type ProjectEditor } from "./project-editor.ts";
import {
  createProjectSettings,
  type ProjectSettingsClock,
  type ProjectSettingsValue,
} from "./project-settings.ts";
import { createState } from "./state.ts";

interface ProjectHarness {
  connected: boolean;
  roster?: HarnessRoster;
  capabilities: readonly CapabilityName[];
  legacyReady?: boolean;
}
type Placement = { kind: "host" } | { kind: "container"; profile?: string };
type Ready = Placement & {
  availability: "ready";
  instance: string;
  providerGeneration?: string;
  catalogs: boolean;
  permissions: boolean;
};
export type NativeProjectRoute =
  | Ready
  | Placement & { availability: "unavailable" | "unsupported" }
  | { kind: "unresolved"; availability: "unavailable" }
  | { kind: "retargeted"; availability: "retargeted" };

/** Consume resolved placement; never borrow default-host readiness for a container. */
export function nativeProjectRoute(
  server: ProjectHarness,
  execution?: ExecutionState,
  profile?: ExecutionProfile,
): NativeProjectRoute {
  const placement: Placement = execution?.desired.mode === "container"
    ? { kind: "container", profile: execution.targetProfile }
    : { kind: "host" };
  const target = placement.kind === "host"
    ? instance(server.roster)
    : profile?.instance
    ? instance(server.roster, profile.instance)
    : undefined;
  const capabilities = target?.capabilities ?? server.capabilities;
  if (
    !server.connected ||
    (placement.kind === "container"
      ? profile?.key !== placement.profile || profile?.status !== "running" ||
        target?.status !== "connected"
      : target
      ? target.status !== "connected"
      : !server.legacyReady)
  ) return { ...placement, availability: "unavailable" };
  return capabilities.includes("projectEdit")
    ? {
      ...placement,
      availability: "ready",
      instance: target?.id ?? "",
      ...(target?.providerGeneration && {
        providerGeneration: target.providerGeneration,
      }),
      catalogs: capabilities.includes("catalogs"),
      permissions: capabilities.includes("permissions"),
    }
    : { ...placement, availability: "unsupported" };
}

const projectSettingsRetargeted =
  "This folder now belongs to another project. Copy any edits you want to keep, then reopen Project settings.";

function nativeProjectFeedback(
  availability: ProjectSettingsClock["availability"],
  route: NativeProjectRoute,
  hasEditor: boolean,
): Feedback | undefined {
  if (availability === "ready") return;
  if (availability === "updating") {
    return {
      kind: "pending",
      text: hasEditor
        ? "Checking current project settings..."
        : "Loading native project settings...",
    };
  }
  return {
    kind: "info",
    text: availability === "retargeted"
      ? projectSettingsRetargeted
      : hasEditor
      ? "Current project settings are unavailable. Your edits are kept."
      : route.kind === "container" && route.availability === "unavailable"
      ? "Native project settings are available once this project's container is running"
      : route.availability === "unsupported"
      ? "This server can't edit the project's name, icon or startup script. Execution still applies."
      : "Native project settings are unavailable.",
  };
}

export interface NativeProjectSettings {
  readonly section: { editor?: ProjectEditor; feedback?: Feedback };
  settled(): Promise<void>;
  dispose(): void;
}

type EditorOptions = Parameters<typeof createProjectEditor>[0];

/** One native editor lifetime per open dialog; the catalog supplies only its clock. */
export function createNativeProjectSettings(o: {
  target: Parameters<typeof createProjectSettings>[0]["target"];
  route(): NativeProjectRoute;
  connectionVersion(): number;
  policyRevision(): number | undefined;
  watch(listener: () => void): () => void;
  acquire(instance: string): DirectoryCatalogLease;
  read(route: Ready, signal: AbortSignal): Promise<ProjectSettingsValue>;
  update: EditorOptions["update"];
  factory?: EditorOptions["factory"];
  sidecarId?: string;
  reportOperation?: EditorOptions["reportOperation"];
}): NativeProjectSettings {
  const revision = (o.factory ?? createState)({ value: 0 });
  let editor: ProjectEditor | undefined, retired = false;
  let bound: string | undefined;
  let lease: {
    instance: string;
    resource: DirectoryCatalogLease;
    project: CatalogOwner<DirectoryCatalogKinds["project"]>;
    stop(): void;
  } | undefined;
  let route = o.route();
  function releaseCatalog() {
    const current = lease;
    lease = undefined;
    current?.stop();
    current?.project.dispose();
    current?.resource.release();
  }
  function routeKey(route: Ready): string {
    return JSON.stringify([
      route.instance,
      route.kind === "container" ? route.profile : null,
    ]);
  }
  const source = createProjectSettings({
    target: o.target,
    clock() {
      route = o.route();
      const current = route.availability === "ready" &&
          route.instance === lease?.instance
        ? lease
        : undefined;
      const catalog = current?.resource.state.catalog;
      const project = catalog?.values.project;
      const generation = JSON.stringify([
        o.connectionVersion(),
        route.availability === "ready" ? routeKey(route) : null,
        route.availability === "ready" ? route.providerGeneration : null,
        catalog?.generation,
      ]);
      return {
        generation,
        revision: project?.revision ?? 0,
        policyRevision: o.policyRevision(),
        availability: route.availability === "retargeted" ||
            route.availability === "ready" && bound !== undefined &&
              bound !== routeKey(route)
          ? "retargeted"
          : route.availability !== "ready" ||
              current?.resource.state.watchFailure ||
              current?.project.state.tag === "failed"
          ? "unavailable"
          : (route.catalogs && !catalog) || project?.state === "digesting"
          ? "updating"
          : project?.state ?? "ready",
      };
    },
    watch(listener) {
      function changed() {
        if (retired) return;
        const next = o.route();
        const availabilityChanged = route.kind !== next.kind ||
          route.availability !== next.availability;
        const target = next.availability === "ready" && next.catalogs &&
            (bound === undefined || bound === routeKey(next))
          ? next.instance
          : undefined;
        if (target !== lease?.instance) {
          releaseCatalog();
          if (target !== undefined) {
            const resource = o.acquire(target);
            const project = resource.view("project");
            lease = {
              instance: target,
              resource,
              project,
              stop: resource.subscribe(listener),
            };
            void project.settle().catch(listener);
          }
        }
        listener();
        if (availabilityChanged) revision.update((state) => state.value++);
      }
      const stop = o.watch(changed);
      queueMicrotask(changed);
      return () => {
        stop();
        releaseCatalog();
      };
    },
    read(signal) {
      if (route.availability !== "ready") {
        throw new Error("Native project settings are unavailable");
      }
      return o.read(route, signal);
    },
  });
  const stop = source.subscribe(function publishSection() {
    const snapshot = source.state.snapshot;
    if (
      !editor && snapshot && route.availability === "ready" &&
      source.state.availability === "ready"
    ) {
      bound = routeKey(route);
      const { directory, projectID } = snapshot;
      editor = createProjectEditor({
        ...o,
        source,
        target: { directory, projectID },
        update(target, patch, expected) {
          const live = o.route();
          if (live.availability !== "ready" || routeKey(live) !== bound) {
            throw new Error("The project changed. Reopen Project settings.");
          }
          return o.update(target, patch, expected);
        },
      });
    }
    revision.update((state) => state.value++);
  });
  return {
    get section() {
      void revision.state.value;
      return {
        editor,
        feedback: nativeProjectFeedback(
          source.state.availability,
          route,
          !!editor,
        ),
      };
    },
    settled: source.settled,
    dispose() {
      if (retired) return;
      retired = true;
      stop();
      if (editor) editor.dispose();
      else source.dispose();
    },
  };
}
