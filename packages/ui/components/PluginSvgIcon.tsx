// SPDX-License-Identifier: LGPL-3.0-only
import "./PluginSvgIcon.css" with { type: "text" };

/** Custom SVG artwork uses the surrounding control's currentColor. */
export default function PluginSvgIcon(props: { dataUri: string }) {
  return (
    <span
      class="otk-plugin-panel-icon"
      style={{ "--otk-plugin-icon": `url("${props.dataUri}")` }}
    />
  );
}
