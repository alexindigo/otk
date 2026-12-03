// SPDX-License-Identifier: LGPL-3.0-only
import "./TaskImages.css" with { type: "text" };
import {
  createSignal,
  createUniqueId,
  For,
  onCleanup,
  onSettled,
  Show,
} from "solid-js";
import {
  type DraftImages,
  type ImageGroup,
  imageMessageBlocks,
  type ImagePosition,
  imageWho,
  lamp,
  type TaskImages as TaskImagesOwner,
} from "@otk/client";
import type { TaskImageItem } from "@otk/protocol";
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
import PaneState from "./PaneState.tsx";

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
  state: TaskImagesOwner["state"];
  groups: ImageGroup[];
  multipleMembers: boolean;
  now(): number;
  thumbnail(position: ImagePosition): { src: string; credentialed: boolean };
  rank(position: ImagePosition): number;
  open(position: ImagePosition): Promise<unknown>;
  showMessage(sessionID: string, messageID: string): Promise<void>;
  add?(position: () => ImagePosition): ReturnType<DraftImages["action"]>;
  onSource(value: TaskImagesOwner["state"]["source"]): void;
  onFilter(value: string): void;
  onOlder(id: string): Promise<void>;
}) {
  const visibility = imageVisibility();
  let viewport!: HTMLDivElement;
  onSettled(() => {
    visibility.connect(viewport);
  });
  onCleanup(() => visibility.dispose());
  const outcome = () => props.state.list;
  const failure = () => {
    const list = outcome();
    return list.tag === "failed" ? list.cause : undefined;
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
            selected={props.state.source === "attached"}
            description="Your images - show images you attached or pasted."
            run={() => props.onSource("attached")}
          >
            Your images
          </ImageAction>
          <ImageAction
            label="Agent images"
            selected={props.state.source === "tool"}
            description="Agent images - show images agents read."
            run={() => props.onSource("tool")}
          >
            Agent images
          </ImageAction>
        </div>
        <input
          type="search"
          aria-label="Filter by file name"
          placeholder="Filter by file name"
          maxlength={255}
          value={props.state.filter}
          {...tooltip("Filter by file name - narrow the current image list.")}
          onInput={(ev) => props.onFilter(ev.currentTarget.value)}
        />
      </div>
      <ScrollRegion
        frameClass="otk-task-image-scroll"
        class="otk-task-image-groups"
        axis="y"
        ref={viewport}
      >
        <Show when={failure()}>
          {(feedback) => <PaneState placement="flow" feedback={feedback()} />}
        </Show>
        <Show when={outcome().tag === "loading"}>
          <PaneState
            placement="flow"
            feedback={{ kind: "pending", text: "Finding older images..." }}
          />
        </Show>
        <Show
          when={outcome().tag === "empty" || outcome().tag === "unsupported"}
        >
          <PaneState placement="flow">
            <p class="otk-muted">
              {outcome().tag === "unsupported"
                ? "Images aren't available for this server."
                : props.state.filter.trim()
                ? "No images match that file name."
                : props.state.source === "attached"
                ? "No images in this task yet. Images you attach or paste show up here."
                : "No images read by agents in this task yet."}
            </p>
          </PaneState>
        </Show>
        <For each={props.groups} keyed={(g) => g.id}>
          {(group) => (
            <section class="otk-task-image-group" aria-label={group().title}>
              <Show when={props.multipleMembers}>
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
                          const add = props.add?.(position);
                          const thumb = () =>
                            props.thumbnail(position());
                          return (
                            <ImageTile
                              item={item()}
                              rank={() => props.rank(position())}
                              visibility={visibility}
                              credentialed={thumb().credentialed}
                              src={thumb().src}
                              open={() => props.open(position())}
                              add={add}
                            />
                          );
                        }}
                      </For>
                    </div>
                  </article>
                )}
              </For>
              <Show when={group().next && group().paging?.tag !== "failed"}>
                <ImageAction
                  class="otk-task-image-older"
                  label={`Show ${
                    group().count - group().items.length
                  } older images`}
                  enabled={group().paging?.tag !== "loading"}
                  description="Show older images - load the next page for this session."
                  run={() => props.onOlder(group().id)}
                >
                  Show {group().count - group().items.length} older images
                </ImageAction>
              </Show>
              <ChromeMeta>
                <FeedbackStatus
                  feedback={(() => {
                    const { paging, complete } = group();
                    return paging?.tag === "failed"
                      ? paging.cause
                      : !complete
                      ? { kind: "pending", text: "Finding older images..." }
                      : undefined;
                  })()}
                />
              </ChromeMeta>
            </section>
          )}
        </For>
      </ScrollRegion>
    </section>
  );
}
