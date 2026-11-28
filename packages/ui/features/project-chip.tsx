// SPDX-License-Identifier: LGPL-3.0-only
import { createSignal, onCleanup, onSettled } from "solid-js";
import {
  createProjectEditor,
  type DirectoryCatalogLease,
  folderName,
} from "@otk/client";
import ProjectChip from "../components/ProjectChip.tsx";
import { useShellPorts } from "../shell/context.tsx";
import { useCommandPorts, useOperationReporter } from "../keyboard/context.tsx";
import { solidState } from "../state/binding.ts";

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
  const connection = () =>
    props.sidecarId ? shell?.connection(props.sidecarId) : undefined;
  const project = lease?.view("project"),
    repository = lease?.view("repository");
  onCleanup(() => {
    controller.abort();
    project?.dispose();
    repository?.dispose();
    lease?.release();
  });
  onSettled(() => {
    void project?.ready().catch(() => {});
  });
  return (
    <ProjectChip
      directory={props.directory}
      name={name()}
      project={project?.state.value?.[0]}
      repository={repository?.state.value?.[0]}
      feedback={loading()
        ? { kind: "pending", text: "Loading project settings..." }
        : undefined}
      onEdit={shell?.servers().find((server) => server.id === props.sidecarId)
          ?.capabilities.includes("projectEdit")
        ? (ready) => {
          const rpc = connection()!.rpc, directory = props.directory;
          const target = {
            sidecarId: props.sidecarId,
            directory,
            label: name(),
          };
          setLoading(true);
          void rpc.call("project.settings", { directory }, controller.signal)
            .then((snapshot) => {
              controller.signal.throwIfAborted();
              setLoading(false);
              const editor = createProjectEditor({
                snapshot,
                sidecarId: target.sidecarId,
                reportOperation,
                factory: solidState,
                update: async (target, patch) => {
                  await rpc.call("project.update", { ...target, patch });
                },
                refresh: async () => {
                  const snapshot = await rpc.call("project.settings", {
                    directory,
                  });
                  await project?.refresh();
                  return snapshot;
                },
              });
              ready();
              return commands.run("dialog.open", {
                id: "project-settings",
                input: {
                  key: JSON.stringify([
                    props.sidecarId,
                    snapshot.directory,
                    snapshot.projectID,
                  ]),
                  name: name(),
                  editor,
                },
              });
            }).catch((cause) => {
              if (controller.signal.aborted) return;
              setLoading(false);
              report(cause, {
                actionLabel: "Opening project settings",
                target,
                recovery: "Reopen the project menu and try again.",
              });
            });
        }
        : undefined}
      onOpen={() => {
        if (repository?.state.available) {
          void repository.refresh().catch(
            () => {},
          );
        }
      }}
    />
  );
}
