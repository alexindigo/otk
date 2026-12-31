// SPDX-License-Identifier: LGPL-3.0-only
import {
  type ActionControl,
  type ActionOutcome,
  type CommandHub,
  errorFeedback,
  failureValue,
  type Selection,
} from "@otk/client";

const unshownSessionOpen =
  "The requested view did not open. Your current view and input were kept.";
const sessionOpenRecovery =
  "Open Sessions and choose the session after resolving any unsaved input";

/** Map admission must reach the control without turning a refusal into success. */
export function sessionMapOpenOutcome(
  opened: unknown,
  target: Selection,
  label: string,
): ActionOutcome {
  return opened === true ? { kind: "shown" } : {
    kind: "refused",
    feedback: errorFeedback(unshownSessionOpen, {
      actionLabel: "Open session",
      target: { ...target, label },
      recovery: sessionOpenRecovery,
    })!,
  };
}

function observedOpen(
  commands: CommandHub,
  command: string,
  args: unknown,
  target: Selection,
  label: string,
  active?: () => boolean,
  observation?: { unshown: string; recovery: string },
): ActionControl {
  return commands.control(command, args, {
    target: { ...target, label },
    active,
    unshown: unshownSessionOpen,
    recovery: sessionOpenRecovery,
    ...observation,
  });
}

/** All explicit child/session links borrow the same guarded command owner. */
export function sessionOpenControl(
  commands: CommandHub,
  id: string,
  label: string,
  onOpenChild?: (id: string) => void,
  observation?: Parameters<typeof observedOpen>[6],
): ActionControl {
  const command = "session.child";
  const target = {
    sidecarId: commands.context().sidecar ?? "",
    sessionID: id,
  };
  const action = observedOpen(
    commands,
    command,
    id,
    target,
    label,
    undefined,
    observation,
  );
  if (!onOpenChild) return action;
  return {
    availability: () =>
      commands.has(command) ? action.availability() : { available: true },
    subscribe: action.subscribe,
    async run() {
      // A registered shell owner is authoritative, even when it refuses the
      // transition. An embedded host may supply only the renderer callback.
      if (commands.has(command)) return await action.run();
      try {
        await onOpenChild(id);
        return { kind: "shown" };
      } catch (cause) {
        const facts = {
          actionLabel: "Open session",
          target: { ...target, label },
        };
        return {
          kind: "failed",
          feedback: failureValue(cause, facts) ||
            errorFeedback("The requested view did not open.", facts)!,
        };
      }
    },
  };
}

/** A selectable row, including the currently selected session. */
export function sessionSelectionControl(
  commands: CommandHub,
  target: Selection,
  label: string,
  active?: () => boolean,
): ActionControl {
  return observedOpen(commands, "session.open", target, target, label, active);
}

/** Explicit cross-server Open offers, distinct from ordinary row re-selection. */
export function sessionTargetOpenControl(
  commands: CommandHub,
  target: Selection,
  label: string,
  active?: () => boolean,
): ActionControl {
  return observedOpen(
    commands,
    "session.open-target",
    target,
    target,
    label,
    active,
  );
}
