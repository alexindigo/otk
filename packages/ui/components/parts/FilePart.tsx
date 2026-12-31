// SPDX-License-Identifier: LGPL-3.0-only
import { tooltip } from "../tooltip.ts";
import "./FilePart.css" with { type: "text" };
import { createEffect, Show, useContext } from "solid-js";
import type { PartRegistry } from "../../registries/renderers.ts";
import type { DialogRegistry } from "../../registries/shell.ts";
import { ownedAction, useCommandPorts } from "../../keyboard/context.tsx";
import ImageView from "../ImageView.tsx";
import { FileDialogActions, FileDialogFacts } from "../FileDialogParts.tsx";
import type { FileTarget } from "../../features/file-paths.tsx";
import { useContentIdentity } from "../../features/transcript-context.tsx";
import type { EntityLamp } from "@otk/protocol";
import StatusLight from "../StatusLight.tsx";
import ImageAction from "../ImageAction.tsx";
import Clock from "../Clock.tsx";
import {
  type DraftImages,
  type ImageRead,
  lamp,
  lampRunning,
  messageImageSource,
} from "@otk/client";
import AddImageToPrompt from "../AddImageToPrompt.tsx";
import { FilePathServices } from "../PathLink.tsx";
import { imageRead } from "../../features/image-reads.ts";
import ImageThumbnail from "../ImageThumbnail.tsx";

export interface ImageDialogInput {
  name: string;
  url: string;
  path?: string;
  facts?: string;
  metadata?: { mime: string; size?: number };
  target?: FileTarget;
  credentialed?: boolean;
  pictureRead?: ImageRead;
  context?: {
    title: string;
    lamp: EntityLamp;
    who: string;
    created: number;
    text?: string;
  };
  position?: { index: number; total: number };
  step?(delta: -1 | 1): Promise<void>;
  showMessage?(): Promise<void>;
  addToPrompt?(close: () => void): ReturnType<DraftImages["action"]>;
  removeFromPrompt?(close: () => void): void;
  ended?(): void;
}
export function registerImageDialog(dialogs: DialogRegistry): void {
  dialogs.register<ImageDialogInput>({
    id: "image",
    size: "editor",
    contentScroll: true,
    focusReturn: "origin",
    title: (input) => input.name,
    ended: (input) => input.ended?.(),
    component: (props) => <ImageDialogBody input={props.input} />,
    actions: (props) => (
      <ImageDialogActions input={props.input} close={props.close} />
    ),
  });
}

function ImageDialogBody(props: { input: ImageDialogInput }) {
  const { commands } = useCommandPorts();
  const read = () =>
    props.input.pictureRead ?? imageRead(commands, {
      src: props.input.url,
      credentialed: props.input.credentialed ?? !!props.input.target?.image,
    });
  return (
    <div class="otk-image-dialog-body">
      <Show
        when={props.input.path}
        fallback={props.input.facts && (
          <p class="otk-image-dialog-facts">{props.input.facts}</p>
        )}
      >
        {(path) => <FileDialogFacts path={path()} facts={props.input.facts} />}
      </Show>
      <ImageView
        metadata={props.input.metadata}
        src={props.input.url}
        name={props.input.name}
        credentialed={props.input.credentialed ?? !!props.input.target?.image}
        read={read()}
        openTab={!props.input.target}
      />
      <Show when={props.input.context}>
        {(context) => (
          <div class="otk-image-dialog-context">
            <strong>
              <StatusLight
                state={lamp(context().lamp)}
                running={lampRunning(context().lamp)}
                small
              />
              {context().title}
            </strong>
            <span>
              {context().who} <Clock at={context().created} />
            </span>
            <Show when={context().text}>
              <span>{context().text}</span>
            </Show>
          </div>
        )}
      </Show>
    </div>
  );
}

