// SPDX-License-Identifier: LGPL-3.0-only
import { createUniqueId, type Element } from "solid-js";
import { copyText } from "../clipboard.ts";
import { ownedCommand, useCommandPorts } from "../keyboard/context.tsx";
import ActionButton from "./ActionButton.tsx";
import Link from "./Link.tsx";
import "./LinkActions.css" with { type: "text" };

/** Explicit link actions: copy the address or open it in a new tab. */
export default function LinkActions(props: {
  href: string;
  targetLabel: string;
  description: string;
}): Element {
  const ports = useCommandPorts();
  const command = `link.copy@${createUniqueId()}`;
  const recovery = "Right-click Open in new tab and choose Copy link address.";
  ownedCommand(ports, {
    id: command,
    title: "Copy link",
    description: "Copy link - copy the link address to the clipboard.",
    category: "Browser",
    scope: "control",
    run: () =>
      copyText(props.href, {
        actionLabel: "Copy link",
        target: props.targetLabel,
        recovery,
      }),
  });
  const copyControl = ports.commands.control(command, undefined, {
    target: { label: props.targetLabel },
    shown: () => true,
    unshown: "The link address could not be copied.",
    recovery,
  });
  return (
    <div class="otk-link-actions">
      <ActionButton class="otk-pill" action={copyControl}>
        Copy link
      </ActionButton>
      <Link
        class="otk-pill"
        description={props.description}
        href={props.href}
        newTab
      >
        Open in new tab
      </Link>
    </div>
  );
}
