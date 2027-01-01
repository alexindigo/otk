// SPDX-License-Identifier: LGPL-3.0-only
import { type FailureTarget, requestFailureFacts } from "@otk/protocol";
import {
  commandFailureFacts,
  errorFeedback,
  failureValue,
  operationFailure,
  type OperationReportPort,
} from "./failure-features.ts";
import { type Feedback, RequestReleased } from "./failures.ts";
import { equalRecordContent, reconcileKeyed } from "./reconcile-keyed.ts";
import {
  commandArgumentProblem,
  type CommandArguments,
  freezeCommandArguments,
  noCommandArguments,
  parseCommandArguments,
} from "./command-arguments.ts";
export type { CommandArguments } from "./command-arguments.ts";
/** Invocation-time context supplied by the consumer, never browser globals. */
export interface CommandContext {
  /** Invocation-local Option/Alt fact supplied by the open context menu. */
  optionHeld?: boolean;
  origin?: import("@otk/protocol").RequestOrigin;
  sidecar?: string;
  session?: string;
  /** False when selection is retained behind another view, such as Settings. */
  viewing?: boolean;
  focus?: string;
  dialog?: string;
  /** The active binding, present only for a keyboard dispatch. */
  shortcut?: string;
  /** An explicit action offer must change its target, unlike ordinary re-selection. */
  transition?: true;
  /** Record this invocation's result at the owning state publication. */
  published?(): void;
  /** Prevent reentrant text commands from invoking their own input owner. */
  command?: string;
  /** Invocation-local Send custody; not a command argument or RPC field. */
  draftSend?: import("./drafts.ts").DraftSendCapture;
}
/** Data-only owner metadata; discovery visibility does not hide key labels. */
export interface CommandMetadata {
  readonly id: string;
  readonly title: string;
  readonly category: string;
  readonly name?: string;
  readonly aliases?: readonly string[];
  readonly description?: string;
  /** Internal controls remain dispatchable without appearing in command menus. */
  readonly userFacing?: boolean;
  readonly arguments?: CommandArguments;
  readonly scope?: string;
  readonly instance?: string;
  readonly source?: "builtin" | "server" | "mcp" | "skill" | "unknown";
  /** Submissions participate in the prompt's captured Send lifecycle. */
  readonly kind?: "action" | "submission";
  /** An adapter contribution borrows the semantic owner's schema and behavior. */
  readonly action?: string;
  readonly priority?: number;
}
export type CommandAvailability = { available: true } | {
  available: false;
  reason: string;
  /** A transition to the current place is not an offered action. */
  hidden?: true;
};
/** The owner retired this invocation in favor of a new intent, not a refusal. */
export const actionSuperseded = Symbol("action superseded");
export type ActionFeedback = {
  kind: "refused" | "failed";
  feedback: Feedback;
};
export type ActionOutcome =
  | { kind: "shown" }
  | { kind: "superseded" }
  | ActionFeedback;
/** The only native action-control input: no separate handler or disabled flag. */
export interface ActionControl {
  /** The command whose public metadata describes this bound action. */
  command?: string;
  availability(): CommandAvailability;
  subscribe(listener: () => void): () => void;
  run(): Promise<ActionOutcome>;
}
export interface Command<A = unknown, R = unknown, T = A>
  extends CommandMetadata {
  /** Feature-owned context contribution; args are the target's captured data. */
  context?:
    & {
      kind: string | readonly string[];
      title?(args: A, context: CommandContext): string;
      optionActivation?: boolean;
      unsettled?(args: A): boolean;
      confirm?(args: A): string;
      destructive?: boolean;
      group?: string;
      showUnavailable?: boolean;
      order?: number;
    }
    & ({ items?: undefined; arguments?: never } | {
      /** Override only when a source target differs from generated arguments. */
      arguments?: CommandArguments;
      items(
        target: T,
      ): { key?: string; title: string; tooltip?: string; args: A }[];
    });
  enabled?(context: CommandContext, args?: A): boolean;
  availability?(context: CommandContext, args?: A): CommandAvailability;
  run(context: CommandContext, args: A): R | Promise<R>;
}
/** A typed input cannot be registered without its runtime contract. */
export type CommandDefinition<A = void, R = unknown, T = A> =
  & Command<A, R, T>
  & ([A] extends [void] ? unknown : { arguments: CommandArguments });
