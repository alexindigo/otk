// SPDX-License-Identifier: LGPL-3.0-only
import { SessionList, type SessionListProps } from "../features/sessions.tsx";
import "./DiscoveredPage.css" with { type: "text" };

/** The main-area view borrows the same tree, search and row controls. */
export default function DiscoveredPage(props: SessionListProps) {
  return <SessionList {...props} page />;
}
