// SPDX-License-Identifier: LGPL-3.0-only
import {
  createMemo,
  createSignal,
  createUniqueId,
  For,
  onCleanup,
  Show,
} from "solid-js";
import {
  acquireProviderInventory,
  createForm,
  externalStatusLabel,
  externalToolAction,
  externalToolMenuActions,
  formatProviderAccount,
  newlyConnectedProviderAccount,
  type projectProgramAccounts,
  providerAccountParts,
  type ProviderControls,
  type ProviderList,
  type ProviderSignIn,
  type ProviderTools,
  safeWebUrl,
} from "@otk/client";
import type {
  ExternalProviderSource,
  ExternalToolRow,
  FormAnswer,
  ProviderAccountIdentity,
  ProviderConnection,
  ProviderDialogTarget,
  ProviderIntegration,
  ProviderLocation,
  ProviderMethod,
  ProviderStart,
  SignInGuidedState,
  SignInTerminal,
} from "@otk/protocol";
import { solidState } from "../state/binding.ts";
import {
  ownedAction,
  ownedCommand,
  useCommandPorts,
} from "../keyboard/context.tsx";
import ActionButton from "../components/ActionButton.tsx";
import CommandMenu from "../components/CommandMenu.tsx";
import ChromeMeta, { metaList } from "../components/ChromeMeta.tsx";
import ListPicker from "../components/ListPicker.tsx";
import { MoreIcon } from "../components/ChromeIcons.tsx";
import { copyText } from "../clipboard.ts";
import type { DialogProps, DialogRegistry } from "../registries/shell.ts";
import Form, { FormInput } from "../components/Form.tsx";
import FormField from "../components/FormField.tsx";
import Select from "../components/Select.tsx";
import FeedbackStatus from "../components/FeedbackStatus.tsx";
import FieldFeedback from "../components/FieldFeedback.tsx";
import ProgressStatus from "../components/ProgressStatus.tsx";
import TerminalMount from "../components/TerminalMount.tsx";
import LinkActions from "../components/LinkActions.tsx";
import type { SignInTerminalState } from "../terminal/connections.ts";
import "./provider-settings.css" with { type: "text" };

interface ServerInput {
  controls: ProviderControls;
  target: ProviderLocation;
  changed(): Promise<void>;
}
interface ConnectInput extends ServerInput {
  integration: ProviderIntegration;
  list: ProviderList;
  mountTerminal: MountTerminal;
}
interface ToolInput extends ServerInput {
  tool: ExternalToolRow;
  tools: ProviderTools;
  mountTerminal: MountTerminal;
}
type MountTerminal = (
  terminal: SignInTerminal,
  element: HTMLElement,
  onState: (state: SignInTerminalState) => void,
) => () => void;
interface AccountInput extends ConnectInput {
  connection: Extract<
    ProviderIntegration["connections"][number],
    { kind: "credential" }
  >;
  action: "rename" | "remove" | "activate";
}
type ToolSignOutMode = "switch" | "sign-out";
type ToolAccount = { toolID: string; name: string; switchAccount: boolean };
interface ToolSignOutInput extends Pick<ServerInput, "controls" | "changed"> {
  tool: ToolAccount;
  mode: ToolSignOutMode;
  onSwitched?(): void;
}

function toolSignOutLabel(mode: ToolSignOutMode): string {
  return mode === "switch" ? "Switch account" : "Sign out";
}

function toolAccount(
  name: string,
  source?: ExternalProviderSource,
  toolID = source?.toolID,
): ToolAccount | undefined {
  const actions = externalToolMenuActions(source);
  if (toolID && actions.signOut) {
    return { toolID, name, switchAccount: actions.switchAccount };
  }
}

function externalMethodTool(integration: ProviderIntegration) {
  for (const method of integration.methods) {
    if (method.kind !== "external") continue;
    const tool = toolAccount(method.label, method.source);
    if (tool) return { method, tool };
  }
}

function toolAccountCommands(
  kind: string,
  target: () => ToolAccount | undefined,
  open: (tool: ToolAccount, mode: ToolSignOutMode) => unknown,
  first = 0,
) {
  const ports = useCommandPorts();
  return (["switch", "sign-out"] as const).map((mode, order) => {
    const title = toolSignOutLabel(mode);
    const id = `${kind}.${mode}`;
    function offered(tool = target()) {
      return !!tool && (mode === "sign-out" || tool.switchAccount);
    }
    ownedCommand(ports, {
      id,
      title,
      category: "Providers",
      scope: "control",
      context: { kind, order: first + order, destructive: mode === "sign-out" },
      enabled: () => offered(),
      run: () => {
        const tool = target();
        if (tool && offered(tool)) return open(tool, mode);
      },
    });
    return { id, title, mode, offered };
  });
}

