// SPDX-License-Identifier: LGPL-3.0-only
export function ContainerIcon(props: IconProps = {}) {
  return (
    <Icon size={props.size} class={props.class}>
      <path
        stroke-linejoin="round"
        d="M12 3 21 8v8l-9 5-9-5V8l9-5Zm0 10 9-5M12 13 3 8m9 5v8"
      />
    </Icon>
  );
}
// Tabler Icons, outline/baby-carriage.svg (MIT): https://tabler.io/icons/icon/baby-carriage
export function BabyIcon(props: IconProps = {}) {
  return (
    <Icon size={props.size} class={props.class}>
      <path d="M6 19a2 2 0 1 0 4 0a2 2 0 1 0 -4 0" />
      <path d="M16 19a2 2 0 1 0 4 0a2 2 0 1 0 -4 0" />
      <path d="M2 5h2.5l1.632 4.897a6 6 0 0 0 5.693 4.103h2.675a5.5 5.5 0 0 0 0 -11h-.5v6" />
      <path d="M6 9h14" />
      <path d="M9 17l1 -3" />
      <path d="M16 14l1 3" />
    </Icon>
  );
}
export const pluginIcons = { baby: BabyIcon };
import PluginSvgIcon from "./PluginSvgIcon.tsx";

/** Approved SVG bytes borrow the same foreground as built-in artwork. */
export function PluginPanelIcon(
  props: IconProps & { name: string; dataUri?: string },
) {
  const builtin = pluginIcons[props.name as keyof typeof pluginIcons];
  return props.dataUri
    ? (
      <PluginSvgIcon
        dataUri={props.dataUri}
        size={props.size}
        class={props.class}
      />
    )
    : builtin?.({ size: props.size, class: props.class });
}

