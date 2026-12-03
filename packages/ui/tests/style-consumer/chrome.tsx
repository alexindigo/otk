// SPDX-License-Identifier: LGPL-3.0-only
import { createSignal, Show } from "solid-js";
import {
  type ActionControl,
  createDisclosures,
  createTabs,
  type TaskMember,
} from "@otk/client";
import { solidState } from "../../state/binding.ts";
import { DEFAULT_PREFS } from "@otk/protocol";
import ProjectTabs from "../../components/ProjectTabs.tsx";
import ProjectInbox from "../../components/ProjectInbox.tsx";
import { PlusIcon } from "../../components/ChromeIcons.tsx";
import Popover from "../../components/surface/Popover.tsx";
import TaskMembers from "../../components/TaskMembers.tsx";
const tabs = createTabs(() =>
  Promise.reject(new Error("No promotion expected"))
);
const project = { sidecarId: "local", directory: "/workspace/project" };
const members: TaskMember[] = [
  "Original editor design",
  "Controller synchronization",
  "Integration coverage",
  "Performance review",
  "Playground documentation",
].map((title, index) => ({
  id: String(index),
  title,
  lamp: { state: index === 0 ? "working" : "none" },
  required: index === 0,
}));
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
          <TaskMembers
            task="Editor"
            members={members.slice(0, count())}
            selected={selected()}
            openAction={(row) => select(row.id)}
            target={(sessionID) => ({
              kind: "session",
              data: {
                ...project,
                sessionID,
                origin: "chip",
                title: members[Number(sessionID)].title,
              },
            })}
            current={() => <span>{members[Number(selected())].title}</span>}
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