export function registerProviderDialogs(dialogs: DialogRegistry): void {
  dialogs.register<ConnectInput>({
    id: "provider-connect",
    size: "form",
    title: (p) => `Connect ${p.integration.name}`,
    component: ConnectProvider,
  });
  dialogs.register<AccountInput>({
    id: "provider-account",
    size: "form",
    title: (p) =>
      `${
        p.action === "rename"
          ? "Rename"
          : p.action === "remove"
          ? "Remove"
          : "Make active"
      }: ${p.connection.label}`,
    component: ProviderAccount,
  });
  dialogs.register<ToolInput>({
    id: "provider-tool-sign-in",
    size: "form",
    title: (p) => `Sign in to ${p.tool.name}`,
    component: SignInTool,
  });
  dialogs.register<ToolSignOutInput>({
    id: "provider-tool-sign-out",
    size: "form",
    title: (p) => `${toolSignOutLabel(p.mode)}: ${p.tool.name}`,
    component: SignOutTool,
  });
}

export function ProviderSettings(props: {
  serverId: string;
  target: {
    key: string;
    scope: ProviderDialogTarget;
    choices?: { selected: string; options: { value: string; label: string }[] };
    unavailable?: string;
  };
  choose(instance: string): void;
  controls(scope: ProviderDialogTarget, unavailable?: string): ProviderControls;
  label: string;
  directory?: string;
  observe(listener: () => void, instance?: string): () => void;
  mountTerminal: MountTerminal;
}) {
  return (
    <section class="otk-provider-settings" aria-label="Providers">
      <h2>Providers</h2>
      <Show when={props.target.choices}>
        {(choices) => (
          <Select
            label="Harness instance"
            value={choices().selected}
            options={choices().options}
            onValue={props.choose}
          />
        )}
      </Show>
      <Show
        when={JSON.stringify([props.target.key, props.directory])}
        keyed
      >
        {(_key) => {
          const scope = props.target.scope;
          return (
            <ProviderListSettings
              serverId={props.serverId}
              scopeKey={props.target.key}
              controls={props.controls(scope, props.target.unavailable)}
              label={props.label}
              directory={props.directory}
              observe={(listener) => props.observe(listener, scope.instance)}
              mountTerminal={props.mountTerminal}
            />
          );
        }}
      </Show>
    </section>
  );
}

function ProviderListSettings(props: {
  serverId: string;
  scopeKey: string;
  controls: ProviderControls;
  label: string;
  directory?: string;
  observe(listener: () => void): () => void;
  mountTerminal: MountTerminal;
}) {
  const { commands } = useCommandPorts();
  const target = { directory: props.directory };
  const { list, tools, changed, release } = acquireProviderInventory(
    props.serverId,
    props.scopeKey,
    props.controls,
    props.directory,
    props.observe,
  );
  const refresh = ownedAction("providers.refresh", () => list.refresh());
  const refreshControl = commands.control(refresh.commandId, undefined, {
    target: { label: props.label },
    shown: () => true, // The intent joined the refresh; the list owns its RPC outcome.
    unshown: "The refresh action did not run.",
    recovery: "Select Refresh providers again.",
  });
  onCleanup(release);
  const capture = (integration: ProviderIntegration): ConnectInput => ({
    controls: props.controls,
    target,
    changed,
    integration,
    list,
    mountTerminal: props.mountTerminal,
  });
  const openToolSignIn = (tool: ExternalToolRow) =>
    commands.run("dialog.open", {
      id: "provider-tool-sign-in",
      input: {
        controls: props.controls,
        target,
        changed,
        tool,
        tools,
        mountTerminal: props.mountTerminal,
      } satisfies ToolInput,
    });
  const unsupported = () => {
    const state = list.state;
    return state.tag === "unsupported" ? state.reason : undefined;
  };
  const progress = () => {
    const tag = list.state.tag;
    return tag === "first-loading"
      ? "Loading providers..."
      : tag === "refreshing"
      ? "Refreshing providers..."
      : undefined;
  };
  const groups = createMemo(() => [{
    key: "providers",
    items: (list.snapshot()?.choices ?? []).map((
      { integration, connected },
    ) => ({
      key: integration.id,
      value: integration,
      label: integration.name,
      search: integration.id,
      tag: connected ? "Connected" : integration.mcp ? "MCP" : undefined,
      unavailable: integration.methods.length
        ? undefined
        : "No interactive connection methods",
    })),
  }]);
  return (
    <>
      <Show when={unsupported()}>
        {(reason) => <p>{reason()}</p>}
      </Show>
      <Show when={progress()}>
        {(text) => (
          <FeedbackStatus feedback={{ kind: "pending", text: text() }} />
        )}
      </Show>
      <Show when={list.state.tag === "failed"}>
        <ActionButton
          class="otk-pill"
          action={refreshControl}
        >
          Refresh providers
        </ActionButton>
      </Show>
      <Show when={list.state.tag === "ready" && list.state.value.empty}>
        <p>No providers connected</p>
      </Show>
      <For
        each={list.snapshot()?.visible ?? []}
        keyed={(row) => row.integration.id}
      >
        {(row) => (
          <article
            class="otk-provider-group"
            aria-label={row().integration.name}
          >
            <div class="otk-provider-row">
              <h3 class="otk-control-label" title={row().integration.name}>
                {row().integration.name}
                {row().integration.mcp ? " (MCP)" : ""}
              </h3>
              <ProviderAccountLabel
                connection={row().active}
                integrationName={row().integration.name}
              />
              <span class="otk-provider-status">{row().connectionLabel}</span>
              <ProviderRowMenu
                input={capture(row().integration)}
                connection={row().active}
                integration
              />
            </div>
            <Show when={row().integration.mismatch}>
              {(issue) => (
                <ProviderMismatch
                  issue={issue()}
                  connect={() =>
                    commands.run("dialog.open", {
                      id: "provider-connect",
                      input: capture({
                        ...row().integration,
                        methods: [issue().method],
                      }),
                    })}
                />
              )}
            </Show>
            <For
              each={row().otherAccounts}
              keyed={(account) =>
                account.kind === "credential" ? account.id : account.label}
            >
              {(account) => (
                <div class="otk-provider-row otk-provider-account-row">
                  <ProviderAccountLabel
                    connection={account()}
                    integrationName={row().integration.name}
                  />
                  <span class="otk-provider-status">
                    {account().needsAuth ? "Sign-in needed" : "Saved account"}
                  </span>
                  <ProviderRowMenu
                    input={capture(row().integration)}
                    connection={account()}
                  />
                </div>
              )}
            </For>
          </article>
        )}
      </For>
      <For each={tools.state.rows} keyed={(row) => row.id}>
        {(row) => (
          <ToolRow
            tool={row()}
            start={() => openToolSignIn(row())}
            retry={() => props.controls.refreshTool(row().id)}
            signOut={(tool, mode) =>
              commands.run("dialog.open", {
                id: "provider-tool-sign-out",
                input: {
                  controls: props.controls,
                  changed,
                  tool,
                  mode,
                  onSwitched: () => void openToolSignIn(row()),
                } satisfies ToolSignOutInput,
              })}
          />
        )}
      </For>
      <Show when={list.snapshot()}>
        <div class="otk-provider-picker">
          <ListPicker
            label="Add provider"
            trigger={<span>Add provider</span>}
            triggerClass="otk-pill"
            search="Search providers"
            groups={groups()}
            onPick={(integration) =>
              void commands.run("dialog.open", {
                id: "provider-connect",
                input: capture(integration),
              })}
          />
        </div>
      </Show>
    </>
  );
}