export function ServerIcon(props: IconProps = {}) {
  return (
    <Icon size={props.size} class={props.class}>
      <rect x="4" y="4" width="16" height="7" rx="2" />
      <rect x="4" y="13" width="16" height="7" rx="2" />
      <path d="M8 7.5h.1M8 16.5h.1m4 0h4m-4-9h4" />
    </Icon>
  );
}
import type { Element } from "solid-js";
import { Show } from "solid-js";
import SvgIcon, { type IconProps } from "./Icon.tsx";
function Icon(props: IconProps & { children: Element }): Element {
  return (
    <SvgIcon
      size={props.size}
      class={props.class}
    >
      {props.children}
    </SvgIcon>
  );
}
export const GapIcon = (props: IconProps = {}) => (
  <Icon size={props.size} class={props.class}>
    <g fill="currentColor" stroke="none">
      <circle cx="12" cy="5" r="1.85" />
      <circle cx="12" cy="12" r="1.85" />
      <circle cx="12" cy="19" r="1.85" />
    </g>
  </Icon>
);
export const ImagesIcon = (props: IconProps = {}) => (
  <Icon size={props.size} class={props.class}>
    <rect x="3" y="5" width="18" height="14" rx="2" />
    <circle cx="9" cy="10" r="1.5" />
    <path d="m21 15-4.5-4.5L8 19" />
  </Icon>
);
export const MoreIcon = (props: IconProps = {}) => (
  <Icon size={props.size} class={props.class}>
    <g fill="currentColor" stroke="none">
      <circle cx="5" cy="12" r="1.6" />
      <circle cx="12" cy="12" r="1.6" />
      <circle cx="19" cy="12" r="1.6" />
    </g>
  </Icon>
);
// Tabler Icons, outline/credits.svg (MIT): https://tabler.io/icons/icon/credits
export const CreditsIcon = (props: IconProps = {}) => (
  <Icon size={props.size} class={props.class}>
    <g stroke-width="2">
      <path d="M3 14a6 2 0 1 0 12 0a6 2 0 1 0 -12 0" />
      <path d="M3 14v5c0 1.105 2.686 2 6 2s6 -.895 6 -2v-5" />
      <path d="M9 5a6 2 0 1 0 12 0a6 2 0 1 0 -12 0" />
      <path d="M9 5v3" />
      <path d="M18.365 11.656c1.59 -.36 2.635 -.966 2.635 -1.656v-5" />
    </g>
  </Icon>
);
export const ArrowLeftIcon = (props: IconProps = {}) => (
  <Icon size={props.size} class={props.class}>
    <path d="m11 18-6-6 6-6M19 12H5" />
  </Icon>
);
export const ArrowRightIcon = (props: IconProps = {}) => (
  <Icon size={props.size} class={props.class}>
    <path d="m13 6 6 6-6 6M5 12h14" />
  </Icon>
);
export const PanelLeftIcon = (props: IconProps = {}) => (
  <Icon size={props.size} class={props.class}>
    <rect x="3" y="3" width="18" height="18" rx="2" />
    <path d="M9 3v18" />
  </Icon>
);
export const PanelRightIcon = (props: IconProps = {}) => (
  <Icon size={props.size} class={props.class}>
    <rect x="3" y="3" width="18" height="18" rx="2" />
    <path d="M15 3v18" />
  </Icon>
);
export const PlusIcon = (props: IconProps = {}) => (
  <Icon size={props.size} class={props.class}>
    <path d="M5 12h14M12 5v14" />
  </Icon>
);
export const MapIcon = (props: IconProps = {}) => (
  <Icon size={props.size} class={props.class}>
    <path
      stroke-linejoin="round"
      d="m3 5 6-2 6 2 6-2v16l-6 2-6-2-6 2V5Zm6-2v16m6-14v16"
    />
  </Icon>
);
export const ReloadIcon = (props: IconProps = {}) => (
  <Icon size={props.size} class={props.class}>
    <path d="M20 5v5h-5m5 0a8 8 0 1 0-.9 7" />
  </Icon>
);
export const TerminalIcon = (props: IconProps = {}) => (
  <Icon size={props.size} class={props.class}>
    <rect x="3" y="4" width="18" height="16" rx="2" />
    <path d="m7 9 3 3-3 3M13 15h4" />
  </Icon>
);
export const ReconnectIcon = (props: IconProps = {}) => (
  <Icon size={props.size} class={props.class}>
    <path d="M20 7v5h-5M4.9 10a7.5 7.5 0 0 1 13-3L20 12m-1 3a7.5 7.5 0 0 1-13.7 1" />
  </Icon>
);
export const RobotIcon = (props: IconProps = {}) => (
  <Icon size={props.size} class={props.class}>
    <rect x="4" y="7" width="16" height="13" rx="3" />
    <path d="M12 7V3m-2 0h4M2 12v3m20-3v3M9 16h6" />
    <g fill="currentColor" stroke="none">
      <circle cx="9" cy="12" r="1.25" />
      <circle cx="15" cy="12" r="1.25" />
    </g>
  </Icon>
);
export const ExpandIcon = (props: IconProps = {}) => (
  <Icon size={props.size} class={props.class}>
    <path d="M8 3H3v5m13-5h5v5M3 16v5h5m13-5v5h-5M3 3l6 6m12-6-6 6M3 21l6-6m12 6-6-6" />
  </Icon>
);
export const CollapseIcon = (props: IconProps = {}) => (
  <Icon size={props.size} class={props.class}>
    <path d="M3 9h6V3m6 0v6h6M9 21v-6H3m18 0h-6v6M3 3l6 6m12-6-6 6M3 21l6-6m12 6-6-6" />
  </Icon>
);
export const SearchIcon = (props: IconProps = {}) => (
  <Icon size={props.size} class={props.class}>
    <circle cx="11" cy="11" r="7" />
    <path d="m20 20-3.5-3.5" />
  </Icon>
);
export const SettingsIcon = (props: IconProps = {}) => (
  <Icon size={props.size} class={props.class}>
    <path d="M20 7h-9M14 17H5" />
    <circle cx="17" cy="17" r="3" />
    <circle cx="7" cy="7" r="3" />
  </Icon>
);
export const KeyboardIcon = (props: IconProps = {}) => (
  <Icon size={props.size} class={props.class}>
    <rect x="2" y="6" width="20" height="12" rx="2" />
    <path d="M6 10h.01M10 10h.01M14 10h.01M18 10h.01M7 14h10" />
  </Icon>
);
export const ChevronIcon = (props: IconProps & { left?: boolean } = {}) => (
  <Icon size={props.size} class={props.class}>
    <path d={props.left ? "m15 6-6 6 6 6" : "m9 18 6-6-6-6"} />
  </Icon>
);
export const ChevronDownIcon = (props: IconProps = {}) => (
  <Icon size={props.size} class={props.class}>
    <path d="m6 9 6 6 6-6" />
  </Icon>
);
export const StarIcon = (props: IconProps & { filled: boolean }) => (
  <Icon size={props.size} class={props.class}>
    <path
      d="m12 3 2.8 5.7 6.2.9-4.5 4.4 1.1 6.2-5.6-3-5.6 3 1.1-6.2L3 9.6l6.2-.9Z"
      fill={props.filled ? "currentColor" : "none"}
    />
  </Icon>
);
export const SessionsIcon = (props: IconProps = {}) => (
  <Icon size={props.size} class={props.class}>
    <path d="M21 12h-8M21 6H8M21 18h-8M3 6v4a2 2 0 0 0 2 2h3M3 10v6a2 2 0 0 0 2 2h3" />
  </Icon>
);
export const ActivityIcon = (props: IconProps = {}) => (
  <Icon size={props.size} class={props.class}>
    <circle cx="12" cy="12" r="8" />
    <path d="M12 7v5l3 2" />
  </Icon>
);
export const WorkLogIcon = (props: IconProps = {}) => (
  <Icon size={props.size} class={props.class}>
    <rect x="5" y="3" width="14" height="18" rx="2" />
    <path d="M9 8h6m-6 4h6m-6 4h6" />
  </Icon>
);
export const TimelineIcon = (props: IconProps = {}) => (
  <Icon size={props.size} class={props.class}>
    <path d="M6 3v18M11 5h10M11 12h10M11 19h10" />
    <circle cx="6" cy="5" r="2" />
    <circle cx="6" cy="12" r="2" />
    <circle cx="6" cy="19" r="2" />
  </Icon>
);
export const ShieldCheckIcon = (props: IconProps = {}) => (
  <Icon size={props.size} class={props.class}>
    <path d="m12 3 8 3v6c0 4-4 7-8 9-4-2-8-5-8-9V6l8-3Z" />
    <path d="m8 12 3 3 5-6" />
  </Icon>
);
export const ShieldXIcon = (props: IconProps = {}) => (
  <Icon size={props.size} class={props.class}>
    <path d="m12 3 8 3v6c0 4-4 7-8 9-4-2-8-5-8-9V6l8-3Z" />
    <path d="m9 9 6 6m0-6-6 6" />
  </Icon>
);
export const ShieldAlertIcon = (props: IconProps = {}) => (
  <Icon size={props.size} class={props.class}>
    <path d="m12 3 8 3v6c0 4-4 7-8 9-4-2-8-5-8-9V6l8-3Z" />
    <path d="M12 8v4m0 4h.01" />
  </Icon>
);
export const RadioMarkIcon = (props: IconProps & { checked: boolean }) => (
  <Icon size={props.size} class={props.class}>
    <circle cx="12" cy="12" r="9.45" />
    <Show when={props.checked}>
      <circle cx="12" cy="12" r="5.1" fill="currentColor" stroke="none" />
    </Show>
  </Icon>
);
export const CheckboxMarkIcon = (
  props: IconProps & { checked: boolean },
) => (
  <Icon size={props.size} class={props.class}>
    <rect
      x="3"
      y="3"
      width="18"
      height="18"
      rx="2"
      fill={props.checked ? "currentColor" : "none"}
    />
    <Show when={props.checked}>
      <g>
        <circle
          class="otk-checkbox-dot"
          cx="12"
          cy="12"
          r="5"
          fill="var(--otk-cta-label)"
          stroke="none"
        />
      </g>
    </Show>
  </Icon>
);
export const TaskStatusIcon = (props: IconProps & { checked: boolean }) => (
  <Icon size={props.size} class={props.class}>
    <rect x="3" y="3" width="18" height="18" rx="2" />
    <Show when={props.checked}>
      <path d="m8 12 3 3 5-6" />
    </Show>
  </Icon>
);
export const CopyIcon = (props: IconProps = {}) => (
  <Icon size={props.size} class={props.class}>
    <rect x="9" y="9" width="12" height="12" rx="2" />
    <path d="M5 15H4a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v1" />
  </Icon>
);
export const ClipboardIcon = (props: IconProps = {}) => (
  <Icon size={props.size} class={props.class}>
    <rect x="8" y="3" width="8" height="4" rx="1" />
    <path d="M8 5H6a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7a2 2 0 0 0-2-2h-2M8 12h8m-8 4h6" />
  </Icon>
);
export const FileIcon = (props: IconProps = {}) => (
  <Icon size={props.size} class={props.class}>
    <path d="M13 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V10l-7-7Zm0 0v7h7" />
  </Icon>
);
export const PersonIcon = (props: IconProps = {}) => (
  <Icon size={props.size} class={props.class}>
    <circle cx="12" cy="7" r="3" />
    <path d="M5 21v-2a5 5 0 0 1 5-5h4a5 5 0 0 1 5 5v2" />
  </Icon>
);
export const AttachIcon = (props: IconProps = {}) => (
  <Icon size={props.size} class={props.class}>
    <path d="m21 11-8.6 8.6a5.5 5.5 0 0 1-7.8-7.8l8.6-8.6a3.7 3.7 0 0 1 5.2 5.2l-8.6 8.6a1.8 1.8 0 0 1-2.6-2.6L15 6.5" />
  </Icon>
);
export const CheckIcon = (props: IconProps = {}) => (
  <Icon size={props.size} class={props.class}>
    <path d="m5 12 4 4L19 6" />
  </Icon>
);
export const AlertIcon = (props: IconProps = {}) => (
  <Icon size={props.size} class={props.class}>
    <circle cx="12" cy="12" r="9" />
    <path d="M12 8v4m0 4h.01" />
  </Icon>
);
export const SendIcon = (props: IconProps = {}) => (
  <Icon size={props.size} class={props.class}>
    <path d="m6 11 6-6 6 6M12 19V5" />
  </Icon>
);
export const CheckAllIcon = (props: IconProps = {}) => (
  <Icon size={props.size} class={props.class}>
    <path d="M18 6 7 17l-5-5" />
    <path d="m22 10-7.5 7.5L13 16" />
  </Icon>
);
export const StopIcon = (props: IconProps = {}) => (
  <Icon
    size={props.size}
    class={["otk-stop-icon", props.class].filter(Boolean).join(" ")}
  >
    <rect
      x="6"
      y="6"
      width="12"
      height="12"
      rx="2"
      fill="currentColor"
      stroke="none"
    />
  </Icon>
);
export const PencilIcon = (props: IconProps = {}) => (
  <Icon size={props.size} class={props.class}>
    <path d="m16 4 4 4M3 21l5-1L21 7a2.8 2.8 0 0 0-4-4L4 16l-1 5Z" />
  </Icon>
);
export const ForkIcon = (props: IconProps = {}) => (
  <Icon size={props.size} class={props.class}>
    <circle cx="7" cy="5" r="2" />
    <circle cx="17" cy="5" r="2" />
    <circle cx="7" cy="19" r="2" />
    <path d="M7 7v10M17 7v2a4 4 0 0 1-4 4H7" />
  </Icon>
);
export const CloseIcon = (props: IconProps = {}) => (
  <Icon size={props.size} class={props.class}>
    <path d="m6 6 12 12M18 6 6 18" />
  </Icon>
);
export const ToolIcon = (props: IconProps = {}) => (
  <Icon size={props.size} class={props.class}>
    <path d="m12 3 9 9-9 9-9-9Z" />
  </Icon>
);
export const FetchIcon = (props: IconProps = {}) => (
  <Icon size={props.size} class={props.class}>
    <path d="M12 3v12m-5-5 5 5 5-5M4 17v4h16v-4" />
  </Icon>
);
export const QuestionIcon = (props: IconProps = {}) => (
  <Icon size={props.size} class={props.class}>
    <circle cx="12" cy="12" r="9" />
    <path d="M9 9a3 3 0 0 1 6 0c0 2-3 2-3 4M12 17h.01" />
  </Icon>
);
export const SkillIcon = (props: IconProps = {}) => (
  <Icon size={props.size} class={props.class}>
    <path d="M3.5 8.5 8.5 3.5 11 6 6 11ZM8.5 8.5 20 20" />
    <path d="M17.2 3.4 15.5 5.1 18.9 8.5 20.6 6.8a3.82 3.82 0 1 1-3.4-3.4ZM14.1 9.9 4 20" />
  </Icon>
);
export const DelegateIcon = (props: IconProps = {}) => (
  <Icon size={props.size} class={props.class}>
    <path d="M5 3v8a4 4 0 0 0 4 4h11m-5-5 5 5-5 5" />
  </Icon>
);
export const TasksIcon = (props: IconProps = {}) => (
  <Icon size={props.size} class={props.class}>
    <rect x="3" y="3" width="18" height="18" rx="2" />
    <path d="m7 12 3 3 7-7" />
  </Icon>
);
export const RevertIcon = (props: IconProps = {}) => (
  <Icon size={props.size} class={props.class}>
    <path
      d="M3 10h11a7 7 0 0 1 0 14M3 10l5-5M3 10l5 5"
      transform="translate(0 -3)"
    />
  </Icon>
);
// Tabler Icons, outline/cube-plus.svg (MIT): https://tabler.io/icons/icon/cube-plus
export function CubePlusIcon(props: IconProps & { marker?: boolean } = {}) {
  return (
    <Icon size={props.size} class={props.class}>
      <path
        d={props.marker
          ? "M21 8v8a2 2 0 0 1 -1 1.7l-7 4a2 2 0 0 1 -2 0l-7 -4a2 2 0 0 1 -1 -1.7v-8a2 2 0 0 1 1 -1.7l7 -4a2 2 0 0 1 2 0l7 4a2 2 0 0 1 1 1.7"
          : "M21 12.5v-4.509a1.98 1.98 0 0 0 -1 -1.717l-7 -4.008a2.016 2.016 0 0 0 -2 0l-7 4.007c-.619 .355 -1 1.01 -1 1.718v8.018c0 .709 .381 1.363 1 1.717l7 4.008a2.016 2.016 0 0 0 2 0"}
      />
      <path d="M12 22v-10M12 12l8.73 -5.04M3.27 6.96l8.73 5.04" />
      {!props.marker && <path d="M16 19h6M19 16v6" />}
    </Icon>
  );
}

