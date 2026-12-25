// SPDX-License-Identifier: LGPL-3.0-only
import type { PanelDefinition, SurfaceRegistry } from "../registries/shell.ts";
import WorkPanelView from "../components/WorkPanelView.tsx";
import { WorkLogIcon } from "../components/ChromeIcons.tsx";
import { useShellPorts } from "../shell/context.tsx";

export function registerWorkPanel(
  registry: SurfaceRegistry<PanelDefinition>,
): void {
  registry.register({
    id: "work",
    title: "Work log",
    description: "Work log - show the reply's work details.",
    icon: WorkLogIcon,
    component: () => {
      const shell = useShellPorts();
      const session = () => shell.selection();
      const entry = () => {
        const selected = session();
        return selected && shell.entry(selected.sidecarId, selected.sessionID);
      };
      return (
        <WorkPanelView
          session={session()}
          prefs={shell.toggles.state.prefs}
          records={shell.transcript.records?.()}
          read={shell.work.read()}
          entry={entry()}
          answered={shell.transcript.answered?.() === true}
          exhausted={shell.transcript.exhausted()}
          permissions={session()
            ? shell.activePermissions?.(session()!) ??
              shell.connection(session()!.sidecarId).attention.permissions(
                session()!.sessionID,
                (id) => shell.entry(session()!.sidecarId, id),
                false,
              )
            : []}
          reportFailure={(cause) => shell.reportFailure?.(cause)}
        />
      );
    },
  });
}