function ProviderAccountLabel(props: {
  connection?: ProviderConnection;
  integrationName: string;
}) {
  const parts = () =>
    providerAccountParts(
      props.connection?.label ?? "",
      props.integrationName,
      props.connection?.kind === "credential"
        ? props.connection.account
        : undefined,
    );
  return (
    <div class="otk-provider-account-label" title={parts().title || undefined}>
      <span class="otk-control-label">{parts().primary}</span>
      <Show when={parts().secondary}>
        {(text) => <ChromeMeta truncate>{text()}</ChromeMeta>}
      </Show>
    </div>
  );
}

function ProviderAccountMeta(props: { account?: ProviderAccountIdentity }) {
  return (
    <Show when={formatProviderAccount(props.account)}>
      {(text) => <ChromeMeta truncate title={text()}>{text()}</ChromeMeta>}
    </Show>
  );
}

export function ProgramAccountsSummary(props: {
  accounts: ReturnType<typeof projectProgramAccounts>;
}) {
  const statusText = {
    loading: "Loading accounts...",
    ready: "No accounts connected",
    failed: "Could not load accounts",
    unavailable: "Accounts unavailable",
  };
  return (
    <For
      each={props.accounts.items}
      keyed={(item) => item.key}
      fallback={<ChromeMeta>{statusText[props.accounts.tag]}</ChromeMeta>}
    >
      {(item) => (
        <ChromeMeta truncate title={item().account}>
          {metaList([
            item().name,
            item().account !== item().name && item().account,
          ])}
        </ChromeMeta>
      )}
    </For>
  );
}

function ToolRow(
  props: {
    tool: ExternalToolRow;
    start(): Promise<unknown>;
    retry(): Promise<void>;
    signOut(tool: ToolAccount, mode: ToolSignOutMode): Promise<unknown>;
  },
) {
  const action = () => externalToolAction(props.tool.source);
  const account = () =>
    toolAccount(props.tool.name, props.tool.source, props.tool.id);
  const kind = `provider-tool-${createUniqueId()}`;
  toolAccountCommands(kind, account, (tool, mode) => props.signOut(tool, mode));
  const intent = ownedAction(
    "providers.tool.action",
    () => action() === "Retry" ? props.retry() : props.start(),
  );
  const control = useCommandPorts().commands.control(
    intent.commandId,
    undefined,
    {
      target: { label: props.tool.name },
      shown: () => true,
      unshown: "The sign-in action did not run.",
      recovery: "Try the sign-in action again.",
    },
  );
  return (
    <article class="otk-provider-group" aria-label={props.tool.name}>
      <div class="otk-provider-row otk-provider-tool-row">
        <h3 class="otk-control-label" title={props.tool.name}>
          {props.tool.name}
        </h3>
        <Show when={formatProviderAccount(props.tool.source.account)}>
          {(text) => (
            <span class="otk-control-label" title={text()}>{text()}</span>
          )}
        </Show>
        <span class="otk-provider-status" role="status">
          {externalStatusLabel(props.tool.source)}
        </span>
        <Show when={action()}>
          {(label) => (
            <ActionButton class="otk-pill" action={control}>
              {label()}
            </ActionButton>
          )}
        </Show>
        <Show when={account()}>
          <CommandMenu
            label={`Tool actions for ${props.tool.name}`}
            trigger={<MoreIcon />}
            targets={() => [{ kind, data: undefined }]}
          />
        </Show>
      </div>
    </article>
  );
}

