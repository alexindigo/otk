// SPDX-License-Identifier: LGPL-3.0-only
import "./InlineImage.css" with { type: "text" };
import {
  createEffect,
  createMemo,
  createSignal,
  createUniqueId,
  type Element,
  For,
  Show,
  useContext,
} from "solid-js";
import {
  type ActionControl,
  type ClientImageFailure,
  type ImageFactLease,
  imageFactsLine,
  imageFolderDisplayPath,
  imageFolderGrantChoices,
  imageReason,
  type ImageSource,
  imageSource,
  inlineImageUrl,
  pictureSource,
} from "@otk/client";
import type {
  ImageRootGrantScope,
  InlineImageFact,
  TaskImageRef,
} from "@otk/protocol";
import type { FileTarget } from "../features/file-paths.tsx";
import { useContentIdentity } from "../features/transcript-context.tsx";
import { useCommandPorts } from "../keyboard/context.tsx";
import ActionButton from "./ActionButton.tsx";
import PathLink, { FilePathServices, PathContext } from "./PathLink.tsx";
import { contextTarget } from "./context-target.ts";
import ImageThumbnail from "./ImageThumbnail.tsx";
import PickerTrigger from "./PickerTrigger.tsx";
import { FolderIcon } from "./ChromeIcons.tsx";
import Menu from "./surface/Menu.tsx";
import MenuItem from "./surface/MenuItem.tsx";
import { imageRead } from "../features/image-reads.ts";
import type { ImageRead } from "@otk/client";

type ImageFact = Extract<InlineImageFact, { status: "image" }>;
type Failed =
  | Extract<InlineImageFact, { status: "unavailable" }>
  | ClientImageFailure;
type LocalSource = Extract<ImageSource, { kind: "local" }>;
const loadFailed: ClientImageFailure = {
  status: "unavailable",
  reason: "load-failed",
};
const unsupported: ClientImageFailure = {
  status: "unavailable",
  reason: "unsupported",
};

export interface AllowFolderMenu {
  readonly folder: string;
  readonly choices: readonly {
    readonly scope: ImageRootGrantScope;
    readonly label: string;
    readonly tooltip: string;
    readonly action: ActionControl;
  }[];
}

export function Unavailable(
  props: {
    alt: string;
    source: string;
    local?: LocalSource;
    fact: Failed;
    allowFolder?: AllowFolderMenu;
  },
) {
  const reason = () =>
    props.fact.reason === "load-failed"
      ? "Image unavailable"
      : imageReason(props.fact);
  return (
    <span class="otk-inline-image-unavailable" title={props.source}>
      <span
        class="otk-inline-image-label"
        role="img"
        aria-label={`${props.alt || "Image"}: ${reason()}`}
      >
        <svg
          viewBox="0 0 16 16"
          fill="none"
          stroke="currentColor"
          aria-hidden="true"
        >
          <rect x="2.4" y="3" width="11.2" height="10" rx="1.25" />
          <circle cx="6" cy="6" r="1" />
          <path d="m3 11 3-2.5 2 1L13 5m1-3L2 14" />
        </svg>
        <span class="otk-inline-image-copy">
          <span class="otk-inline-image-alt">{props.alt || "Image"}</span>
          <span class="otk-inline-image-reason">{reason()}</span>
        </span>
      </span>
      <Show when={props.local}>
        {(local) => (
          <code class="otk-inline-image-path">
            <PathLink mention={local().mention}>{props.source}</PathLink>
          </code>
        )}
      </Show>
      <Show when={props.fact.reason === "outside" && props.allowFolder}>
        {(allow) => (
          <span class="otk-inline-image-actions">
            <Menu
              label="Allow folder"
              title="Allow images from folder"
              triggerLabel={`Allow folder for ${props.alt || "Image"}`}
              trigger={
                <PickerTrigger kind="list">
                  <span>Allow folder</span>
                </PickerTrigger>
              }
              triggerClass="otk-pill otk-inline-image-allow"
              tooltip={`Allow folder - allow images from ${allow().folder} for a chosen scope.`}
              dismissOnAction
            >
              <MenuItem kind="fact" icon={FolderIcon} label={allow().folder} />
              <hr />
              <For each={allow().choices}>
                {(choice) => (
                  <MenuItem
                    kind="plain"
                    label={choice.label}
                    tooltip={choice.tooltip}
                    action={choice.action}
                  />
                )}
              </For>
            </Menu>
          </span>
        )}
      </Show>
    </span>
  );
}

function Picture(props: {
  alt: string;
  name: string;
  file?: ImageFact;
  target?: FileTarget;
  action: ActionControl;
  read: ImageRead;
}) {
  const id = `inline-image-${createUniqueId()}`;
  const bind = props.target &&
    contextTarget(() => ({ kind: "file", data: props.target! }));
  createEffect(() => props.read, (read) => read.retain());
  return (
    <ImageThumbnail
      state={props.read.state}
      alt={props.alt}
      width={props.file?.width}
      height={props.file?.height}
      loading="lazy"
      onDemand={props.read.start}
      onLoad={(attempt) => props.read.loaded(attempt)}
      onError={(attempt) => props.read.failed(attempt)}
      frame={(image) => (
        <ActionButton
          id={id}
          class="otk-inline-image"
          inline={{ popup: "dialog" }}
          label={`Open image: ${props.alt || props.name}`}
          tooltip={`Image ${
            props.alt || props.name
          } - open the full image preview.`}
          ref={bind}
          action={props.action}
        >
          {image}
        </ActionButton>
      )}
    />
  );
}

