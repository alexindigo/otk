// SPDX-License-Identifier: LGPL-3.0-only
import { countLabel, type Feedback } from "@otk/client";
import type { FailureTarget } from "@otk/protocol";
import { createSignal, type Element, onSettled } from "solid-js";
import { useCommandPorts, useOperationReporter } from "../keyboard/context.tsx";
import { SendIcon } from "./ChromeIcons.tsx";
import OperationFeedback from "./OperationFeedback.tsx";

export function queuedPromptNoticeText(count: number): string {
  return `${
    countLabel(count, "queued item")
  } waiting while this session is idle.`;
}

export default function QueuedPromptNotice(
  props: { count: number; resuming?: boolean; target?: FailureTarget },
): Element {
  const { commands } = useCommandPorts();
  const report = useOperationReporter();
  const [commandRev, setCommandRev] = createSignal(0);
  onSettled(() =>
    commands.subscribe(() => setCommandRev((value) => value + 1))
  );
  const canResume = () => {
    void commandRev();
    return !props.resuming && commands.enabled("session.resumeQueue");
  };
  function perform() {
    if (!canResume()) return;
    void commands.run("session.resumeQueue").catch((cause) => {
      report(cause, {
        action: "session.resumeQueue",
        actionLabel: "Resuming queued messages",
        target: props.target,
      });
    });
  }
  const feedback = (): Feedback =>
    props.resuming ? { kind: "pending", text: "Resuming queued items..." } : {
      kind: "info",
      text: queuedPromptNoticeText(props.count),
      ...(canResume()
        ? {
          action: {
            label: "Resume queue",
            description:
              "Queued input - wake this idle session to send waiting queued items.",
            run: perform,
          },
        }
        : {}),
    };
  return <OperationFeedback icon={SendIcon} feedback={feedback()} />;
}