function SignOutTool(props: DialogProps<ToolSignOutInput>) {
  const { input } = props;
  const { commands } = useCommandPorts();
  const pending = () => input.controls.toolSignOutPending(input.tool.toolID);
  const switching = input.mode === "switch";
  const label = toolSignOutLabel(input.mode);
  let active = true;
  onCleanup(() => active = false);
  props.guard({ pending });
  const confirm = ownedAction("providers.confirm-tool-sign-out", async () => {
    const signedOut = await input.controls.signOutTool(
      input.tool.toolID,
      input.tool.name,
      input.changed,
    );
    if (signedOut && active) {
      props.close();
      if (switching) input.onSwitched?.();
    }
  });
  const cancel = ownedAction(
    "providers.cancel-tool-sign-out",
    () => props.requestDismiss(),
    { enabled: () => !pending() },
  );
  const target = { label: input.tool.name };
  const confirmControl = commands.control(confirm.commandId, undefined, {
    target,
    shown: () => true,
    unshown: "The sign-out action did not run.",
    recovery: "Check the tool's status and try again.",
  });
  const cancelControl = commands.control(cancel.commandId, undefined, {
    target,
    shown: () => true,
    unshown: "The sign-out dialog did not close.",
    recovery: "Try closing the sign-out dialog again.",
  });
  return (
    <>
      <p>
        {switching
          ? `Switch account for ${input.tool.name}? This signs out the current account and opens sign-in so you can choose a different account.`
          : `Sign out of ${input.tool.name}? Saved sign-in credentials for this tool will be removed.`}
        {" "}
        Your conversation history will not be deleted.
      </p>
      <div class="otk-provider-actions">
        <ActionButton
          class="otk-pill"
          action={cancelControl}
          ref={switching ? undefined : props.initialFocus}
          status="owner-tooltip"
        >
          Cancel
        </ActionButton>
        <ActionButton
          class="otk-pill"
          action={confirmControl}
          appearance={switching ? "primary" : "danger-primary"}
          pendingLabel="Signing out..."
          busy={pending()}
        >
          {label}
        </ActionButton>
      </div>
    </>
  );
}

function SignInTool(props: DialogProps<ToolInput>) {
  const { input } = props;
  const { commands } = useCommandPorts();
  const signIn = input.controls.signIn(
    input.target,
    input.changed,
    input.tool.name,
  );
  const latest = () =>
    input.tools.state.rows.find((row) => row.id === input.tool.id)?.source ??
      input.tool.source;
  const complete = () =>
    signIn.state.phase === "complete" || latest().state === "signed-in";
  const close = ownedAction(
    "providers.close-tool",
    () => complete() ? props.close() : props.requestDismiss(),
  );
  const command = commands.control(
    close.commandId,
    undefined,
    {
      target: { label: input.tool.name },
      shown: () => true,
      unshown: "The sign-in dialog did not close.",
      recovery: "Try closing the sign-in dialog again.",
    },
  );
  const retry = ownedAction(
    "providers.retry-tool",
    () => signIn.connect({ kind: "tool", toolID: input.tool.id }),
    { enabled: () => !signIn.state.pending },
  );
  const retryCommand = commands.control(
    retry.commandId,
    undefined,
    {
      target: { label: input.tool.name },
      shown: () => true,
      unshown: "The sign-in action did not run.",
      recovery: "Try signing in again.",
    },
  );
  onCleanup(signIn.dispose);
  let guidedDirty: (() => boolean) | undefined;
  props.guard({ dirty: () => guidedDirty?.() === true });
  void signIn.connect({ kind: "tool", toolID: input.tool.id });
  return (
    <>
      <p>{input.tool.source.description}</p>
      <Show when={signIn.state.pending && !signIn.state.terminal}>
        <FeedbackStatus
          feedback={{ kind: "pending", text: "Opening sign-in terminal..." }}
        />
      </Show>
      <Show when={signIn.state.terminal} keyed>
        {(terminal) => (
          <GuidedTerminalSignIn
            terminal={terminal}
            phase={signIn.state.phase}
            guided={signIn.state.guided}
            guidedCapable={signIn.state.guidedCapable}
            pending={signIn.state.pending}
            targetLabel={input.tool.name}
            mount={input.mountTerminal}
            complete={(code) => signIn.complete(code)}
            onDirty={(dirty) => guidedDirty = dirty}
          />
        )}
      </Show>
      <FeedbackStatus
        feedback={{ kind: "info", text: externalStatusLabel(latest()) }}
      />
      <ProviderAccountMeta account={latest().account} />
      <div class="otk-provider-actions">
        <Show when={signIn.state.phase === "failed"}>
          <ActionButton class="otk-pill" action={retryCommand}>
            Try again
          </ActionButton>
        </Show>
        <ActionButton class="otk-pill" action={command}>
          {complete() ? "Done" : "Cancel"}
        </ActionButton>
      </div>
    </>
  );
}

