// SPDX-License-Identifier: LGPL-3.0-only
import { type Element, For, Show } from "solid-js";
import { instanceLabel, type ProgramTemplate } from "@otk/protocol";
import {
  executionAccountPlace,
  otherExecutionScope,
  type PlaceInstanceStatus,
  type ProgramsReplica,
} from "@otk/client";
import { containerPathFields, type ExecutionSetting } from "@otk/protocol";
import type {
  ExecutionProfile,
  ExecutionScope,
  ExecutionSet,
  ExecutionState,
  ProgramContainerAction,
  PublicFailure,
} from "@otk/protocol";
import ExecutionList, { ExecutionRow } from "../components/ExecutionList.tsx";
import ExecutionStatus from "../components/ExecutionStatus.tsx";
import {
  ExecutionButton,
  executionLabel,
  ExecutionPicker,
  ProfileActions,
  ProfileDrainStatus,
  ProfileStatus,
  ProfileTemplateChanges,
} from "./execution-cells.tsx";
import {
  ContainerPathLists,
  ProfilePaths,
  profilePathsEditor,
} from "./container-paths.tsx";

export function ContainerTemplates(
  props: {
    templates: readonly ProgramTemplate[];
    programs: Pick<ProgramsReplica, "pathsEditor">;
    connected: boolean;
  },
) {
  return (
    <section class="otk-project-settings" aria-label="Templates">
      <h2>Templates</h2>
      <For each={props.templates} keyed={(template) => template.name}>
        {(template) => {
          const label = () => {
            const value = template();
            return "error" in value ? value.name : value.label;
          };
          const details = () => {
            const value = template();
            return "error" in value ? <p>{value.error}</p> : (
              <>
                <p>
                  <code>{value.name}</code>
                </p>
                <p>
                  {value.kind === "bundled" ? "Bundled in image" : (
                    <>
                      OpenCode {value.opencode}
                      {value.claude ? `, Claude Code ${value.claude}` : ""}
                    </>
                  )}
                </p>
                <p>Network: {value.network}</p>
                <Show when={!value.paths}>
                  <p>Mounts: {value.mounts.join(", ")}</p>
                </Show>
              </>
            );
          };
          return (
            <article class="otk-sidecar-card">
              <header>
                <h3 class="otk-control-label" title={label()}>{label()}</h3>
              </header>
              {details()}
              <Show when={template().paths}>
                {(paths) => (
                  <>
                    <p>Mounts:</p>
                    <ContainerPathLists
                      paths={containerPathFields.flatMap((field) => {
                        const lists = paths();
                        return lists[field].map((path) => ({
                          field,
                          path,
                          source: "template" as const,
                        }));
                      })}
                      editor={template().editable
                        ? props.programs.pathsEditor?.({
                          template: template().name,
                        })
                        : undefined}
                      readonly={!props.connected}
                      note={template().editError ??
                        (template().editable === false
                          ? "Shipped template; add paths per container instead"
                          : undefined)}
                    />
                  </>
                )}
              </Show>
            </article>
          );
        }}
      </For>
    </section>
  );
}