export interface ListedCommand {
  cmd: CommandMetadata;
  enabled: boolean;
  keys: string[];
  availability: CommandAvailability;
}
function commandMetadata(command: CommandMetadata): CommandMetadata {
  return Object.freeze({
    id: command.id,
    title: command.title,
    category: command.category,
    name: command.name ?? command.id,
    aliases: Object.freeze([...(command.aliases ?? [])]),
    description: command.description ?? command.title,
    userFacing: command.userFacing ?? true,
    arguments: command.arguments
      ? freezeCommandArguments(command.arguments)
      : noCommandArguments,
    scope: command.scope ?? "application",
    instance: command.instance,
    source: command.source ?? "builtin",
    kind: command.kind ?? "action",
    action: command.action,
    priority: command.priority,
  });
}
/** Empty, framework-free registry. Feature owners register and release behavior. */
export class CommandHub {
  #commands = new Map<string, Command>();
  #metadata = new Map<string, CommandMetadata>();
  #bindings = new Map<string, Set<string>>();
  #discovery?: readonly CommandMetadata[];
  #listeners = new Set<() => void>();
  #actions = new WeakMap<
    ContextAction,
    { command: Command; target: ContextTarget }
  >();
  constructor(
    readonly context: () => CommandContext = () => ({}),
    readonly keys: (id: string) => readonly string[] = () => [],
    readonly confirm?: (message: string) => boolean | Promise<boolean>,
    readonly reportOperation?: OperationReportPort,
  ) {}
  register<A = void, R = unknown, T = A>(
    command: CommandDefinition<A, R, T>,
  ): () => void {
    if (!command.id || this.#commands.has(command.id)) {
      throw new Error(`Duplicate or empty command: ${command.id}`);
    }
    const visited = new Set([command.id]);
    let action = command.action;
    while (action) {
      if (visited.has(action)) {
        throw new Error(`Cyclic command binding: ${command.id}`);
      }
      visited.add(action);
      action = this.#commands.get(action)?.action;
    }
    const metadata = commandMetadata(command);
    const copy = Object.freeze({
      ...command,
      ...metadata,
      context: command.context && Object.freeze({
        ...command.context,
        ...(command.context.arguments
          ? { arguments: freezeCommandArguments(command.context.arguments) }
          : {}),
        kind: typeof command.context.kind === "string"
          ? command.context.kind
          : Object.freeze([...command.context.kind]),
      }),
    });
    this.#commands.set(command.id, copy as Command);
    this.#metadata.set(command.id, metadata);
    if (command.action) {
      let bindings = this.#bindings.get(command.action);
      if (!bindings) this.#bindings.set(command.action, bindings = new Set());
      bindings.add(command.id);
    }
    this.#registered(command.id);
    return () => {
      if (this.#commands.get(copy.id) !== copy) return;
      this.unregister(copy.id);
    };
  }
  has(id: string): boolean {
    return this.#commands.has(id);
  }
  metadata(id: string): CommandMetadata | undefined {
    return this.#metadata.get(id);
  }
  unregister(id: string): void {
    const command = this.#commands.get(id);
    if (!command) return;
    this.#commands.delete(id);
    this.#metadata.delete(id);
    if (command.action) {
      const bindings = this.#bindings.get(command.action)!;
      bindings.delete(id);
      if (!bindings.size) this.#bindings.delete(command.action);
    }
    this.#registered(id);
  }
  #registered(id: string): void {
    const refresh = (id: string): void => {
      const command = this.#commands.get(id);
      if (command?.action) {
        const owner = this.metadata(command.action) ?? command;
        const metadata = this.#metadata.get(id)!;
        if (
          metadata.arguments !== owner.arguments || metadata.kind !== owner.kind
        ) {
          this.#metadata.set(
            id,
            Object.freeze({
              ...metadata,
              arguments: owner.arguments,
              kind: owner.kind,
            }),
          );
        }
      }
      for (const binding of this.#bindings.get(id) ?? []) refresh(binding);
    };
    refresh(id);
    this.#discovery = undefined;
    this.#changed();
  }
  enabled(
    id: string,
    context: CommandContext = this.context(),
    args?: unknown,
  ): boolean {
    const command = this.#commands.get(id);
    return !!command && this.availability(id, context, args).available;
  }
  availability(
    id: string,
    context: CommandContext = this.context(),
    args?: unknown,
  ): CommandAvailability {
    const command = this.#commands.get(id);
    if (!command) return { available: false, reason: "Command owner inactive" };
    if (context.command === command.id) {
      return {
        available: false,
        reason: "Command input is already being handled",
      };
    }
    const reason = commandArgumentProblem(
      this.metadata(id)!.arguments ?? noCommandArguments,
      args,
    );
    if (reason !== undefined) return { available: false, reason };
    const available: CommandAvailability =
      command.availability?.(context, args) ??
        ((command.enabled?.(context, args) ?? true) ? { available: true } : {
          available: false,
          reason: "Command unavailable in the current context",
        });
    if (!available.available || !command.action) return available;
    return this.availability(command.action, context, args);
  }
  async run<R = void>(
    id: string,
    args?: unknown,
    context: CommandContext = this.context(),
  ): Promise<R> {
    return await this.#invoke<R>(
      id,
      args,
      context,
      false,
      this.#commands.get(id)?.title,
    );
  }
  /** The notification delivery owns the action's captured label and reports
   * its rejection itself, including when the command is replaced meanwhile. */
  async runNotification(id: string, args: unknown): Promise<unknown> {
    return await this.#run(id, args, this.context(), false);
  }
  async #invoke<R>(
    id: string,
    args: unknown,
    context: CommandContext,
    confirmed: boolean,
    title?: string,
  ): Promise<R> {
    const fields = args && typeof args === "object"
      ? args as Record<string, unknown>
      : {};
    const sidecar = typeof fields.sidecarId === "string"
      ? fields.sidecarId
      : context.sidecar;
    const facts = requestFailureFacts(id, args, sidecar);
    const target = {
      ...facts.target,
      sessionID: facts.target?.sessionID ??
        (sidecar === context.sidecar && !facts.target?.directory
          ? context.session
          : undefined),
    };
    const report = this.#commands.get(id)?.scope !== "control";
    try {
      return await this.#run<R>(id, args, context, confirmed);
    } catch (cause) {
      if (report) {
        this.reportOperation?.(operationFailure(cause, {
          facts: { ...commandFailureFacts({ id, title }), target },
          taskID: typeof fields.taskID === "string" ? fields.taskID : undefined,
        }));
      }
      throw cause;
    }
  }
  /** Bind a control to the command owner and its published result. Effects
   * without a publication boundary retain their settlement observation. */
  control(id: string, args: unknown, options: {
    target: FailureTarget;
    /** A borrowed presentation lifetime, not another command registration. */
    active?(): boolean;
    shown?(): boolean | Promise<boolean>;
    unshown: string;
    recovery: string;
  }): ActionControl {
    let pending: Promise<ActionOutcome> | undefined;
    const availability = (): CommandAvailability =>
      options.active?.() === false
        ? { available: false, reason: "This action is no longer available." }
        : this.availability(id, { ...this.context(), transition: true }, args);
    return {
      command: id,
      availability,
      subscribe: (listener) => this.subscribe(listener),
      run: () => {
        if (pending) return pending;
        const facts = {
          ...commandFailureFacts({ id, title: this.#commands.get(id)?.title }),
          target: { ...options.target },
          recovery: options.recovery,
        };
        const refuse = (reason: string): ActionOutcome => ({
          kind: "refused",
          feedback: errorFeedback(reason, facts)!,
        });
        const outcome = Promise.withResolvers<ActionOutcome>();
        const activation = outcome.promise;
        let finished = false;
        function finish(result: ActionOutcome) {
          if (finished) return;
          finished = true;
          if (pending === activation) pending = undefined;
          outcome.resolve(result);
        }
        function published() {
          finish({ kind: "shown" });
        }
        // Reserve before any user code or availability callback can reenter.
        pending = activation;
        void Promise.resolve().then(async () => {
          try {
            const allowed = availability();
            if (!allowed.available) return finish(refuse(allowed.reason));
            const result = await this.run<unknown>(id, args, {
              ...this.context(),
              transition: true,
              published,
            });
            if (finished) return;
            if (result === actionSuperseded) {
              return finish({ kind: "superseded" });
            }
            if (result !== false && await options.shown?.()) published();
            else finish(refuse(options.unshown));
          } catch (cause) {
            // The command's operation/feature owner reports failed follow-up.
            if (finished) return;
            finish({
              kind: "failed",
              feedback: failureValue(cause, facts) ||
                errorFeedback(
                  "The action was cancelled before its result was shown.",
                  facts,
                )!,
            });
          }
        });
        return activation;
      },
    };
  }
  async #run<R>(
    id: string,
    args: unknown,
    context: CommandContext,
    confirmed: boolean,
  ): Promise<R> {
    const command = this.#commands.get(id);
    if (!command) throw new Error(`Unknown command: ${id}`);
    const availability = this.availability(id, context, args);
    if (!availability.available) {
      throw new Error(`Command unavailable: ${id}: ${availability.reason}`);
    }
    if (command.context?.confirm && !confirmed) {
      if (!this.confirm) throw new Error("Command confirmation is unavailable");
      if (!await this.confirm(command.context.confirm(args))) {
        throw new RequestReleased("Command cancelled");
      }
      if (this.#commands.get(id) !== command) {
        throw new Error("This action is no longer available.");
      }
      const current = this.availability(id, context, args);
      if (!current.available) {
        throw new Error(`Command unavailable: ${id}: ${current.reason}`);
      }
    }
    return command.action
      ? await this.#run<R>(command.action, args, context, confirmed)
      : await command.run(context, args) as R;
  }
  /** Projection refreshes share consent only while their contributor is identical. */
  sameContextOwner(left: ContextAction, right: ContextAction): boolean {
    const source = this.#actions.get(left);
    return !!source && source.command === this.#actions.get(right)?.command;
  }
  /** Context execution is bound to the contributing owner and current item list. */
  async runContext<R = void>(
    action: ContextAction,
    context: CommandContext = this.context(),
  ): Promise<R> {
    const source = this.#actions.get(action);
    if (!source || this.#commands.get(action.id) !== source.command) {
      throw new Error("This action is no longer available.");
    }
    const current = this.contextActions(source.target, false, context).find((
      item,
    ) => item.key === action.key);
    if (!current) throw new Error("This action is no longer available.");
    return await this.#invoke<R>(
      current.id,
      current.args,
      context,
      true,
      current.title,
    );
  }
  /** Data-only menu projection; execution always rechecks the ordinary command. */
  contextActions(
    target: ContextTarget,
    includeUnavailable = false,
    context: CommandContext = this.context(),
  ): ContextAction[] {
    return [...this.#commands.values()].filter((command) =>
      typeof command.context?.kind === "string"
        ? command.context.kind === target.kind
        : command.context?.kind.includes(target.kind)
    ).sort((a, b) =>
      Number(a.context?.destructive ?? false) -
        Number(b.context?.destructive ?? false) ||
      (a.context?.order ?? 0) - (b.context?.order ?? 0)
    ).flatMap((command) => {
      const contribution = command.context;
      if (
        contribution?.items && commandArgumentProblem(
            contribution.arguments ?? this.metadata(command.id)!.arguments ??
              noCommandArguments,
            target.data,
          ) !== undefined
      ) return [];
      const items: {
        key?: string;
        title?: string;
        tooltip?: string;
        args: unknown;
      }[] = command.context?.items?.(target.data) ??
        (command.context?.items ? [] : [{
          key: "",
          args: command.arguments?.type === "none" || !command.arguments
            ? undefined
            : target.data,
        }]);
      return items.flatMap((item) => {
        const availability = this.availability(command.id, context, item.args);
        if (
          !availability.available &&
          (availability.hidden ||
            !includeUnavailable && !contribution?.showUnavailable)
        ) return [];
        // Presentation consumes the same admitted arguments as invocation. An
        // area may exist before its target resource has finished reloading.
        const title = item.title ??
          command.context?.title?.(item.args, context) ??
          command.title;
        const confirm = command.context?.confirm?.(item.args);
        const action = {
          id: command.id,
          key: JSON.stringify([command.id, item.key ?? title]),
          title,
          args: item.args,
          destructive: command.context?.destructive ?? false,
          group: contribution?.group,
          ...(item.tooltip === undefined ? {} : { tooltip: item.tooltip }),
          ...(contribution?.optionActivation ? { optionActivation: true } : {}),
          ...(contribution?.unsettled?.(item.args)
            ? { unsettled: true as const }
            : {}),
          ...(!availability.available
            ? { unavailable: availability.reason }
            : {}),
          ...(confirm === undefined ? {} : { confirm }),
        };
        this.#actions.set(action, { command, target });
        return [action];
      });
    });
  }
  /** Publish a surface's ordered context actions without retaining a retired
   * contributor or an action bound to different invocation arguments. */
  contextActionPublication(
    previous: ContextAction[] | undefined,
    target: ContextTarget,
    order: readonly string[],
    includeUnavailable = false,
  ): ContextAction[] {
    const actions = this.contextActions(target, includeUnavailable);
    return reconcileKeyed(
      previous,
      order.flatMap((id) => actions.filter((action) => action.id === id)),
      (action) => action.key,
      (before, after) => {
        const source = this.#actions.get(before);
        const current = this.#actions.get(after);
        return !!source && source.command === current?.command &&
          equalRecordContent(source.target, target) &&
          equalRecordContent(before, after);
      },
    );
  }
  /** Static discovery changes only with the registry, not live availability. */
  discover(): readonly CommandMetadata[] {
    return this.#discovery ??= Object.freeze([...this.#metadata.values()]);
  }
  availableCommands(
    context: CommandContext = this.context(),
  ): CommandMetadata[] {
    return this.discover().filter((cmd) =>
      cmd.userFacing !== false && this.enabled(cmd.id, context)
    );
  }
  list(context: CommandContext = this.context()): ListedCommand[] {
    return this.discover().map((cmd) => {
      const availability = this.availability(cmd.id, context);
      return {
        cmd,
        enabled: availability.available,
        availability,
        keys: [...this.keys(cmd.id)],
      };
    });
  }
  resolveSlash(name: string): string | undefined {
    if (this.#commands.has(name)) return name;
    const matches = [...this.#commands.values()].filter((cmd) =>
      cmd.name === name || cmd.aliases?.includes(name)
    );
    const priority = Math.max(...matches.map((cmd) => cmd.priority ?? 0));
    const preferred = matches.filter((cmd) => (cmd.priority ?? 0) === priority);
    if (preferred.length > 1) {
      throw new Error(
        `Ambiguous command: ${name}. Use ${
          preferred.map((cmd) => cmd.id).sort().join(", ")
        }`,
      );
    }
    return preferred[0]?.id;
  }
  /** The same resolution owns display spellings and text invocation. */
  spelling(id: string): string {
    const cmd = this.#commands.get(id);
    const name = cmd?.name ?? id;
    try {
      return this.resolveSlash(name) === id ? name : id;
    } catch {
      return id;
    }
  }
  parse(name: string, text: string): { id: string; args: unknown } | undefined {
    const id = this.resolveSlash(name);
    if (!id) return;
    return {
      id,
      args: parseCommandArguments(
        this.metadata(id)!.arguments ?? noCommandArguments,
        text,
      ),
    };
  }
  subscribe(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }
  /** Notify projections that registered commands have new owner facts. */
  contextChanged(): void {
    this.#changed();
  }
  #changed(): void {
    for (const listener of this.#listeners) listener();
  }
}