// Tabler Icons, outline/footsteps.svg (MIT): https://tabler.io/icons/icon/footsteps
export const FootstepsIcon = (props: IconProps = {}) => (
  <Icon size={props.size} class={props.class}>
    <path d="M4 16.5a2.5 2.5 0 0 0 5 0a1.5 1.5 0 0 0 -1.5 -1.5h-2a1.5 1.5 0 0 0 -1.5 1.5" />
    <path d="M15 18.5a2.5 2.5 0 0 0 5 0a1.5 1.5 0 0 0 -1.5 -1.5h-2a1.5 1.5 0 0 0 -1.5 1.5" />
    <path d="M8.52 12h-4.04c-.348 0 -.678 -.179 -.823 -.496c-1.326 -2.904 -.774 -8.504 2.843 -8.504s4.17 5.6 2.843 8.504c-.145 .317 -.475 .496 -.824 .496" />
    <path d="M19.52 14h-4.04c-.348 0 -.678 -.179 -.823 -.496c-1.326 -2.904 -.774 -8.504 2.843 -8.504s4.17 5.6 2.843 8.504c-.145 .317 -.475 .496 -.824 .496" />
  </Icon>
);

export const FolderIcon = (props: IconProps = {}) => (
  <Icon size={props.size} class={props.class}>
    <path d="M3 7V5a2 2 0 0 1 2-2h5l2 3h7a2 2 0 0 1 2 2v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7Z" />
  </Icon>
);

// Tabler Icons, outline/zoom-out.svg (MIT): https://tabler.io/icons/icon/zoom-out
export const ZoomOutIcon = (props: IconProps = {}) => (
  <Icon size={props.size} class={props.class}>
    <circle cx="10" cy="10" r="7" />
    <path d="M7 10h6M21 21l-6-6" />
  </Icon>
);

// Tabler Icons, outline/zoom-in.svg (MIT): https://tabler.io/icons/icon/zoom-in
export const ZoomInIcon = (props: IconProps = {}) => (
  <Icon size={props.size} class={props.class}>
    <circle cx="10" cy="10" r="7" />
    <path d="M7 10h6M10 7v6M21 21l-6-6" />
  </Icon>
);

// Tabler Icons, outline/chevron-left.svg (MIT): https://tabler.io/icons/icon/chevron-left
export const ChevronLeftIcon = (props: IconProps = {}) => (
  <Icon size={props.size} class={props.class}>
    <path d="M15 6l-6 6l6 6" />
  </Icon>
);
