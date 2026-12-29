// SPDX-License-Identifier: LGPL-3.0-only
import { Portal, render } from "@solidjs/web";
import { createSignal, onCleanup, Show } from "solid-js";
import {
  CommandHub,
  createDisclosures,
  type CreateSessionIntent,
  type OperationReportPort,
  SidecarConnection,
} from "@otk/client";
import { DisclosuresProvider } from "../../components/Disclosure.tsx";
import {
  DEFAULT_PREFS,
  type InboxSnapshot,
  type IndexEntry,
} from "@otk/protocol";
import { CommandProvider } from "../../keyboard/context.tsx";
import { createUiRegistries, UiProvider } from "../../registries/context.tsx";
import { ThemeRegistry } from "../../theme/registry.ts";
import { browserThemeEnvironment, ThemeEngine } from "../../theme/engine.ts";
import { registerOtkThemes } from "../../features/theme/otk.ts";
import { paintVisualPreferences } from "../../features/visual.ts";
import Toasts from "../../components/Toasts.tsx";
import { applicationNotifications } from "../../shell/notifications.ts";
import "@fontsource/ibm-plex-sans/400.css";
import "@fontsource/ibm-plex-sans/500.css";
import "@fontsource/ibm-plex-sans/600.css";
import "@fontsource/ibm-plex-mono/400.css";
import "./scene.css" with { type: "text" };

const themes = new ThemeRegistry();
registerOtkThemes(themes);
const theme = new ThemeEngine(themes, browserThemeEnvironment(), "otk-dark");
theme.start();
const server = new URL(location.href).searchParams.get("server");
if (server) {
  const connection = new SidecarConnection(server, {
    status() {},
    frame(frame) {
      if (frame.t !== "prefs") return;
      theme.commit(frame.prefs.theme, frame.prefs.systemLightTheme);
      paintVisualPreferences(frame.prefs);
    },
  });
  await connection.connect();
}
const driver = {
  engine: theme,
  theme: (id: string) => theme.commit(id),
  reserve: (_value: boolean) => {},
  collapse: (_value: boolean) => {},
  conceal: (_value: boolean) => {},
  lists: (
    _members: string[],
    _selected?: string,
    _editing?: string,
    _publication?: { entries: IndexEntry[]; inbox: InboxSnapshot },
    _opened?: readonly string[],
  ) => {},
  createdSessions: (): readonly CreateSessionIntent[] => [],
  menuItems: (_keys: string[]) => {},
  taskMembers: (_count: 1 | 2 | 5) => {},
  feedback: (_state: "clear" | "pending" | "error") => {},
  reconnectNotice: () => {},
  holdMenu: (_value: boolean) => {},
  settleMenu: (_failed: boolean) => {},
  fieldFailure: (_name: string) => {},
  feedbackOwner: (_index: number) => {},
  mountFeedback: (_value: boolean) => {},
  emitFeedback: (
    _index: number,
    _kind: "pending" | "connection" | "error",
  ) => {},
  settlePreference: () => {},
  resetNotice: () => {},
  settleNotice: () => {},
  refreshNotice: () => {},
  failRollback: () => {},
  modal: (_element?: HTMLDialogElement) => {},
};
declare global {
  var styleTest: typeof driver;
}
globalThis.styleTest = driver;
const scenes = {
  prose: () => import("./prose.tsx"),
  journal: () => import("./journal.tsx"),
  siblings: () => import("./siblings.tsx"),
  chrome: () => import("./chrome.tsx"),
  "clock-tick": () => import("./clock-tick.tsx"),
  lists: () => import("./lists.tsx"),
  "virtual-list-focus": () => import("./virtual-list-focus.tsx"),
  "record-lifetime": () => import("./record-lifetime.tsx"),
  "render-stability": () => import("./render-stability.tsx"),
  requests: () => import("./requests.tsx"),
  forms: () => import("./forms.tsx"),
  "feedback-owners": () => import("./feedback-owners.tsx"),
  "preference-feedback": () => import("./preference-feedback.tsx"),
  "notice-lifetime": () => import("./notice-lifetime.tsx"),
  failures: () => import("./failures.tsx"),
  "notice-causes": () => import("./notice-causes.tsx"),
  "settlement-conflicts": () => import("./settlement-conflicts.tsx"),
  "request-lifetime": () => import("./request-lifetime.tsx"),
  "feedback-stability": () => import("./feedback-stability.tsx"),
  "command-failures": () => import("./command-failures.tsx"),
  "error-surfaces": () => import("./error-surfaces.tsx"),
  "failure-layout": () => import("./failure-layout.tsx"),
  "fold-timing": () => import("./fold-timing.tsx"),
  uiconv: () => import("./ui-conventions.tsx"),
  "sidebar-rows": () => import("./sidebar-rows.tsx"),
  execution: () => import("./execution.tsx"),
};
const name = new URL(location.href).searchParams.get(
  "scene",
) as keyof typeof scenes;
const { default: Scene } = await scenes[name]();
const disclosures = createDisclosures({});
render(() => {
  const operation: { report?: OperationReportPort } = {};
  const commands = new CommandHub(
    undefined,
    undefined,
    undefined,
    (notice) => operation.report?.(notice),
  );
  const notifications = [
      "forms",
      "preference-feedback",
      "lists",
      "feedback-stability",
      "notice-lifetime",
    ].includes(name)
    ? applicationNotifications({
      commands,
      prefs: () => DEFAULT_PREFS,
      selection: () => undefined,
      viewing: () => false,
      entry: () => undefined,
      observeEntries: () => () => {},
      connection: () => {
        throw new Error("No fixture connection");
      },
      entities: () => {
        throw new Error("No fixture attention");
      },
      disclosures,
    })
    : undefined;
  operation.report = notifications?.report;
  const [modal, setModal] = createSignal<HTMLDialogElement>();
  styleTest.modal = setModal;
  onCleanup(() => notifications?.stop());
  return (
    <CommandProvider
      commands={commands}
      reportOperation={notifications?.report}
    >
      <UiProvider registries={createUiRegistries()}>
        <DisclosuresProvider owner={disclosures}>
          <main class="style-scene">
            <h1>Component style boundaries</h1>
            <Scene />
          </main>
          <Show when={notifications}>
            {(owner) => (
              <Portal mount={modal() ?? document.body}>
                <Toasts model={owner().toast} onMore={() => {}} />
              </Portal>
            )}
          </Show>
        </DisclosuresProvider>
      </UiProvider>
    </CommandProvider>
  );
}, document.getElementById("app")!);
await document.fonts.ready;
document.documentElement.dataset.ready = "true";