function GuidedTerminalSignIn(props: {
  terminal: SignInTerminal;
  phase: ProviderSignIn["state"]["phase"];
  guided?: SignInGuidedState;
  guidedCapable?: true;
  pending: boolean;
  targetLabel: string;
  mount: MountTerminal;
  complete(code: string): Promise<void>;
  onDirty?(dirty?: () => boolean): void;
}) {
  const { commands } = useCommandPorts();
  const [manualTerminal, setManualTerminal] = createSignal(false);
  let codeInput: HTMLInputElement | undefined;
  props.onDirty?.(() => !!codeInput?.isConnected && !!codeInput.value);
  onCleanup(() => props.onDirty?.());
  const showTerminal = () =>
    (!props.guided && !props.guidedCapable) ||
    props.guided?.kind === "interactive" ||
    props.phase === "failed" ||
    manualTerminal();
  const canToggle = () =>
    !!props.guided && props.guided.kind !== "interactive" &&
    props.phase !== "failed";
  const ready = () =>
    props.phase === "waiting" && props.guided?.kind === "ready"
      ? props.guided
      : undefined;
  const progressText = () =>
    props.phase === "waiting" && props.guided?.kind === "starting"
      ? "Starting sign-in..."
      : props.phase === "waiting" && props.guided?.kind === "submitting"
      ? "Completing sign-in..."
      : undefined;
  const toggle = ownedAction(
    "providers.toggle-sign-in-terminal",
    () => setManualTerminal((open) => !open),
  );
  const toggleControl = commands.control(toggle.commandId, undefined, {
    target: { label: props.targetLabel },
    shown: () => true,
    unshown: "The sign-in terminal could not be toggled.",
    recovery: "Select Show terminal again.",
  });
  return (
    <>
      <Show when={progressText()}>
        {(text) => (
          <div class="otk-provider-guided-status">
            <ProgressStatus text={text()} />
          </div>
        )}
      </Show>
      <Show when={ready()}>
        {(state) => (
          <>
            <Show
              when={safeWebUrl(state().url)}
              fallback={<p>This sign-in address cannot be opened safely.</p>}
            >
              {(url) => (
                <LinkActions
                  href={url()}
                  targetLabel={props.targetLabel}
                  description="Open the sign-in page in a new tab."
                />
              )}
            </Show>
            <FieldFeedback validation={state().error} />
            <Form
              title="Finish sign-in"
              submitLabel="Complete sign-in"
              pending={props.pending}
              onSubmit={async (form) => {
                await props.complete(String(form.get("code") ?? ""));
              }}
            >
              <label>
                <span class="otk-control-label">
                  {state().inputKind === "callback-url"
                    ? "Callback URL"
                    : "Authorization code"}
                </span>
                <FormInput
                  name="code"
                  ref={(field) => codeInput = field}
                  type="password"
                  required
                  autocomplete="off"
                />
              </label>
            </Form>
          </>
        )}
      </Show>
      <Show when={canToggle()}>
        <div class="otk-provider-actions">
          <ActionButton class="otk-pill" action={toggleControl}>
            {manualTerminal() ? "Hide terminal" : "Show terminal"}
          </ActionButton>
        </div>
      </Show>
      <Show when={showTerminal()}>
        <ProviderTerminal terminal={props.terminal} mount={props.mount} />
      </Show>
    </>
  );
}

function ProviderTerminal(
  props: { terminal: SignInTerminal; mount: MountTerminal },
) {
  const [state, setState] = createSignal<SignInTerminalState>({
    kind: "connecting",
  });
  const status = () => {
    switch (state().kind) {
      case "connecting":
        return {
          kind: "pending" as const,
          text: "Connecting sign-in terminal...",
        };
      case "disconnected":
        return {
          kind: "pending" as const,
          text: "Terminal disconnected -- reconnecting...",
        };
      case "unavailable":
        return {
          kind: "info" as const,
          text: "The sign-in terminal is unavailable.",
        };
      default:
        return undefined;
    }
  };
  return (
    <div class="otk-provider-terminal">
      <TerminalMount
        id={props.terminal.id}
        label="Sign-in terminal"
        inert={state().kind === "disconnected" || state().kind === "exited"}
        mount={(element) => props.mount(props.terminal, element, setState)}
      />
      <Show when={status()}>
        {(feedback) => <FeedbackStatus feedback={feedback()} />}
      </Show>
    </div>
  );
}

