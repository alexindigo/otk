// SPDX-License-Identifier: LGPL-3.0-only
import "./TaskImages.css" with { type: "text" };
import {
  createEffect,
  createSignal,
  createUniqueId,
  For,
  onCleanup,
  onSettled,
  Show,
} from "solid-js";
import {
  attachmentImageUrl,
  createTaskImages,
  type DraftImage,
  type DraftImages,
  imageMessageBlocks,
  type ImagePosition,
  imageSource,
  imageWho,
  inlineImageUrl,
  lamp,
  readInlineImage,
  type ServerResources,
  type SidecarConnection,
  type TaskMember,
} from "@otk/client";
import type { TaskImageItem } from "@otk/protocol";
import { solidState } from "../state/binding.ts";
import type { ImageDialogInput } from "./parts/FilePart.tsx";
import StatusLight from "./StatusLight.tsx";
import Clock from "./Clock.tsx";
import ScrollRegion from "./ScrollRegion.tsx";
import ImageAction from "./ImageAction.tsx";
import { Unavailable } from "./InlineImage.tsx";
import { tooltip } from "./tooltip.ts";
import { imageVisibility } from "./image-visibility.ts";
import FeedbackStatus from "./FeedbackStatus.tsx";
import ChromeMeta from "./ChromeMeta.tsx";
import AddImageToPrompt from "./AddImageToPrompt.tsx";
import { upload } from "./prompt/attachments.ts";

function ImageTile(
  props: {
    item: TaskImageItem;
    src: string;
    rank(): number;
    open(): unknown;
    visibility: ReturnType<typeof imageVisibility>;
    credentialed: boolean;
    add?: ReturnType<DraftImages["action"]>;
  },
) {
  const [visible, setVisible] = createSignal(false),
    [failed, setFailed] = createSignal(false);
  const id = `task-image-${createUniqueId()}`;
  let tile!: HTMLElement;
  onSettled(() => {
    const release = props.visibility.observe(
      tile,
      id,
      props.rank,
      () => setVisible(true),
    );
    onCleanup(release);
  });
  return (
    <div class="otk-task-image-preview">
      <ImageAction
        ref={(node) => tile = node}
        id={id}
        class="otk-task-image-tile"
        label={`Open image: ${props.item.name}`}
        description="Open image - view it large."
        run={props.open}
      >
        <Show when={visible()}>
          <Show
            when={!failed()}
            fallback={
              <Unavailable
                alt="Image"
                source={props.item.name}
                fact={{ status: "unavailable", reason: "load-failed" }}
              />
            }
          >
            <img
              src={props.src}
              alt=""
              decoding="async"
              crossorigin={props.credentialed ? "use-credentials" : undefined}
              onError={() => setFailed(true)}
            />
          </Show>
        </Show>
      </ImageAction>
      <Show when={props.add}>
        {(action) => (
          <AddImageToPrompt
            action={action()}
            imageName={props.item.name}
            class="otk-task-image-add"
          />
        )}
      </Show>
    </div>
  );
}