export default function InlineImage(
  props: { src: string; alt: string; picture?: TaskImageRef },
): Element {
  const identity = useContentIdentity();
  const paths = useContext(PathContext);
  const services = useContext(FilePathServices);
  const { commands } = useCommandPorts();
  const source = createMemo(() => imageSource(props.src, paths?.style));
  const sidecarId = () => identity.sidecarId ?? "local";
  const shared = createMemo(() =>
    props.picture && identity.sessionID && services?.api
      ? pictureSource(
        services.api(sidecarId()),
        identity.sessionID,
        props.picture,
      )
      : undefined
  );
  const [lease, setLease] = createSignal<ImageFactLease>();
  const local = createMemo(() => {
    const value = source();
    return !shared() && value?.kind === "local" ? value : undefined;
  });
  const external = () => {
    const value = source();
    return value && value.kind !== "local" ? value : undefined;
  };
  createEffect(() => {
    const mention = local()?.mention;
    const sessionID = identity.sessionID;
    if (!mention || !sessionID || !services || paths?.streaming) return;
    return { path: mention.path, id: sidecarId(), sessionID };
  }, (input) => {
    const value = input &&
      services?.facts(input.id).image(input.sessionID, input.path);
    setLease(() => value);
    return value?.release;
  });
  const fact = () =>
    local() && (!services?.api || !identity.sessionID)
      ? unsupported
      : lease()?.();
  const target = (): FileTarget | undefined => {
    const current = fact();
    const mention = local()?.mention;
    const sessionID = identity.sessionID;
    if (
      current?.status !== "image" || !mention || !sessionID || !services?.api
    ) return;
    const { path, resolved, name, size } = current;
    return {
      sidecarId: sidecarId(),
      sessionID,
      mention,
      fact: { path, status: "file", resolved, size, preview: "image" },
      image: {
        url: inlineImageUrl(services.api(sidecarId()), sessionID, path),
        name,
        facts: imageFactsLine(current),
      },
    };
  };
  const allowFolder = (): AllowFolderMenu | undefined => {
    const current = fact();
    const mention = local()?.mention;
    const sessionID = identity.sessionID;
    if (
      current?.status !== "unavailable" || current.reason !== "outside" ||
      !mention || !sessionID || !services
    ) return undefined;
    const folder = imageFolderDisplayPath(mention.path);
    if (!folder) return undefined;
    const scopeContext = services.imageScopeContext?.(
      sidecarId(),
      sessionID,
      identity.directory,
    ) ?? {};
    return {
      folder,
      choices: imageFolderGrantChoices({ folder, ...scopeContext }).map((
        choice,
      ) => ({
        scope: choice.scope,
        label: choice.label,
        tooltip: choice.tooltip,
        action: commands.control(
          "file.allowFolder",
          {
            sidecarId: sidecarId(),
            sessionID,
            path: mention.path,
            scope: choice.scope,
            programAvailable: choice.programAvailable,
          },
          {
            target: {
              label: folder,
              sidecarId: sidecarId(),
              sessionID,
            },
            shown: () => true,
            unshown: "The folder could not be allowed.",
            recovery: "Try allowing the folder again.",
          },
        ),
      })),
    };
  };
  const openImage = (
    name: string,
    url: string,
    file?: FileTarget,
    pictureRead?: ImageRead,
  ) =>
    commands.control(
      file ? "file.open" : "dialog.open",
      file ?? { id: "image", input: { name, url, pictureRead } },
      {
        target: {
          label: name,
          sidecarId: sidecarId(),
          sessionID: identity.sessionID,
        },
        shown: () => true,
        unshown: "The image preview did not open.",
        recovery: "Try opening the image again.",
      },
    );
  return (
    <Show
      when={shared()}
      fallback={
        <Show
          when={local()}
          fallback={
            <Show
              when={external()}
              fallback={
                <Unavailable
                  alt={props.alt}
                  source={props.src}
                  fact={loadFailed}
                />
              }
            >
              {(value) => (
                <Picture
                  alt={props.alt}
                  name={props.alt || "Image"}
                  action={openImage(props.alt || "Image", value().href)}
                  read={imageRead(commands, { src: value().href })}
                />
              )}
            </Show>
          }
        >
          {(value) => (
            <Show
              when={target()}
              fallback={
                <Show
                  when={fact()?.status === "unavailable"
                    ? fact() as Failed
                    : undefined}
                  fallback={
                    <span
                      class="otk-inline-image is-pending"
                      aria-hidden="true"
                    />
                  }
                >
                  {(unavailable) => (
                    <Unavailable
                      alt={props.alt}
                      source={props.src}
                      local={value()}
                      fact={unavailable()}
                      allowFolder={allowFolder()}
                    />
                  )}
                </Show>
              }
            >
              {(file) => (
                <Picture
                  alt={props.alt}
                  name={file().image!.name}
                  file={fact() as ImageFact}
                  target={file()}
                  action={openImage(
                    file().image!.name,
                    file().image!.url,
                    file(),
                  )}
                  read={imageRead(commands, {
                    src: file().image!.url,
                    credentialed: true,
                  })}
                />
              )}
            </Show>
          )}
        </Show>
      }
    >
      {(value) => {
        const read = () => imageRead(commands, value());
        return (
          <Picture
            alt={props.alt}
            name={props.alt || "Image"}
            action={openImage(
              props.alt || "Image",
              value().src,
              undefined,
              read(),
            )}
            read={read()}
          />
        );
      }}
    </Show>
  );
}
