// SPDX-License-Identifier: LGPL-3.0-only
import ProjectSessions, {
  type ProjectSessionsProps,
} from "./ProjectSessions.tsx";
import "./DiscoveredPage.css" with { type: "text" };

/** The main-area view borrows the same tree, search and row controls. */
export default function DiscoveredPage(props: ProjectSessionsProps) {
  return <ProjectSessions {...props} page />;
}