export function ProgramExecutionSettings(props: {
  programs: Pick<
    ProgramsReplica,
    | "programs"
    | "execution"
    | "effective"
    | "profiles"
    | "pathsEditor"
    | "profile"
    | "overrides"
  >;
  templates: readonly ProgramTemplate[];
  connected: boolean;
  showStatus: boolean;
  instances(place: string): readonly PlaceInstanceStatus[];
  requested?(scope: ExecutionScope): ExecutionSetting | undefined;
  signing?(programID: string): Element;
  accounts?(place: string): Element;
  onChange(setting: ExecutionSet): void;
  onAction(
    action: "start" | "stop",
    target: ProgramContainerAction,
  ): Promise<void>;
  onApplyTemplate(instance: string): Promise<void>;
  onUpgrade?(instance: string): Promise<void>;
  onDrain?(instance: string): Promise<void>;
  onCancelDrain?(instance: string): Promise<void>;
  onOpenDrain?(profile: ExecutionProfile): void;
  onProject(project: ExecutionState): void;
  onDetails?(failure: PublicFailure): void;
}) {
  const scopes = () => [
    ...props.programs.programs.map(({ id, name }) => ({
      scope: { kind: "program", id } as const,
      name,
    })),
    { scope: otherExecutionScope, name: "Other" },
  ];
  const hasCurrentContainer = (profile: ExecutionProfile) => {
    const state = profile.scope.kind === "project"
      ? props.programs.effective(profile.scope.id)
      : props.programs.execution(profile.scope);
    return state?.desired.mode === "container";
  };
  const actions = (profile?: ExecutionProfile) => (
    <Show when={profile}>
      {(row) => (
        <ProfileActions
          profile={row()}
          connected={props.connected}
          hasCurrentTarget={hasCurrentContainer(row())}
          control={props.onAction}
          drain={props.onDrain}
          cancelDrain={props.onCancelDrain}
          onOpenDrain={props.onOpenDrain}
          details={props.onDetails}
        />
      )}
    </Show>
  );
  function templateChanges(profile?: ExecutionProfile, isCurrent = false) {
    return profile && (profile.templateChanged || profile.templateError)
      ? (
        <ProfileTemplateChanges
          profile={profile}
          connected={props.connected}
          isCurrent={isCurrent}
          apply={props.onApplyTemplate}
          upgrade={props.onUpgrade}
        />
      )
      : undefined;
  }
  const status = (profile?: ExecutionProfile, name = true) => (
    <Show when={props.showStatus}>
      <ProfileStatus
        profile={profile}
        name={name}
        onOpenDrain={props.onOpenDrain}
      />
      <For
        each={profile?.instance ? props.instances(profile.instance) : []}
        keyed={(row) =>
          row.id}
      >
        {(row) => <ExecutionStatus status={row().status} word={row().text} />}
      </For>
    </Show>
  );
  function followup(
    profile: ExecutionProfile | undefined,
    place: string | undefined,
    isCurrent = false,
  ) {
    const accounts = place ? props.accounts?.(place) : undefined;
    const drain = profile?.drain &&
      (profile.drain.state === "starting" || profile.drain.state === "active" ||
        profile.drain.state === "failed");
    const changes = templateChanges(profile, isCurrent);
    const hasPaths = profile?.effectivePaths !== undefined;
    if (!drain && !changes && !hasPaths) return accounts;
    return (
      <>
        {accounts}
        {profile && drain
          ? <ProfileDrainStatus profile={profile} />
          : undefined}
        {changes}
        {profile && hasPaths
          ? (
            <ProfilePaths
              profile={profile}
              connected={props.connected}
              editor={profilePathsEditor(props.programs, profile)}
              placement="programs"
            />
          )
          : undefined}
      </>
    );
  }
  const retained = (
    scope: ExecutionScope,
    projects: readonly ExecutionState[],
  ) =>
    props.programs.profiles().filter((profile) => {
      const keepDrain = profile.drain?.state === "starting" ||
        profile.drain?.state === "active" ||
        profile.drain?.state === "failed";
      if (
        profile.scopes.length ||
        profile.status === "stopped" && !profile.sessions && !profile.staged &&
          !keepDrain
      ) return false;
      if (
        profile.scope.kind === scope.kind && profile.scope.id === scope.id
      ) return true;
      if (profile.scope.kind === "project") {
        const parent = props.programs.effective(profile.scope.id)?.parentScope;
        return parent
          ? parent.kind === scope.kind && parent.id === scope.id
          : scope.kind === "other";
      }
      return scope.kind === "other" &&
        !props.programs.programs.some((program) =>
          program.id === profile.scope.id
        ) &&
        !projects.some((project) => project.scope.id === profile.scope.id);
    });
  return (
    <section class="otk-project-settings" aria-label="Programs">
      <header>
        <h2>Programs</h2>
        <p>Where each program's new sessions run.</p>
      </header>
      <ExecutionList
        label="Programs"
        scopeLabel="Program"
        showStatus={props.showStatus}
      >
        <For each={scopes()} keyed={(item) => item.scope.id}>
          {(item) => {
            const scope = () => item().scope;
            const entry = () => props.programs.execution(scope());
            const requested = () => props.requested?.(scope());
            const profile = () =>
              props.programs.profile(entry()?.targetProfile);
            const projects = () => props.programs.overrides(scope());
            return (
              <>
                <ExecutionRow
                  name={item().name}
                  target={
                    <div class="otk-control-row">
                      <div class="otk-control-grow">
                        <ExecutionPicker
                          setting={requested() ?? entry()?.desired ??
                            { mode: "host" }}
                          unsettled={requested() !== undefined}
                          templates={props.templates}
                          readonly={!props.connected || !entry()}
                          onChange={(setting) =>
                            props.onChange({ ...setting, scope: scope() })}
                        />
                      </div>
                      {props.signing?.(scope().id)}
                    </div>
                  }
                  status={status(profile())}
                  actions={actions(profile())}
                  followup={followup(
                    profile(),
                    executionAccountPlace(entry()?.desired, profile()),
                    true,
                  )}
                />
                <For
                  each={retained(scope(), projects())}
                  keyed={(profile) => profile.key}
                >
                  {(profile) => (
                    <ExecutionRow
                      name={instanceLabel(undefined, profile())}
                      subordinate
                      target={
                        <span class="otk-control-label">
                          {profile().staged
                            ? (profile().drain?.state === "failed"
                              ? "Upgrade failed"
                              : "Starting upgrade...")
                            : "Existing sessions only"}
                        </span>
                      }
                      status={status(profile(), false)}
                      actions={actions(profile())}
                      followup={followup(
                        profile(),
                        executionAccountPlace(undefined, profile()),
                        false,
                      )}
                    />
                  )}
                </For>
                <For each={projects()} keyed={(entry) => entry.scope.id}>
                  {(project) => {
                    const profile = () =>
                      props.programs.profile(project().targetProfile);
                    return (
                      <ExecutionRow
                        name={project().label ?? project().directory ??
                          "Project"}
                        subordinate
                        target={
                          <>
                            <div class="otk-control-label">
                              {executionLabel(
                                project().desired,
                                props.templates,
                              )}
                            </div>
                            <div class="otk-execution-meta">
                              Set in the project
                            </div>
                          </>
                        }
                        status={status(profile())}
                        followup={followup(
                          profile(),
                          executionAccountPlace(project().desired, profile()),
                          true,
                        )}
                        actions={
                          <>
                            {actions(profile())}
                            <ExecutionButton
                              label="Project settings"
                              help="Open this project's settings"
                              run={() => props.onProject(project())}
                            />
                          </>
                        }
                      />
                    );
                  }}
                </For>
              </>
            );
          }}
        </For>
      </ExecutionList>
      <p class="otk-execution-meta">
        Changes apply to new sessions. Existing sessions stay until Upgrade
        &amp; drain moves them as they idle.
      </p>
    </section>
  );
}