function ImageDialogActions(props: { input: ImageDialogInput; close(): void }) {
  return (
    <Show
      when={props.input.position}
      fallback={
        <Show
          when={props.input.removeFromPrompt}
          fallback={
            <Show when={props.input.target}>
              {(target) => (
                <FileDialogActions target={target()} name={props.input.name} />
              )}
            </Show>
          }
        >
          {(remove) => (
            <ImageAction
              label="Remove from prompt"
              class="otk-image-dialog-action"
              description="Remove from prompt - remove this image from your draft."
              run={() => remove()(props.close)}
            >
              Remove from prompt
            </ImageAction>
          )}
        </Show>
      }
    >
      {(position) => (
        <div class="otk-image-dialog-actions">
          <ImageAction
            class="otk-image-dialog-step otk-icon-button"
            label="Previous"
            description="Previous - open the previous image."
            enabled={position().index > 1}
            run={() => props.input.step?.(-1)}
          >
            <svg viewBox="0 0 16 16" aria-hidden="true">
              <path d="m10 3-5 5 5 5" />
            </svg>
          </ImageAction>
          <span aria-live="polite">
            {position().index} of {position().total}
          </span>
          <ImageAction
            class="otk-image-dialog-step otk-icon-button"
            label="Next"
            description="Next - open the next image."
            enabled={position().index < position().total}
            run={() => props.input.step?.(1)}
          >
            <svg viewBox="0 0 16 16" aria-hidden="true">
              <path d="m6 3 5 5-5 5" />
            </svg>
          </ImageAction>
          <div class="otk-image-dialog-footer-tools">
            <Show when={props.input.addToPrompt?.(props.close)}>
              {(action) => (
                <AddImageToPrompt
                  action={action()}
                  class="otk-image-dialog-add"
                />
              )}
            </Show>
            <ImageAction
              label="Show message"
              class="otk-image-dialog-action"
              description="Show message - jump to this message in the transcript."
              run={() => props.input.showMessage?.()}
            >
              Show message
            </ImageAction>
          </div>
        </div>
      )}
    </Show>
  );
}
export function registerFilePart(parts: PartRegistry): void {
  parts.registerTyped(
    "file",
    (props) => {
      const { commands } = useCommandPorts();
      const identity = useContentIdentity();
      const services = useContext(FilePathServices);
      const source = () =>
        messageImageSource(
          props.part,
          services?.api && identity.sessionID
            ? {
              api: services.api(identity.sidecarId ?? "local"),
              sessionID: identity.sessionID,
            }
            : undefined,
        );
      const read = () => imageRead(commands, source()!);
      createEffect(() => source() && read(), (read) => read?.retain());
      const open = ownedAction("image.open", () =>
        commands.run("dialog.open", {
          id: "image",
          input: {
            name: props.part.name,
            url: source()?.stored ?? source()?.src,
            pictureRead: read(),
          },
        }));
      return (
        <Show
          when={props.part.mime.startsWith("image/") && source()}
          fallback={
            <span class="otk-chip" title={props.part.path}>
              {props.part.mime === "application/x-directory"
                ? "Directory"
                : "File"}: <span class="otk-path">{props.part.name}</span>
            </span>
          }
        >
          <ImageThumbnail
            state={read().state}
            alt={props.part.name}
            onDemand={read().start}
            onLoad={(attempt) => read().loaded(attempt)}
            onError={(attempt) => read().failed(attempt)}
            frame={(image) => (
              <button
                {...tooltip(
                  `File ${props.part.name} - open this attachment's preview.`,
                )}
                type="button"
                id={`otk-file-image-${
                  encodeURIComponent(JSON.stringify([
                    identity.sidecarId,
                    identity.sessionID,
                    identity.messageID,
                    props.part.id,
                  ]))
                }`}
                class="otk-file-image"
                aria-label={`Open image: ${props.part.name}`}
                onClick={() => void open()}
              >
                {image}
              </button>
            )}
          />
        </Show>
      );
    },
  );
}
