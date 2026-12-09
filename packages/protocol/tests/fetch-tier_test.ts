// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import {
  FETCH_SLOTS,
  type FetchContext,
  type FetchDemand,
  type FetchTier,
  fetchTier,
} from "../mod.ts";

const session = { instanceID: "local", id: "session" };
const otherSession = { ...session, id: "other-session" };
const foreignSession = { ...session, instanceID: "remote" };
const project = { instanceID: "local", id: "project" };
const otherProject = { ...project, id: "other-project" };
const foreignProject = { ...project, instanceID: "remote" };
const globalProject = { ...project, instanceID: null };
const task = { instanceID: "local", id: "task" };
const otherTask = { ...task, id: "other-task" };
const foreignTask = { ...task, instanceID: "remote" };
const current = {
  currentSession: { ...session },
  currentProject: { ...project },
  currentTask: { ...task },
};
const globalCurrent = { ...current, currentProject: { ...globalProject } };

const cases: {
  name: string;
  demand: FetchDemand;
  context?: FetchContext;
  expected: FetchTier | undefined;
}[] = [
  {
    name: "0b: attention summary without a selection",
    demand: { kind: "attentionSummary" },
    context: {},
    expected: { step: "0b", lane: "interactive" },
  },
  {
    name: "1: current body before its ancestors are known",
    demand: { kind: "content", session, attention: false },
    context: { currentSession: session },
    expected: { step: 1, lane: "interactive", reservation: "current" },
  },
  {
    name: "1: current reservation wins over attention",
    demand: { kind: "content", session, attention: true },
    expected: { step: 1, lane: "interactive", reservation: "current" },
  },
  {
    name: "1a: authoritative attention without a selection",
    demand: { kind: "content", session: otherSession, attention: true },
    context: {},
    expected: { step: "1a", lane: "interactive", reservation: "attention" },
  },
  {
    name: "2: tasks for the current project without a current session",
    demand: { kind: "projectTasks", project },
    context: { currentProject: { ...project } },
    expected: { step: 2, lane: "background" },
  },
  {
    name: "3: current task in the current project",
    demand: { kind: "taskSessions", project, task },
    expected: { step: 3, lane: "background" },
  },
  {
    name: "4: another stored task in the current project",
    demand: { kind: "taskSessions", project, task: otherTask },
    expected: { step: 4, lane: "background" },
  },
  {
    name: "4: a stored task when no task is current",
    demand: { kind: "taskSessions", project, task },
    context: { currentProject: project },
    expected: { step: 4, lane: "background" },
  },
  {
    name: "5: programs and projects without a selection",
    demand: { kind: "programsAndProjects" },
    context: {},
    expected: { step: 5, lane: "background" },
  },
  {
    name: "6: recent sessions for another project",
    demand: { kind: "recentSessions", project: otherProject },
    expected: { step: 6, lane: "background" },
  },
  {
    name: "7: task page for another project",
    demand: { kind: "tasksPage", project: otherProject },
    expected: { step: 7, lane: "background" },
  },
  {
    name: "a non-current non-attention body never qualifies",
    demand: { kind: "content", session: otherSession, attention: false },
    expected: undefined,
  },
  {
    name: "a body without selection or attention does not qualify",
    demand: { kind: "content", session, attention: false },
    context: {},
    expected: undefined,
  },
  {
    name: "a session with the same ID on another instance is not current",
    demand: { kind: "content", session: foreignSession, attention: false },
    expected: undefined,
  },
  {
    name: "1a: a same-ID session on another instance can qualify by attention",
    demand: { kind: "content", session: foreignSession, attention: true },
    expected: { step: "1a", lane: "interactive", reservation: "attention" },
  },
  {
    name: "projectTasks needs an exact project identity",
    demand: { kind: "projectTasks", project: foreignProject },
    expected: undefined,
  },
  {
    name: "taskSessions does not accept the current task in another project",
    demand: { kind: "taskSessions", project: otherProject, task },
    expected: undefined,
  },
  {
    name: "taskSessions rejects a same-ID project and task on another instance",
    demand: {
      kind: "taskSessions",
      project: foreignProject,
      task: foreignTask,
    },
    expected: undefined,
  },
  {
    name: "2: a server-global project can be current",
    demand: { kind: "projectTasks", project: globalProject },
    context: globalCurrent,
    expected: { step: 2, lane: "background" },
  },
  {
    name: "3: a native current task can belong to a global project",
    demand: { kind: "taskSessions", project: globalProject, task },
    context: globalCurrent,
    expected: { step: 3, lane: "background" },
  },
  {
    name: "projectTasks rejects a native project with the global project's ID",
    demand: { kind: "projectTasks", project },
    context: globalCurrent,
    expected: undefined,
  },
  {
    name: "taskSessions requires the global project even for the current task",
    demand: { kind: "taskSessions", project, task },
    context: globalCurrent,
    expected: undefined,
  },
  {
    name: "4: a task is not current solely because its ID matches",
    demand: { kind: "taskSessions", project: globalProject, task: foreignTask },
    context: globalCurrent,
    expected: { step: 4, lane: "background" },
  },
  {
    name: "recentSessions excludes the current project",
    demand: { kind: "recentSessions", project },
    expected: undefined,
  },
  {
    name: "tasksPage excludes the current project",
    demand: { kind: "tasksPage", project },
    expected: undefined,
  },
  {
    name: "6: a same-ID project on another instance is an other project",
    demand: { kind: "recentSessions", project: foreignProject },
    expected: { step: 6, lane: "background" },
  },
  {
    name: "7: a same-ID project on another instance is an other project",
    demand: { kind: "tasksPage", project: foreignProject },
    expected: { step: 7, lane: "background" },
  },
  {
    name: "6: a native project with the current global project's ID is other",
    demand: { kind: "recentSessions", project },
    context: globalCurrent,
    expected: { step: 6, lane: "background" },
  },
  {
    name: "7: a native project with the current global project's ID is other",
    demand: { kind: "tasksPage", project },
    context: globalCurrent,
    expected: { step: 7, lane: "background" },
  },
  {
    name: "projectTasks skips step 2 without a current project",
    demand: { kind: "projectTasks", project },
    context: { currentSession: session },
    expected: undefined,
  },
  {
    name: "taskSessions skips step 3 without a current project",
    demand: { kind: "taskSessions", project, task },
    context: { currentTask: task },
    expected: undefined,
  },
  {
    name: "taskSessions skips step 4 without a current project",
    demand: { kind: "taskSessions", project, task },
    context: {},
    expected: undefined,
  },
  {
    name: "6: every known project is other without a current project",
    demand: { kind: "recentSessions", project },
    context: {},
    expected: { step: 6, lane: "background" },
  },
  {
    name: "7: every known project is other without a current project",
    demand: { kind: "tasksPage", project },
    context: {},
    expected: { step: 7, lane: "background" },
  },
];

for (const { name, demand, context = current, expected } of cases) {
  Deno.test(`fetchTier: ${name}`, () => {
    assertEquals(fetchTier(demand, context), expected);
  });
}

Deno.test("fetch slots reserve one each for current, attention and background", () => {
  assertEquals(FETCH_SLOTS, { current: 1, attention: 1, background: 1 });
  assertEquals(Object.isFrozen(FETCH_SLOTS), true);
});
