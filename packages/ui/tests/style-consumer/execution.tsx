// SPDX-License-Identifier: LGPL-3.0-only
import { For } from "solid-js";
import type { ActionControl, PendingTaskMember } from "@otk/client";
import type { ExecutionProfileStatus } from "@otk/protocol";
import ExecutionStatus from "../../components/ExecutionStatus.tsx";
import { WaitingExecutionNotice } from "../../components/ExecutionNotice.tsx";
import OwnerIndicator from "../../components/OwnerIndicator.tsx";

const statuses = [
  "not-started",
  "stopped",
  "starting",
  "running",
  "reconnecting",
  "stopping",
  "needs-recovery",
  "error",
  "ready",
] as const;
const ledStates = [
  "running",
  "stopped",
  "starting",
  "error",
] as const satisfies readonly ExecutionProfileStatus[];
const action: ActionControl = {
  availability: () => ({ available: true }),
  subscribe: () => () => {},
  run: () => Promise.resolve({ kind: "shown" }),
};
const member = (phase: PendingTaskMember["phase"]): PendingTaskMember => ({
  id: "pending",
  target: {
    kind: "project",
    sidecarId: "local",
    directory: "/work/aerial-lock",
  },
  label: "Atmosphera",
  phase,
  reason: "Image pull failed.",
});

export default function Scene() {
  return (
    <main class="otk-project-settings">
      <section aria-label="Execution status samples">
        <For each={statuses}>
          {(status) => <ExecutionStatus status={status} />}
        </For>
      </section>
      <section aria-label="Owner samples">
        <For each={ledStates}>
          {(status) => (
            <div>
              <OwnerIndicator
                owner={{
                  kind: "container-default",
                  status,
                  name: "Atmosphera container",
                  template: "Debian",
                  source: "From program Atmosphera (default)",
                  count: 3,
                }}
              />
              <OwnerIndicator
                small
                owner={{
                  kind: "container-custom",
                  status,
                  name: "aerial-lock container",
                  template: "Debian",
                  source: "Set in this project",
                  count: 2,
                }}
              />
            </div>
          )}
        </For>
        <OwnerIndicator
          owner={{
            kind: "host-custom",
            name: "Host (this server's opencode)",
            source: "Set in this project",
            count: 1,
          }}
        />
      </section>
      <section aria-label="Waiting samples">
        <For each={["pending", "failed", "ready"] as const}>
          {(phase) => (
            <WaitingExecutionNotice
              member={member(phase)}
              fact="Pulling image, 41 s"
              cancel={action}
              retry={action}
            />
          )}
        </For>
      </section>
    </main>
  );
}
