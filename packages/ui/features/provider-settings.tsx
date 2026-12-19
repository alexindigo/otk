// SPDX-License-Identifier: LGPL-3.0-only
import {
  createEffect,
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
  formatProviderAccount,
  newlyConnectedProviderAccount,
  type projectProgramAccounts,
  providerAccountParts,
  type ProviderControls,
  type ProviderList,
  type ProviderTools,
} from "@otk/client";
import type {
  ExternalToolRow,
  FormAnswer,
  ProviderAccountIdentity,
  ProviderConnection,
  ProviderDialogTarget,
  ProviderIntegration,
  ProviderLocation,
  ProviderMethod,
  ProviderStart,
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
import TerminalMount from "../components/TerminalMount.tsx";
import Link from "../components/Link.tsx";
import "./provider-settings.css" with { type: "text" };

interface ServerInput {
  controls: ProviderControls;
  target: ProviderLocation;
  changed(): void;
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
  unavailable: () => void,
) => () => void;
interface AccountInput extends ConnectInput {
  connection: Extract<
    ProviderIntegration["connections"][number],
    { kind: "credential" }
  >;
  action: "rename" | "remove" | "activate";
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
            start={() =>
              commands.run("dialog.open", {
                id: "provider-tool-sign-in",
                input: {
                  controls: props.controls,
                  target,
                  changed,
                  tool: row(),
                  tools,
                  mountTerminal: props.mountTerminal,
                } satisfies ToolInput,
              })}
            retry={() => props.controls.refreshTool(row().id)}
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
  },
) {
  const action = () => externalToolAction(props.tool.source);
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
      </div>
    </article>
  );
}

function SignInTool(props: DialogProps<ToolInput>) {
  const { input } = props;
  const signIn = input.controls.signIn(
    input.target,
    input.changed,
    input.tool.name,
  );
  const latest = () =>
    input.tools.state.rows.find((row) => row.id === input.tool.id)?.source ??
      input.tool.source;
  const complete = () => latest().state === "signed-in";
  const close = ownedAction(
    "providers.close-tool",
    () => complete() ? props.close() : props.requestDismiss(),
  );
  const command = useCommandPorts().commands.control(
    close.commandId,
    undefined,
    {
      target: { label: input.tool.name },
      shown: () => true,
      unshown: "The sign-in dialog did not close.",
      recovery: "Try closing the sign-in dialog again.",
    },
  );
  createEffect(() => !!signIn.state.terminal, (launched) => {
    if (!launched) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    async function check() {
      if (stopped || complete()) return;
      await input.controls.refreshTool(input.tool.id);
      if (!stopped) timer = setTimeout(check, 2_500);
    }
    timer = setTimeout(check, 1_000);
    onCleanup(() => {
      stopped = true;
      clearTimeout(timer);
    });
  });
  onCleanup(signIn.dispose);
  void signIn.connect({ kind: "tool", toolID: input.tool.id });
  return (
    <>
      <p>{input.tool.source.description}</p>
      <Show when={signIn.state.pending}>
        <FeedbackStatus
          feedback={{ kind: "pending", text: "Opening sign-in terminal..." }}
        />
      </Show>
      <Show when={signIn.state.terminal} keyed>
        {(terminal) => (
          <ProviderTerminal terminal={terminal} mount={input.mountTerminal} />
        )}
      </Show>
      <FeedbackStatus
        feedback={{ kind: "info", text: externalStatusLabel(latest()) }}
      />
      <ProviderAccountMeta account={latest().account} />
      <ActionButton class="otk-pill" action={command}>
        {complete() ? "Done" : "Cancel"}
      </ActionButton>
    </>
  );
}

function ProviderTerminal(
  props: { terminal: SignInTerminal; mount: MountTerminal },
) {
  const [unavailable, setUnavailable] = createSignal(false);
  return (
    <div class="otk-provider-terminal">
      <TerminalMount
        id={props.terminal.id}
        label="Sign-in terminal"
        mount={(element) =>
          props.mount(props.terminal, element, () => setUnavailable(true))}
      />
      <Show when={unavailable()}>
        <FeedbackStatus
          feedback={{
            kind: "info",
            text: "The sign-in terminal is unavailable.",
          }}
        />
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
  createEffect(() => {
    return method?.kind === "external" ? method.id : undefined;
  }, signIn.external);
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
  props.guard({
    dirty: () =>
      !!authorization?.isConnected && !!authorization.value ||
      fieldsDirty?.() === true,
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
      <Show
        when={signIn.state.phase === "idle" ||
          signIn.state.phase === "failed" || signIn.state.phase === "expired"}
      >
        <Show when={external()}>
          {(status) => (
            <>
              <p>{status().description}</p>
              <FeedbackStatus
                feedback={{ kind: "info", text: status().label }}
              />
              <ProviderAccountMeta account={status().account} />
              <Show when={status().reason}>
                {(reason) => <p>{reason()}</p>}
              </Show>
            </>
          )}
        </Show>
        <Show when={signIn.state.terminal} keyed>
          {(terminal) => (
            <ProviderTerminal terminal={terminal} mount={input.mountTerminal} />
          )}
        </Show>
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
              <Link
                class="otk-pill"
                description="Open the provider's sign-in page in a new tab."
                href={details().url}
                newTab
              >
                Open sign-in page
              </Link>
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
      <Show when={signIn.state.phase === "waiting"}>
        <FeedbackStatus
          feedback={{ kind: "pending", text: "Waiting for sign-in..." }}
        />
      </Show>
      <Show when={signIn.state.phase === "complete"}>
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