export interface ContextTarget<T = unknown> {
  kind: string;
  data: T;
  /** An enclosing application area, rather than a thing inside that area. */
  area?: boolean;
}
export interface ContextAction {
  id: string;
  key: string;
  title: string;
  tooltip?: string;
  args: unknown;
  destructive: boolean;
  group?: string;
  optionActivation?: boolean;
  unavailable?: string;
  confirm?: string;
  unsettled?: true;
}
/** Two innermost thing groups; area is a fallback, app only without a thing. */
export function contextGroups(
  commands: CommandHub,
  targets: readonly ContextTarget[],
  context: CommandContext = commands.context(),
): ContextAction[][] {
  const concrete = targets.filter((target) =>
    target.kind !== "app" && !target.area
  );
  const groups = concrete.map((target) =>
    commands.contextActions(target, false, context)
  )
    .filter((actions) => actions.length).slice(0, 2);
  const area = targets.find((target) => target.area);
  if (!groups.length && area) {
    groups.push(commands.contextActions(area, false, context));
  }
  if (!concrete.length) {
    groups.push(
      commands.contextActions({ kind: "app", data: undefined }, false, context),
    );
  }
  // A shared action (e.g. New session in a panel and app) appears once, in its
  // most specific group. Preserve different choices of a multi-item command.
  const seen = new Set<string>();
  return groups.map((group) =>
    group.filter((action) => {
      if (seen.has(action.key)) return false;
      seen.add(action.key);
      return true;
    })
  ).filter((group) => group.length);
}