function ProviderMismatch(props: {
  issue: NonNullable<ProviderIntegration["mismatch"]>;
  connect(): Promise<unknown>;
}) {
  const { commands } = useCommandPorts();
  const open = ownedAction("providers.connect-other-way", props.connect);
  const action = commands.control(open.commandId, undefined, {
    target: { label: props.issue.agent },
    shown: () => true,
    unshown: "The provider dialog did not open.",
    recovery: "Select Sign in the other way again.",
  });
  return (
    <div class="otk-provider-mismatch">
      <p>
        {props.issue.agent}'s model {props.issue.model}{" "}
        isn't available with this sign-in
      </p>
      <ActionButton class="otk-pill" action={action}>
        Sign in the other way
      </ActionButton>
    </div>
  );
}

function ProviderRowMenu(
  props: {
    input: ConnectInput;
    connection?: ProviderConnection;
    integration?: true;
  },
) {
  const ports = useCommandPorts();
  const kind = `provider-row-${createUniqueId()}`;
  const label = () =>
    props.integration ? props.input.integration.name : props.connection?.label;
  const saved = () =>
    props.connection?.kind === "credential" ? props.connection : undefined;
  const canConnect = () =>
    !!props.integration && props.input.integration.methods.length > 0;
  const external = () =>
    props.integration ? externalMethodTool(props.input.integration) : undefined;
  for (
    const [order, [action, title]] of ([
      ["rename", "Rename"],
      ["activate", "Make active"],
      ["remove", "Remove"],
    ] as const).entries()
  ) {
    ownedCommand(ports, {
      id: `${kind}.${action}`,
      title,
      category: "Providers",
      scope: "control",
      context: { kind, order, destructive: action === "remove" },
      enabled: () => !!saved() && (action !== "activate" || !props.integration),
      run: () => {
        const connection = saved();
        if (!connection) return;
        return ports.commands.run("dialog.open", {
          id: "provider-account",
          input: { ...props.input, connection, action },
        });
      },
    });
  }
  ownedCommand(ports, {
    id: `${kind}.connect`,
    title: "Connect another account",
    category: "Providers",
    scope: "control",
    context: {
      kind,
      order: 3,
      title: () => props.connection ? "Connect another account" : "Connect",
    },
    enabled: canConnect,
    run: () =>
      ports.commands.run("dialog.open", {
        id: "provider-connect",
        input: props.input,
      }),
  });
  toolAccountCommands(kind, () => external()?.tool, (tool, mode) => {
    const account = external();
    if (!account) return;
    const input = props.input;
    return ports.commands.run("dialog.open", {
      id: "provider-tool-sign-out",
      input: {
        controls: input.controls,
        changed: input.changed,
        tool,
        mode,
        onSwitched: () =>
          void ports.commands.run("dialog.open", {
            id: "provider-connect",
            input: {
              ...input,
              integration: { ...input.integration, methods: [account.method] },
            } satisfies ConnectInput,
          }),
      } satisfies ToolSignOutInput,
    });
  }, 4);
  return (
    <Show when={saved() || canConnect()}>
      <CommandMenu
        label={`${
          props.integration ? "Provider" : "Account"
        } actions for ${label()}`}
        trigger={<MoreIcon />}
        targets={() => [{ kind, data: undefined }]}
      />
    </Show>
  );
}

