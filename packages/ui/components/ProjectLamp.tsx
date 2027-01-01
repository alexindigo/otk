// SPDX-License-Identifier: LGPL-3.0-only
import { type EntityStateStore, lamp, lampRunning } from "@otk/client";
import { entityKey } from "@otk/protocol";
import StatusLight from "./StatusLight.tsx";

/** Project activity has one rendering boundary on rows and location controls. */
export default function ProjectLamp(props: {
  entities?: EntityStateStore;
  directory: string;
  small?: boolean;
}) {
  const key = () => entityKey("project", props.directory);
  const dependencies = () =>
    props.entities && !props.entities.isStale
      ? props.entities.get(key())?.dependencies
      : undefined;
  const unsentDrafts = () =>
    props.entities && !props.entities.isStale
      ? props.entities.get(key())?.unsentDrafts
      : undefined;
  return (
    <StatusLight
      state={lamp(props.entities, key())}
      running={lampRunning(props.entities, key())}
      dependencies={dependencies()}
      unsentDrafts={unsentDrafts()}
      small={props.small}
    />
  );
}
