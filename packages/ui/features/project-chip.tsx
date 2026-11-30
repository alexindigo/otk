// SPDX-License-Identifier: LGPL-3.0-only
import { createSignal, onCleanup, onSettled } from "solid-js";
import { type DirectoryCatalogLease, folderName } from "@otk/client";
import ProjectChip from "../components/ProjectChip.tsx";
import { useShellPorts } from "../shell/context.tsx";
import { useCommandPorts, useOperationReporter } from "../keyboard/context.tsx";

/** A thin binding over the existing per-directory catalog owner. */
export default function ProjectLocation(props: {
  directory: string;
  sidecarId?: string;
  catalog?: DirectoryCatalogLease;
}) {
  const lease = props.catalog;
  const shell = useShellPorts(),
    { commands, reportOperation } = useCommandPorts();
  const report = useOperationReporter();
  const name = () =>
    props.sidecarId && shell
      ? shell.projectLabel(props.sidecarId, props.directory)
      : folderName(props.directory);
  const [loading, setLoading] = createSignal(false);
  const controller = new AbortController();
  const project = lease?.view("project"),
    repository = lease?.view("repository");
  onCleanup(() => {
    controller.abort();
    project?.dispose();
    repository?.dispose();
    lease?.release();
  });
  onSettled(() => {
    void project?.settle().catch(() => {});
  });
  return (
    <ProjectChip
      directory={props.directory}
      name={name()}
      project={project?.state.value?.[0]}
      repository={repository?.state.value?.[0]}
      pending={loading()}
      onEdit={props.sidecarId &&
          shell?.servers().find((server) => server.id === props.sidecarId)
            ?.capabilities.includes("projectEdit")
        ? async (ready) => {
          const target = {
            sidecarId: props.sidecarId!,
            directory: props.directory,
            label: name(),
          };
          const projectID = project?.state.value?.[0]?.id;
          setLoading(true);
          try {
            const editor = await shell.openProjectEditor({
              ...target,
              projectID,
            }, {
              signal: controller.signal,
              reportOperation,
            });
            try {
              controller.signal.throwIfAborted();
              ready();
              await commands.run("dialog.open", {
                id: "project-settings",
                input: {
                  key: JSON.stringify([
                    target.sidecarId,
                    editor.target.directory,
                    editor.target.projectID,
                  ]),
                  name: target.label,
                  editor,
                },
              });
            } catch (cause) {
              editor.dispose();
              throw cause;
            }
          } catch (cause) {
            if (controller.signal.aborted) return;
            report(cause, {
              actionLabel: "Opening project settings",
              target,
              recovery: "Reopen the project menu and try again.",
            });
          } finally {
            if (!controller.signal.aborted) setLoading(false);
          }
        }
        : undefined}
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
