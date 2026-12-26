// SPDX-License-Identifier: LGPL-3.0-only
import { onCleanup, onSettled } from "solid-js";
import {
  type DirectoryCatalogLease,
  type EntityStateStore,
  folderName,
} from "@otk/client";
import ProjectChip from "../components/ProjectChip.tsx";
import ProjectLamp from "../components/ProjectLamp.tsx";
import { useShellPorts } from "../shell/context.tsx";
import { useOperationReporter } from "../keyboard/context.tsx";

/** A thin binding over the existing per-directory catalog owner. */
export default function ProjectLocation(props: {
  directory: string;
  sidecarId?: string;
  catalog?: DirectoryCatalogLease;
  entities?: EntityStateStore;
}) {
  const lease = props.catalog;
  const shell = useShellPorts();
  const report = useOperationReporter();
  const name = () =>
    props.sidecarId && shell
      ? shell.projectLabel(props.sidecarId, props.directory)
      : folderName(props.directory);
  const project = lease?.view("project"),
    repository = lease?.view("repository");
  onCleanup(() => {
    project?.dispose();
    repository?.dispose();
    lease?.release();
  });
  onSettled(() => {
    void project?.settle().catch(() => {});
  });
  const target = () =>
    props.sidecarId
      ? { sidecarId: props.sidecarId, directory: props.directory }
      : undefined;
  function canEdit() {
    const selected = target();
    return selected && shell?.canOpenProjectSettings(selected);
  }
  function edit(ready: () => void) {
    const selected = target();
    if (!shell || !selected) return;
    void shell.openProjectSettings({
      ...selected,
      nativeProjectID: project?.state.value?.[0]?.id,
    }, ready).catch((cause) =>
      report(cause, {
        actionLabel: "Opening project settings",
        target: { ...selected, label: name() },
        recovery: "Reopen the project menu and try again.",
      })
    );
  }
  return (
    <ProjectChip
      directory={props.directory}
      name={name()}
      leading={
        <ProjectLamp
          entities={props.entities}
          directory={props.directory}
        />
      }
      project={project?.state.value?.[0]}
      repository={repository?.state.value?.[0]}
      onEdit={canEdit() ? edit : undefined}
      onOpen={() => {
        if (repository && repository.state.tag !== "unsupported") {
          void repository.refresh().catch(
            () => {},
          );
        }
      }}
    />
  );
}
