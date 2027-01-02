// SPDX-License-Identifier: LGPL-3.0-only
import "./PluginSvgIcon.css" with { type: "text" };
import type { IconProps } from "./Icon.tsx";
import { iconClass } from "./icon-size.ts";

/** Custom SVG artwork uses the surrounding control's currentColor. */
export default function PluginSvgIcon(props: IconProps & { dataUri: string }) {
  return (
    <span
      class={["otk-plugin-panel-icon", iconClass(props.size, props.class)]}
      style={{ "--otk-plugin-icon": `url("${props.dataUri}")` }}
    />
  );
}
