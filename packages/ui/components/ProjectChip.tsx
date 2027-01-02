// SPDX-License-Identifier: LGPL-3.0-only
import { createSignal, type Element, Show } from "solid-js";
import type { ActionControl } from "@otk/client";
import { errorFeedback, failureValue } from "@otk/client";
import type { CatalogProject, CatalogRepository } from "@otk/protocol";
import { copyText } from "../clipboard.ts";
import Menu from "./surface/Menu.tsx";
import MenuItem from "./surface/MenuItem.tsx";
import PickerTrigger from "./PickerTrigger.tsx";
import type { PopoverControl } from "./surface/Popover.tsx";
import FeedbackStatus from "./FeedbackStatus.tsx";
import { CopyIcon, SettingsIcon } from "./ChromeIcons.tsx";
import Icon from "./Icon.tsx";
import { projectAvatarFace } from "./project-avatar.ts";
import "./ProjectChip.css" with { type: "text" };

export function ProjectAvatar(
  props: {
    name: string;
    icon?: string;
    color?: string;
    size?: "control" | "compact";
    fallback?: "initial" | "none";
  },
): Element {
  const [failed, setFailed] = createSignal<string>();
  const face = () =>
    projectAvatarFace({
      name: props.name,
      src: props.icon,
      failed: failed(),
      fallback: props.fallback,
    });
  const initial = () => {
    const current = face();
    return current.kind === "initial" ? current.text : "";
  };
  return (
    <Show when={face().kind !== "none"}>
      <span
        class={["otk-project-avatar", {
          "has-color": !!props.color,
          "is-control-size": props.size === "control",
          "is-compact-size": props.size === "compact",
        }]}
        style={{ "--project-color": props.color }}
        aria-hidden="true"
      >
        <Show when={face().kind === "image"} fallback={initial()}>
          <img
            src={props.icon}
            alt=""
            onError={() => setFailed(props.icon)}
          />
        </Show>
      </span>
    </Show>
  );
}
export const FolderIcon = (props: { class?: string } = {}) => (
  <Icon size="inherit" class={props.class}>
    <path d="M3 7V5a2 2 0 0 1 2-2h5l2 3h7a2 2 0 0 1 2 2v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7Z" />
  </Icon>
);
const BranchIcon = () => (
  <Icon size="inherit">
    <circle cx="6" cy="5" r="2" />
    <circle cx="6" cy="19" r="2" />
    <circle cx="18" cy="5" r="2" />
    <path d="M6 7v10M18 7v2a4 4 0 0 1-4 4H6" />
  </Icon>
);
const MachineIcon = () => (
  <Icon size="inherit">
    <rect x="3" y="3" width="18" height="14" rx="2" />
    <path d="M8 21h8M12 17v4" />
  </Icon>
);
const ChangesIcon = () => (
  <Icon size="inherit">
    <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8l-6-6ZM14 2v6h6M8 13h8M8 17h5" />
  </Icon>
);

interface ProjectDetailEntry {
  value: string;
  icon: () => Element;
  copyLabel: "Copy path" | "Copy branch";
}

/** Data-only location presentation. Native vocabulary is supplied by the harness. */
export default function ProjectChip(props: {
  directory: string;
  name: string;
  leading?: Element;
  project?: CatalogProject;
  repository?: CatalogRepository;
  onOpen?(): void;
  onEdit?(ready: () => void): void;
  pending?: boolean;
}): Element {
  const name = () => props.name;
  let menu!: PopoverControl;
  const copyAction = (text: string): ActionControl => ({
    availability: () => ({ available: true }),
    subscribe: () => () => {},
    async run() {
      const target = { directory: props.directory, label: props.name };
      try {
        await copyText(text);
        menu.close();
        return { kind: "shown" };
      } catch (cause) {
        const facts = { actionLabel: "Copying project information", target };
        return {
          kind: "failed",
          feedback: failureValue(cause, facts) ||
            errorFeedback("The project information was not copied.", facts)!,
        };
      }
    },
  });
  const editAction: ActionControl = {
    availability: () => ({ available: true }),
    subscribe: () => () => {},
    run() {
      return new Promise((resolve) => {
        props.onEdit?.(() => menu.close());
        resolve({ kind: "shown" });
      });
    },
  };
  const submenu = (entry: ProjectDetailEntry) => (
    <MenuItem
      kind="submenu"
      label={entry.value}
      icon={entry.icon}
      tooltip={entry.copyLabel === "Copy path"
        ? "Checkout path - show the action to copy this path."
        : "Git branch - show the action to copy this branch name."}
    >
      <MenuItem
        kind="detail"
        icon={CopyIcon}
        label={entry.copyLabel}
        tooltip={entry.copyLabel === "Copy path"
          ? "Checkout path - copy the full directory path to the clipboard."
          : "Git branch - copy this branch name to the clipboard."}
        action={copyAction(entry.value)}
      />
    </MenuItem>
  );
  return (
    <span class="otk-project-chip">
      <Menu
        label={`Project: ${name()}`}
        tooltip="Current project - open the project details and actions."
        class="otk-project-chip-menu"
        triggerClass="otk-project-chip-trigger"
        trigger={
          <PickerTrigger
            kind="menu"
            leading={
              <>
                {props.leading}
                <ProjectAvatar
                  name={name()}
                  icon={props.project?.icon}
                  color={props.project?.color}
                  size="compact"
                  fallback="none"
                />
              </>
            }
            label={name()}
          />
        }
        control={(control) => menu = control}
        dismissOnAction={false}
        onOpen={props.onOpen}
        status={
          <Show when={props.pending}>
            <FeedbackStatus
              compact
              feedback={{
                kind: "pending",
                text: "Loading project settings...",
              }}
            />
          </Show>
        }
      >
        <div class="otk-project-chip-menu-content">
          <h2 class="otk-project-chip-menu-heading" title={name()}>
            <ProjectAvatar
              name={name()}
              icon={props.project?.icon}
              color={props.project?.color}
              fallback="none"
            />
            <span class="otk-control-label">{name()}</span>
          </h2>
          <Show when={props.project?.repository}>
            {(label) => (
              <MenuItem kind="fact" icon={FolderIcon} label={label()} />
            )}
          </Show>
          <Show when={props.repository?.branch}>
            {(branch) =>
              submenu({
                value: branch(),
                icon: BranchIcon,
                copyLabel: "Copy branch",
              })}
          </Show>
          <Show when={props.repository?.changes}>
            {(changes) => (
              <MenuItem kind="fact" icon={ChangesIcon} label={changes()} />
            )}
          </Show>
          <Show when={props.project?.machine}>
            {(label) => (
              <MenuItem kind="fact" icon={MachineIcon} label={label()} />
            )}
          </Show>
          <Show when={props.directory}>
            {(directory) =>
              submenu({
                value: directory(),
                icon: FolderIcon,
                copyLabel: "Copy path",
              })}
          </Show>
          <Show when={props.onEdit}>
            <MenuItem
              kind="detail"
              icon={SettingsIcon}
              label="Edit project"
              tooltip="Project settings - open the editor for this project's appearance."
              action={editAction}
            />
          </Show>
        </div>
      </Menu>
    </span>
  );
}
