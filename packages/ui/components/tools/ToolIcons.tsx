// SPDX-License-Identifier: LGPL-3.0-only
import Icon, { type IconProps } from "../Icon.tsx";
export const FileIcon = (props: IconProps = {}) => (
  <Icon size={props.size} class={props.class}>
    <path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8zM14 3v5h5" />
  </Icon>
);
export const EditIcon = (props: IconProps = {}) => (
  <Icon size={props.size} class={props.class}>
    <path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L8 18l-4 1 1-4Z" />
  </Icon>
);
export const RunIcon = (props: IconProps = {}) => (
  <Icon size={props.size} class={props.class}>
    <path d="m5 17 5-5-5-5M12 19h7" />
  </Icon>
);
