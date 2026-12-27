// SPDX-License-Identifier: LGPL-3.0-only
import { createSignal, Show } from "solid-js";
import {
  type ActionControl,
  createDisclosures,
  createTabs,
  hashFor,
} from "@otk/client";
import { solidState } from "../../state/binding.ts";
import { DEFAULT_PREFS } from "@otk/protocol";
import ProjectTabs from "../../components/ProjectTabs.tsx";
import ProjectInbox from "../../components/ProjectInbox.tsx";
import { PlusIcon } from "../../components/ChromeIcons.tsx";
import Popover from "../../components/surface/Popover.tsx";
import CrumbRow from "../../components/CrumbRow.tsx";
import type { CrumbItem } from "../../components/Crumb.tsx";
const tabs = createTabs(() =>
  Promise.reject(new Error("No promotion expected"))
);
const project = { sidecarId: "local", directory: "/workspace/project" };
const titles = [
  "Original editor design",
  "Controller synchronization",
  "Integration coverage",
  "Performance review",
  "Playground documentation",
];
export default function Scene() {
  const tree = createDisclosures({ factory: solidState });
  const [reserve, setReserve] = createSignal(false),
    [collapsed, setCollapsed] = createSignal(false);
  const [count, setCount] = createSignal<1 | 2 | 5>();
  const [selected, setSelected] = createSignal("0");
  const select = (id: string): ActionControl => ({
    availability: () => ({ available: true }),
    subscribe: () => () => {},
    run: () => {
      setSelected(id);
      return Promise.resolve({ kind: "shown" });
    },
  });
  const items = (): CrumbItem[] =>
    titles.slice(0, count()).map((title, index) => {
      const sessionID = String(index);
      const light = index === 0 ? "working" : "none";
      return {
        key: sessionID,
        sessionID,
        title,
        lamp: { state: light },
        light,
        href: hashFor({ sidecarId: project.sidecarId, sessionID }),
        actions: project,
        current: selected() === sessionID,
        required: index === 0,
        family: sessionID,
        visibleDepth: 0,
        kind: "member",
        activePath: selected() === sessionID,
        depth: 0,
        helper: false,
      };
    });
  styleTest.taskMembers = (count) => {
    setSelected(String(count - 1));
    setCount(count);
  };
  styleTest.reserve = setReserve;
  styleTest.collapse = setCollapsed;
  return (
    <div class="style-chrome">
      <ProjectInbox
        disclosure={tree}
        projects={[]}
        duplicateName={() => false}
        servers={[{
          id: "local",
          label: "Serving server",
          baseUrl: "",
          status: "connected",
          harness: "connected",
          connectionVersion: 1,
          capabilities: [],
        }]}
        prefs={{
          ...DEFAULT_PREFS,
          shellLayout: {
            ...DEFAULT_PREFS.shellLayout,
            leftCollapsed: collapsed(),
          },
        }}
        ready
        onOpen={() => {}}
        onInactive={() => Promise.resolve()}
        onLayout={() => Promise.resolve()}
      />
      <div>
        <ProjectTabs
          project={project}
          model={tabs}
          entries={[]}
          inbox={{
            projects: [],
            tasks: [],
            seen: {},
            finishes: {},
            pathTemplates: [],
          }}
          ready
          trailing={
            <Show when={reserve()}>
              <button
                type="button"
                class="otk-icon-button"
                aria-label="Trailing action"
              >
                <PlusIcon />
              </button>
            </Show>
          }
          onOpen={() => true}
          onEmpty={() => true}
          onSelectTask={() => Promise.resolve()}
          createOffer={() => undefined}
          onCreateSession={() => Promise.resolve()}
          actions={{
            create: () => Promise.reject(new Error("unused")),
            rename: () => Promise.resolve(),
            close: () => Promise.resolve(),
            reorder: () => Promise.resolve(),
            add: () => Promise.resolve(),
          }}
        />
        <Show when={count()}>
          <CrumbRow
            task="Editor"
            items={items()}
            actions={{
              onOpen: (row) => select(row.key),
              onVisible: (keys) =>
                items().filter((row) => keys.includes(row.key)),
              onMenu: () => undefined,
              onFocus: () => undefined,
              onRename: {
                onEdit: () => {},
                onCancel: () => {},
                onCommit: () => {},
              },
            }}
          />
        </Show>
        <Popover
          label="Slot control"
          trigger="Trigger slot"
          {...{ triggerClass: "consumer-trigger" }}
        >
          <p>Flowing content</p>
        </Popover>
      </div>
    </div>
  );
}
