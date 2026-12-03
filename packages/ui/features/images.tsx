// SPDX-License-Identifier: LGPL-3.0-only
import { Show } from "solid-js";
import { ImagesIcon } from "../components/ChromeIcons.tsx";
import TaskImages from "../components/TaskImages.tsx";
import type { PanelDefinition, SurfaceRegistry } from "../registries/shell.ts";
import { useShellPorts } from "../shell/context.tsx";
import { useCommandPorts } from "../keyboard/context.tsx";

export function registerImagesPanel(
  registry: SurfaceRegistry<PanelDefinition>,
) {
  registry.register({
    id: "images",
    title: "Images",
    description: "Images - show the images in this task.",
    icon: ImagesIcon,
    component: () => {
      const shell = useShellPorts(), { commands } = useCommandPorts();
      const identity = () => {
        const { task, follow } = shell.taskNavigation();
        return task && follow
          ? JSON.stringify([follow.sidecarId, task.id])
          : undefined;
      };
      return (
        <Show
          when={identity()}
          keyed
          fallback={<p class="otk-muted">Open a task to see its images.</p>}
        >
          {(key) => {
            const [sidecarId, taskID] = JSON.parse(key) as [string, string],
              connection = shell.connection(sidecarId);
            return (
              <TaskImages
                members={() => shell.taskMembers(taskID)}
                now={shell.now}
                connection={connection}
                draftImages={shell.draftImages}
                showDraft={shell.showDraft}
                watch={(changed) => shell.observeIndex(sidecarId, changed)}
                reportFailure={(error) => shell.reportFailure?.(error)}
                open={(input) =>
                  commands.run("dialog.open", { id: "image", input })}
                showMessage={async (sessionID, messageID) => {
                  await commands.run("dialog.close");
                  await shell.revealMessage({
                    sidecarId,
                    sessionID,
                    taskMember: true,
                  }, messageID);
                }}
              />
            );
          }}
        </Show>
      );
    },
  });
}
