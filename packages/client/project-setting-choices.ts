// SPDX-License-Identifier: LGPL-3.0-only
import type { RpcParams, ServerFrame } from "@otk/protocol";
import type { SidecarConnection } from "./connection.ts";
import { durableChoices } from "./publish-intent.ts";
import { projectChoiceIcon } from "./project-choice-icon.ts";
import type { StateFactory } from "./state.ts";

type Methods =
  | "programs.auto"
  | "execution.set"
  | "projects.inactive"
  | "projects.templates"
  | "project.update"
  | "permission.project.set";
type Setting<M extends Methods> = {
  method: M;
  params: RpcParams<M>;
  requestedIconBytes?: string;
  previousIcon?: string;
  retainedIcon?: true;
  retainedPreviousIcon?: true;
  followingPolicy?: RpcParams<"permission.project.set">;
};
type Choice = { [M in Methods]: Setting<M> }[Methods];
type IconCustody = { key: string; port: ReturnType<typeof projectChoiceIcon> };

export function settingChoiceKey(choice: Choice): string {
  switch (choice.method) {
    case "project.update":
    case "permission.project.set":
      return JSON.stringify([
        choice.method,
        choice.params.directory,
        choice.params.projectID,
      ]);
    case "execution.set":
      return executionChoiceKey(choice.params.scope);
    case "projects.inactive":
      return JSON.stringify([choice.method, choice.params.directory]);
    default:
      return choice.method;
  }
}

export function executionChoiceKey(
  scope: RpcParams<"execution.set">["scope"],
): string {
  return JSON.stringify(["execution.set", scope.kind, scope.id]);
}

export function createProjectSettingChoices(o: {
  connection: SidecarConnection;
  storage?: Storage | null;
  factory: StateFactory;
  settled(revision: number): Promise<void>;
  failed(method: string | undefined, cause: unknown): void;
}) {
  const { connection } = o;
  const clock = o.factory({ value: 0 });
  let ready = false;
  const publish = () => clock.update((state) => state.value++);
  const client = () => connection.requests.clientID;
  const scope = (principal?: string) =>
    JSON.stringify([
      `otk.pending-project-settings.v1:${connection.base.href}`,
      client(),
      principal,
    ]);
  let icons: IconCustody | undefined;
  const iconOwners = new WeakMap<Choice, IconCustody>();
  function bindIconCustody(choice: Choice): Choice {
    if (icons) iconOwners.set(choice, icons);
    return choice;
  }
  const owner = durableChoices<Choice>({
    storage: o.storage,
    storageKey: scope,
    intent: () => connection.rpc.intent(),
    ready: () => ready,
    publish,
    encode(
      { requestedIconBytes: _requested, previousIcon: _previous, ...choice },
    ) {
      return choice;
    },
    restore(key, choice) {
      if (settingChoiceKey(choice) !== key) {
        throw new TypeError("Invalid saved project setting");
      }
      return bindIconCustody(choice);
    },
    async prepare(choice, intent) {
      // Deferred byte work must stay in the choice's original account scope.
      const port = iconOwners.get(choice)?.port;
      if (choice.requestedIconBytes !== undefined) {
        await port!.put(intent, choice.requestedIconBytes);
      }
      if (choice.previousIcon !== undefined) {
        await port!.put(intent, choice.previousIcon, "previous");
      }
    },
    async retire(choice, intent) {
      const port = iconOwners.get(choice)?.port;
      if (choice.retainedIcon) await port!.remove(intent);
      if (choice.retainedPreviousIcon) await port!.remove(intent, "previous");
    },
    async run(_key, choice, options, step) {
      const rpc = connection.rpc;
      switch (choice.method) {
        case "programs.auto":
          await o.settled(
            (await rpc.call(choice.method, choice.params, options)).revision,
          );
          break;
        case "execution.set":
          await o.settled(
            (await rpc.call(choice.method, choice.params, options)).revision,
          );
          break;
        case "projects.inactive":
          await rpc.call(choice.method, choice.params, options);
          break;
        case "projects.templates":
          await rpc.call(choice.method, choice.params, options);
          break;
        case "permission.project.set":
          await rpc.call(choice.method, choice.params, options);
          break;
        case "project.update": {
          const patch = { ...choice.params.patch };
          const principal = connection.principal;
          const custody = iconOwners.get(choice);
          const expected = choice.params.expected &&
            { ...choice.params.expected };
          if (choice.retainedIcon) {
            patch.icon = choice.requestedIconBytes ??
              await custody!.port.get(options.intent!);
          }
          if (choice.retainedPreviousIcon) {
            expected!.icon = choice.previousIcon ??
              await custody!.port.get(options.intent!, "previous");
          }
          if (principal !== connection.principal || custody !== icons) {
            throw new Error("The project account changed before dispatch");
          }
          await rpc.call(
            choice.method,
            { ...choice.params, patch, expected },
            options,
          );
          if (choice.followingPolicy) {
            await rpc.call(
              "permission.project.set",
              choice.followingPolicy,
              step("policy"),
            );
          }
          break;
        }
      }
    },
    failed: o.failed,
  });
  function choose(choice: Choice, finish?: (cause?: unknown) => void) {
    const key = settingChoiceKey(choice);
    if (o.storage && choice.method === "project.update") {
      const patch = { ...choice.params.patch };
      const expected = choice.params.expected && { ...choice.params.expected };
      const icon = patch.icon?.startsWith("data:") ? patch.icon : undefined;
      const previousIcon = expected?.icon?.startsWith("data:")
        ? expected.icon
        : undefined;
      if (icon !== undefined) delete patch.icon;
      if (previousIcon !== undefined) delete expected!.icon;
      owner.choose(
        key,
        bindIconCustody({
          ...choice,
          params: { ...choice.params, patch, expected },
          ...(icon !== undefined &&
            { requestedIconBytes: icon, retainedIcon: true }),
          ...(previousIcon !== undefined &&
            { previousIcon, retainedPreviousIcon: true }),
        }),
        finish,
      );
    } else owner.choose(key, choice, finish);
  }
  return {
    receive(frame: ServerFrame) {
      if (frame.t === "welcome") {
        ready = false;
        const key = scope(frame.requests.principal);
        if (o.storage && icons?.key !== key) {
          icons = { key, port: projectChoiceIcon(key) };
        }
        owner.attach(client(), frame.requests.principal);
      } else if (frame.t === "programs" || frame.t === "inbox.snapshot") {
        ready = true;
        owner.pump();
      }
    },
    requested(key: string) {
      void clock.state.value;
      return owner.requested(key);
    },
    choose,
    save(choice: Choice): Promise<void> {
      return new Promise((resolve, reject) =>
        choose(
          choice,
          (cause) => cause === undefined ? resolve() : reject(cause),
        )
      );
    },
    stop() {
      icons = undefined;
      owner.stop();
    },
  };
}
