// SPDX-License-Identifier: LGPL-3.0-only
import { parseJson } from "@otk/json";
import { createEffect, onCleanup, Show } from "solid-js";
import {
  createTaskImages,
  type DraftImage,
  type ImagePosition,
  imageSource,
  imageWho,
  inlineImageUrl,
  pictureSource,
  readInlineImage,
} from "@otk/client";
import { ImagesIcon } from "../components/ChromeIcons.tsx";
import TaskImages from "../components/TaskImages.tsx";
import PaneState from "../components/PaneState.tsx";
import type { PanelDefinition, SurfaceRegistry } from "../registries/shell.ts";
import { useShellPorts } from "../shell/context.tsx";
import { useCommandPorts } from "../keyboard/context.tsx";
import { solidState } from "../state/binding.ts";
import { upload } from "../components/prompt/attachments.ts";
import { imageRead } from "./image-reads.ts";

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
          fallback={<PaneState message="Open a task to see its images." />}
        >
          {(key) => {
            const [sidecarId, taskID] = parseJson(key) as [string, string],
              connection = shell.connection(sidecarId);
            const members = () => shell.taskMembers(taskID);
            const model = createTaskImages({
              rpc: connection.rpc,
              factory: solidState,
            });
            createEffect(members, (value) => void model.members(value));
            const unwatch = shell.observeIndex(sidecarId, (change) => {
              if (
                change.structural ||
                change.ids.some((id) => members().some((m) => m.id === id))
              ) void model.load();
            });
            onCleanup(() => {
              model.dispose();
              unwatch();
            });
            const thumbnail = ({ group, item }: ImagePosition) => {
              if (item.source === "tool" && item.path) {
                const parsed = imageSource(item.path);
                if (parsed?.kind === "web") {
                  return { src: parsed.href, credentialed: false };
                }
                return {
                  src: inlineImageUrl(
                    connection.base,
                    group.id,
                    parsed?.kind === "local" ? parsed.mention.path : item.path,
                  ),
                  credentialed: true,
                };
              }
              return pictureSource(connection.base, group.id, item);
            };
            const draftImage = (position: ImagePosition): DraftImage => {
              const { group, item } = position;
              return {
                key: JSON.stringify([
                  connection.base.href,
                  group.id,
                  item.messageID,
                  item.partID,
                ]),
                name: item.name,
                mime: item.mime,
                read: async () => {
                  const source = thumbnail(position);
                  const read = imageRead(commands, source);
                  const release = read.retain();
                  try {
                    const { state } = read;
                    const { src, credentialed } = state.tag === "ready"
                      ? state.value
                      : source;
                    return await upload(
                      await readInlineImage(src, item.name, !!credentialed),
                    );
                  } finally {
                    release();
                  }
                },
              };
            };
            const showMessage = async (
              sessionID: string,
              messageID: string,
            ) => {
              await commands.run("dialog.close");
              await shell.revealMessage({
                sidecarId,
                sessionID,
                taskMember: true,
              }, messageID);
            };
            const open = (position: ImagePosition) => {
              model.select(position);
              const current = () => model.state.selected ?? position;
              return commands.run("dialog.open", {
                id: "image",
                input: {
                  get name() {
                    return current().item.name;
                  },
                  get url() {
                    return thumbnail(current()).src;
                  },
                  get credentialed() {
                    return thumbnail(current()).credentialed;
                  },
                  get pictureRead() {
                    return imageRead(commands, thumbnail(current()));
                  },
                  get metadata() {
                    const { mime, size } = current().item;
                    return { mime, size };
                  },
                  get context() {
                    const { group, item } = current();
                    return {
                      title: group.title,
                      lamp: group.lamp,
                      who: imageWho(item),
                      created: item.created,
                      text: item.text,
                    };
                  },
                  get position() {
                    return model.position();
                  },
                  step: model.step,
                  addToPrompt: shell.draftImages && ((close: () => void) =>
                    shell.draftImages!.action(
                      () => draftImage(current()),
                      async () => {
                        close();
                        await shell.showDraft?.();
                      },
                    )),
                  showMessage: () =>
                    showMessage(current().group.id, current().item.messageID),
                },
              });
            };
            return (
              <TaskImages
                state={model.state}
                groups={model.groups()}
                multipleMembers={members().length > 1}
                thumbnail={(position) =>
                  imageRead(commands, thumbnail(position))}
                rank={model.index}
                open={open}
                showMessage={showMessage}
                add={shell.draftImages &&
                  ((position) =>
                    shell.draftImages!.action(() => draftImage(position())))}
                onSource={model.source}
                onFilter={model.filter}
                onOlder={model.older}
              />
            );
          }}
        </Show>
      );
    },
  });
}