export default function TaskImages(props: {
  members(): readonly Pick<
    TaskMember,
    "id" | "title" | "lamp" | "dependencies"
  >[];
  now(): number;
  connection: SidecarConnection;
  watch(listener: Parameters<ServerResources["observeIndex"]>[1]): () => void;
  open(input: ImageDialogInput): Promise<unknown>;
  showMessage(sessionID: string, messageID: string): Promise<void>;
  reportFailure(error: unknown): void;
  draftImages?: DraftImages;
  showDraft?(): Promise<void>;
}) {
  const model = createTaskImages({
    rpc: props.connection.rpc,
    reportFailure: props.reportFailure,
    factory: solidState,
  });
  const visibility = imageVisibility();
  let viewport!: HTMLDivElement;
  onSettled(() => {
    visibility.connect(viewport);
  });
  createEffect(props.members, (members) => void model.members(members));
  const unwatch = props.watch((change) => {
    if (
      change.structural ||
      change.ids.some((id) => props.members().some((m) => m.id === id))
    ) void model.load();
  });
  onCleanup(() => {
    model.dispose();
    visibility.dispose();
    unwatch();
  });
  const unsupported = () =>
    model.state.groups.length > 0 &&
    model.state.groups.every((group) => group.unsupported);
  const finding = () => model.state.groups.some((group) => !group.complete);
  const source = (id: string, item: TaskImageItem) => {
    if (item.path) {
      const parsed = imageSource(item.path);
      if (parsed?.kind === "web") return parsed.href;
      return inlineImageUrl(
        props.connection.base,
        id,
        parsed?.kind === "local" ? parsed.mention.path : item.path,
      );
    }
    return attachmentImageUrl(
      props.connection.base,
      id,
      item.messageID,
      item.partID,
    );
  };
  const credentialed = (item: TaskImageItem) =>
    !item.path || imageSource(item.path)?.kind !== "web";
  const draftImage = (position: ImagePosition): DraftImage => {
    const { group, item } = position;
    const url = source(group.id, item);
    return {
      key: JSON.stringify([
        props.connection.base.href,
        group.id,
        item.messageID,
        item.partID,
      ]),
      name: item.name,
      mime: item.mime,
      read: async () =>
        await upload(await readInlineImage(url, item.name, credentialed(item))),
    };
  };
  const open = (position: ImagePosition) => {
    model.select(position);
    const current = () => model.state.selected ?? position;
    return props.open({
      get name() {
        return current().item.name;
      },
      get url() {
        const { group, item } = current();
        return source(group.id, item);
      },
      get credentialed() {
        return credentialed(current().item);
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
          now: props.now(),
          text: item.text,
        };
      },
      get position() {
        return model.position();
      },
      step: model.step,
      addToPrompt: props.draftImages && ((close) =>
        props.draftImages!.action(
          () => draftImage(current()),
          async () => {
            close();
            await props.showDraft?.();
          },
        )),
      showMessage: () => {
        const { group, item } = current();
        return props.showMessage(group.id, item.messageID);
      },
    });
  };
  return (
    <section class="otk-task-images">
      <div class="otk-task-images-controls">
        <div
          class="otk-task-image-sources"
          role="group"
          aria-label="Image source"
        >
          <ImageAction
            label="Your images"
            selected={model.state.source === "attached"}
            description="Your images - show images you attached or pasted."
            run={() => model.source("attached")}
          >
            Your images
          </ImageAction>
          <ImageAction
            label="Agent images"
            selected={model.state.source === "tool"}
            description="Agent images - show images agents read."
            run={() => model.source("tool")}
          >
            Agent images
          </ImageAction>
        </div>
        <input
          type="search"
          aria-label="Filter by file name"
          placeholder="Filter by file name"
          maxlength={255}
          value={model.state.filter}
          {...tooltip("Filter by file name - narrow the current image list.")}
          onInput={(ev) => void model.filter(ev.currentTarget.value)}
        />
      </div>
      <ScrollRegion
        frameClass="otk-task-image-scroll"
        class="otk-task-image-groups"
        axis="y"
        ref={viewport}
      >
        <Show
          when={model.groups().length}
          fallback={
            <p class="otk-muted">
              {unsupported()
                ? "Images aren't available for this server."
                : finding() || model.state.loading
                ? "Finding older images..."
                : model.state.filter.trim()
                ? "No images match that file name."
                : model.state.source === "attached"
                ? "No images in this task yet. Images you attach or paste show up here."
                : "No images read by agents in this task yet."}
            </p>
          }
        >
          <For each={model.groups()} keyed={(g) => g.id}>
            {(group) => (
              <section class="otk-task-image-group" aria-label={group().title}>
                <Show when={props.members().length > 1}>
                  <header>
                    <StatusLight state={lamp(group().lamp)} small />
                    <strong>{group().title}</strong>
                    <span class="otk-task-image-count">
                      {group().count} {group().count === 1 ? "image" : "images"}
                    </span>
                  </header>
                </Show>
                <For
                  each={imageMessageBlocks(group())}
                  keyed={(items) =>
                    items[0].messageID}
                >
                  {(items) => (
                    <article>
                      <ImageAction
                        class="otk-task-image-message"
                        label="Show message"
                        description="Show message - jump to this message in the transcript."
                        run={() =>
                          props.showMessage(group().id, items()[0].messageID)}
                      >
                        <span class="otk-task-image-meta">
                          <strong>{imageWho(items()[0])}</strong>
                          <Clock
                            at={items()[0].created}
                            relativeTo={props.now()}
                          />
                        </span>
                        <Show when={items()[0].text}>
                          <span class="otk-task-image-text">
                            {items()[0].text}
                          </span>
                        </Show>
                      </ImageAction>
                      <div class="otk-task-image-tiles">
                        <For
                          each={items()}
                          keyed={(item) => item.partID}
                        >
                          {(item) => {
                            const position = () => ({
                              group: group(),
                              item: item(),
                            });
                            const add = props.draftImages?.action(() =>
                              draftImage(position())
                            );
                            return (
                              <ImageTile
                                item={item()}
                                rank={() =>
                                  model.index({ group: group(), item: item() })}
                                visibility={visibility}
                                credentialed={credentialed(item())}
                                src={source(group().id, item())}
                                open={() => open(position())}
                                add={add}
                              />
                            );
                          }}
                        </For>
                      </div>
                    </article>
                  )}
                </For>
                <Show when={group().next}>
                  <ImageAction
                    class="otk-task-image-older"
                    label={`Show ${
                      group().count - group().items.length
                    } older images`}
                    enabled={!group().loading}
                    description="Show older images - load the next page for this session."
                    run={() =>
                      model.older(group().id)}
                  >
                    Show {group().count - group().items.length} older images
                  </ImageAction>
                </Show>
                <ChromeMeta>
                  <FeedbackStatus
                    feedback={!group().complete
                      ? { kind: "pending", text: "Finding older images..." }
                      : undefined}
                  />
                </ChromeMeta>
              </section>
            )}
          </For>
        </Show>
      </ScrollRegion>
    </section>
  );
}
