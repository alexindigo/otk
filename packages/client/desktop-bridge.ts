// SPDX-License-Identifier: LGPL-3.0-only
import { OTHER_PROGRAM_ID } from "@otk/protocol";
import type { ProjectSelection } from "./project-navigation.ts";
import type { ServerResources } from "./server-resources.ts";
import { LOCAL_SIDECAR } from "./sidecars.ts";

/** The desktop app's name for projects without a Program of this server. */
export const DESKTOP_OTHER = "other";

export interface DesktopProgram {
  id: string;
  name: string;
}
export type DesktopMessage =
  | { type: "programs"; programs: readonly DesktopProgram[] }
  | { type: "currentProgram"; programId: string }
  | { type: "openUrl"; url: string; programId: string };

export interface DesktopPort {
  send(message: DesktopMessage): void;
}

/** The session or project whose content shows a link. */
export interface LinkOwner {
  sidecarId: string;
  sessionID?: string;
  directory?: string;
}

/** What the app is told about this page; a part not loaded yet is absent. */
export interface DesktopSnapshot {
  programs?: readonly DesktopProgram[];
  current?: string;
}

export interface DesktopBridge {
  snapshot(): DesktopSnapshot;
  publish(snapshot: DesktopSnapshot): void;
  /** False when the link is not the app's to open. */
  open(text: string, owner?: LinkOwner): boolean;
}

/** The app installs its object before page scripts run, so one look is enough. */
export function desktopPort(
  host: object = globalThis,
): DesktopPort | undefined {
  const { otkDesktop } = host as {
    otkDesktop?: { version?: unknown; postMessage?: unknown } | null;
  };
  if (
    otkDesktop?.version !== 1 || typeof otkDesktop.postMessage !== "function"
  ) return;
  const app = otkDesktop as { postMessage(json: string): void };
  return { send: (message) => app.postMessage(JSON.stringify(message)) };
}

/** The absolute address of an http or https link, otherwise nothing. */
export function webUrl(text: string): string | undefined {
  const url = URL.parse(text);
  return url && /^https?:$/.test(url.protocol) ? url.href : undefined;
}

/** A Program the server has not created yet has no lasting identity to share. */
export function desktopPrograms(
  programs: readonly Readonly<DesktopProgram>[],
): DesktopProgram[] {
  return programs.filter(({ id }) => !id.startsWith("pending:"))
    .map(({ id, name }) => ({ id, name }));
}

type BridgeResources = Pick<
  ServerResources,
  "programs" | "projectProgram" | "entry"
>;

export function linkProject(
  resources: Pick<BridgeResources, "entry">,
  owner: LinkOwner | undefined,
): ProjectSelection | undefined {
  if (!owner) return;
  const { sidecarId, sessionID } = owner;
  const directory = sessionID && resources.entry(sidecarId, sessionID)
        ?.directory || owner.directory;
  return directory ? { sidecarId, directory } : undefined;
}

/** Only the local server's Programs exist in the app; undefined: not loaded. */
export function projectDesktopProgram(
  resources: Pick<BridgeResources, "programs" | "projectProgram">,
  project: ProjectSelection | undefined,
): string | undefined {
  if (project?.sidecarId !== LOCAL_SIDECAR) return DESKTOP_OTHER;
  const id = resources.projectProgram(project);
  if (id === undefined) return;
  return id !== OTHER_PROGRAM_ID &&
      desktopPrograms(resources.programs(LOCAL_SIDECAR).programs)
        .some((program) => program.id === id)
    ? id
    : DESKTOP_OTHER;
}

export function createDesktopBridge(
  { port, resources, project }: {
    port: DesktopPort;
    resources: BridgeResources;
    /** The project on screen. */
    project(): ProjectSelection | undefined;
  },
): DesktopBridge {
  // Reactive reads repeat more often than their values change.
  const sent = new Map<DesktopMessage["type"], string>();
  function sendChange(message: DesktopMessage) {
    const value = JSON.stringify(message);
    if (sent.get(message.type) === value) return;
    sent.set(message.type, value);
    port.send(message);
  }
  return {
    snapshot() {
      const replica = resources.programs(LOCAL_SIDECAR);
      return {
        programs: replica.hasData ?? replica.ready
          ? desktopPrograms(replica.programs)
          : undefined,
        current: projectDesktopProgram(resources, project()),
      };
    },
    publish({ programs, current }) {
      if (programs) sendChange({ type: "programs", programs });
      if (current) sendChange({ type: "currentProgram", programId: current });
    },
    open(text, owner) {
      const url = webUrl(text);
      if (!url) return false;
      const programId = projectDesktopProgram(
        resources,
        linkProject(resources, owner) ?? project(),
      );
      // Not loaded yet: the browser's own route opens it under the app's
      // current Program, which is a better guess than Other.
      if (!programId) return false;
      port.send({ type: "openUrl", url, programId });
      return true;
    },
  };
}