function ConnectProvider(props: DialogProps<ConnectInput>) {
  const input = props.input;
  const { commands } = useCommandPorts();
  const target = { ...input.target, integrationID: input.integration.id };
  const signIn = input.controls.signIn(
    target,
    input.changed,
    input.integration.name,
    { list: input.list, integration: input.integration },
  );
  // The provider owner projects one method; the dialog performs that action.
  const method = input.integration.methods[0];
  const external = createMemo(() => signIn.externalView(method));
  const tool = () =>
    !signIn.state.pending && method?.kind === "external"
      ? toolAccount(method.label, external()?.source)
      : undefined;
  const accountActions = toolAccountCommands(
    `provider-connect-${createUniqueId()}`,
    tool,
    (tool, mode) =>
      props.requestDismiss(() =>
        void commands.run("dialog.open", {
          id: "provider-tool-sign-out",
          input: {
            controls: input.controls,
            changed: input.changed,
            tool,
            mode,
            onSwitched: () =>
              void commands.run("dialog.open", {
                id: "provider-connect",
                input,
              }),
          } satisfies ToolSignOutInput,
        })
      ),
  );
  const complete = () =>
    signIn.state.phase === "complete" || external()?.complete;
  const activeAccount = () => {
    const connection = input.list.snapshot()?.choices.find((row) =>
      row.integration.id === input.integration.id
    )?.active;
    return newlyConnectedProviderAccount(
      input.integration.connections,
      connection,
    );
  };
  const close = ownedAction(
    "providers.close-connect",
    () => complete() ? props.close() : props.requestDismiss(),
  );
  const closeControl = useCommandPorts().commands.control(
    close.commandId,
    undefined,
    {
      target: { label: input.integration.name },
      shown: () => true, // The dialog's captured close port retires only this owner.
      unshown: "The provider dialog did not close.",
      recovery: "Try closing the provider dialog again.",
    },
  );
  onCleanup(signIn.dispose);
  let authorization: HTMLInputElement | undefined;
  let fieldsDirty: (() => boolean) | undefined;
  let guidedDirty: (() => boolean) | undefined;
  props.guard({
    dirty: () =>
      !!authorization?.isConnected && !!authorization.value ||
      fieldsDirty?.() === true ||
      guidedDirty?.() === true,
  });
  const oauth = () => {
    const attempt = signIn.state.attempt;
    return attempt?.kind === "oauth" ? attempt : undefined;
  };
  const deviceCode = () => oauth()?.deviceCode;
  const copy = ownedAction("providers.copy-device-code", async () => {
    const code = deviceCode();
    if (code) await copyText(code);
  });
  const copyControl = useCommandPorts().commands.control(
    copy.commandId,
    undefined,
    {
      target: { label: input.integration.name },
      shown: () => true,
      unshown: "The device code could not be copied.",
      recovery: "Select and copy the device code manually.",
    },
  );
  const start = (method: ProviderMethod, key: string, answer: FormAnswer) => {
    if (
      method.kind === "external" && external()?.action === "Retry" &&
      method.source?.toolID
    ) {
      return input.controls.refreshTool(method.source.toolID);
    }
    const request: ProviderStart = method.kind === "key"
      ? { ...target, kind: "key", key, answer }
      : method.kind === "command"
      ? { ...target, kind: "command", methodID: method.id }
      : method.kind === "external"
      ? {
        ...target,
        kind: method.kind,
        methodID: method.id,
        answer,
        ...(external()?.signIn ? { signIn: true as const } : {}),
      }
      : { ...target, kind: method.kind, methodID: method.id, answer };
    return signIn.connect(request);
  };
  return (
    <>
      <Show when={external()}>
        {(status) => (
          <>
            <p>{status().description}</p>
            <FeedbackStatus
              feedback={{ kind: "info", text: status().label }}
            />
            <ProviderAccountMeta account={status().source?.account} />
            <Show when={status().reason}>
              {(reason) => <p>{reason()}</p>}
            </Show>
          </>
        )}
      </Show>
      <Show when={signIn.state.phase !== "waiting" && tool()}>
        {(account) => (
          <div class="otk-provider-actions">
            {accountActions.map((item) => (
              <Show when={item.offered()}>
                <ActionButton
                  class="otk-pill"
                  action={commands.control(item.id, undefined, {
                    target: { label: account().name },
                    shown: () => true,
                    unshown: "The sign-out dialog did not open.",
                    recovery: "Try opening the sign-out dialog again.",
                  })}
                >
                  {item.title}
                </ActionButton>
              </Show>
            ))}
          </div>
        )}
      </Show>
      <Show when={signIn.state.terminal} keyed>
        {(terminal) => (
          <GuidedTerminalSignIn
            terminal={terminal}
            phase={signIn.state.phase}
            guided={signIn.state.guided}
            guidedCapable={signIn.state.guidedCapable}
            pending={signIn.state.pending}
            targetLabel={input.integration.name}
            mount={input.mountTerminal}
            complete={(code) => signIn.complete(code)}
            onDirty={(dirty) => guidedDirty = dirty}
          />
        )}
      </Show>
      <Show
        when={signIn.state.phase !== "waiting" &&
          signIn.state.phase !== "complete"}
      >
        <Show when={method} keyed>
          {(current) => (
            <Show when={current.kind !== "external" || external()?.action}>
              <ProviderInputs
                method={current}
                submitLabel={external()?.action}
                pending={signIn.state.pending}
                onDirty={(dirty) =>
                  fieldsDirty = dirty}
                start={(key, answer) => start(current, key, answer)}
              />
            </Show>
          )}
        </Show>
      </Show>
      <Show when={oauth()}>
        {(details) => (
          <>
            <Show when={!deviceCode()}>
              <p>{details().instructions}</p>
            </Show>
            <div class={deviceCode() ? "otk-provider-device" : undefined}>
              <Show when={deviceCode()}>
                {(code) => (
                  <>
                    <code class="otk-provider-code">{code()}</code>
                    <ActionButton class="otk-pill" action={copyControl}>
                      Copy
                    </ActionButton>
                  </>
                )}
              </Show>
              <Show
                when={safeWebUrl(details().url)}
                fallback={<p>This sign-in address cannot be opened safely.</p>}
              >
                {(url) => (
                  <LinkActions
                    href={url()}
                    targetLabel={input.integration.name}
                    description="Open the provider's sign-in page in a new tab."
                  />
                )}
              </Show>
            </div>
            <Show when={details().mode === "code" || details().paste}>
              <Form
                title="Finish sign-in"
                submitLabel="Complete sign-in"
                pending={signIn.state.pending}
                onSubmit={async (form) => {
                  await signIn.complete(String(form.get("code") ?? ""));
                }}
              >
                <label>
                  <span class="otk-control-label">
                    {details().paste ? "Callback URL" : "Authorization code"}
                  </span>
                  <FormInput
                    name="code"
                    ref={(field) => authorization = field}
                    type="password"
                    required
                    autocomplete="off"
                  />
                </label>
              </Form>
            </Show>
          </>
        )}
      </Show>
      <Show when={signIn.state.phase === "waiting" && !signIn.state.terminal}>
        <FeedbackStatus
          feedback={{ kind: "pending", text: "Waiting for sign-in..." }}
        />
      </Show>
      <Show when={signIn.state.phase === "complete" && !external()}>
        <FeedbackStatus feedback={{ kind: "info", text: "Connected" }} />
        <ProviderAccountMeta account={activeAccount()} />
      </Show>
      <ActionButton class="otk-pill" action={closeControl}>
        {complete() ? "Done" : "Cancel"}
      </ActionButton>
    </>
  );
}

function ProviderInputs(props: {
  method: ProviderMethod;
  submitLabel?: string;
  pending: boolean;
  onDirty(dirty?: () => boolean): void;
  start(key: string, answer: FormAnswer): Promise<void>;
}) {
  const form = createForm(
    {
      id: "provider",
      owner: { kind: "location", directory: "" },
      directory: "",
      title: props.method.label,
      fields: "fields" in props.method ? props.method.fields ?? [] : [],
    },
    solidState,
    {
      getFormDraft: () => undefined,
      saveFormDraft() {},
      forgetFormDraft() {},
    },
  );
  const derived = () => form.derive();
  let apiKey: HTMLInputElement | undefined;
  props.onDirty(() =>
    !!apiKey?.value || Object.keys(form.state.drafts).length > 0
  );
  onCleanup(() => props.onDirty());
  const [attempted, attempt] = createSignal(false);
  return (
    <Form
      title="Connect provider"
      submitLabel={props.submitLabel ??
        (props.method.kind === "oauth" ? "Start sign-in" : "Connect")}
      pending={props.pending}
      onSubmit={async (values) => {
        attempt(true);
        if (Object.keys(derived().issues).length) return;
        await props.start(String(values.get("key") ?? ""), derived().answer);
      }}
    >
      <Show when={props.method.kind === "key"}>
        <label>
          <span class="otk-control-label">API key</span>
          <FormInput
            type="password"
            name="key"
            ref={(field) => apiKey = field}
            required
            autocomplete="off"
          />
        </label>
      </Show>
      <Show
        when={props.method.kind === "command" && props.method.command.join(" ")}
      >
        {(command) => (
          <p>
            Runs <code>{command()}</code> on this server.
          </p>
        )}
      </Show>
      <For each={derived().visible} keyed={(field) => field.key}>
        {(field) => (
          <div
            class="otk-provider-field"
            role="group"
            aria-label={field().title || field().key}
          >
            <span
              class="otk-control-label"
              title={field().title || field().key}
            >
              {field().title || field().key}
            </span>
            <Show when={field().description}>
              {(description) => <p>{description()}</p>}
            </Show>
            <FormField
              field={field()}
              draft={form.state.drafts[field().key] ?? {}}
              value={derived().answer[field().key]}
              onText={(value) => form.text(field().key, value)}
              onValue={(value) => form.set(field().key, value)}
              onChoice={(value) => form.pick(field().key, value)}
              onCustomText={(value) => form.customText(field().key, value)}
              onAddCustom={() => form.addCustom(field().key)}
            />
            <Show when={attempted() && derived().issues[field().key]}>
              {(issue) => <FeedbackStatus validation={issue()} />}
            </Show>
          </div>
        )}
      </For>
    </Form>
  );
}

function ProviderAccount(props: DialogProps<AccountInput>) {
  const input = props.input;
  const account = input.controls.account(
    {
      ...input.target,
      integrationID: input.integration.id,
      connectionID: input.connection.id,
    },
    input.changed,
    input.connection.label,
  );
  let name: HTMLInputElement | undefined;
  props.guard({
    dirty: () => !!name && name.value !== input.connection.label,
    pending: () => input.action === "remove" && account.state.pending,
  });
  const label = input.action === "rename"
    ? "Save name"
    : input.action === "remove"
    ? "Remove account"
    : "Make active";
  return (
    <Form
      title={label}
      submitLabel={label}
      pending={account.state.pending}
      onSubmit={async (values) => {
        if (
          await account.apply(
            input.action === "rename"
              ? { kind: "rename", label: String(values.get("label") ?? "") }
              : { kind: input.action },
          )
        ) props.close();
      }}
    >
      <Show when={input.action === "rename"}>
        <label>
          <span class="otk-control-label">Name</span>
          <FormInput
            required
            name="label"
            value={input.connection.label}
            ref={(field) => name = field}
          />
        </label>
      </Show>
      <Show when={input.action === "remove"}>
        <p>Remove this saved account from {input.integration.name}?</p>
      </Show>
      <Show when={input.action === "activate"}>
        <p>Use this account for {input.integration.name}?</p>
      </Show>
    </Form>
  );
}
