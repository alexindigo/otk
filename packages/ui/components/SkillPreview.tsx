// SPDX-License-Identifier: LGPL-3.0-only
import "./SkillPreview.css" with { type: "text" };
import { type Element, For, Show } from "solid-js";
import type { ToolDetailOwner } from "@otk/client";
import type { PathSemantics } from "@otk/protocol";
import type { DialogRegistry } from "../registries/shell.ts";
import {
  type ContentIdentity,
  ContentIdentityProvider,
  useToolDetailOwner,
} from "../features/transcript-context.tsx";
import ActionButton from "./ActionButton.tsx";
import { PathProvider } from "./PathProvider.tsx";
import CodeBlock from "./CodeBlock.tsx";
import ToolPath from "./tools/ToolPath.tsx";
import {
  skillCallFields,
  skillEmptyMessage,
  type TurnPathSkill,
} from "./turn-path.ts";

export interface SkillPreviewInput extends TurnPathSkill {
  detail?: ToolDetailOwner;
  sessionDirectory?: string;
  pathSemantics?: PathSemantics;
  identity?: ContentIdentity;
}

export function SkillPreviewView(props: { input: SkillPreviewInput }): Element {
  const lazy = () => !!props.input.collapsed && !!props.input.detail;
  const detailState = useToolDetailOwner(() => props.input.detail, lazy);
  const resolved = () => {
    if (!lazy()) return props.input;
    const state = detailState();
    if (state?.state !== "ready") return props.input;
    const fields = skillCallFields(state.call);
    return fields ? { ...props.input, ...fields } : props.input;
  };
  const waiting = () => {
    if (!lazy()) return false;
    const state = detailState();
    return !state || state.state === "idle" || state.state === "loading";
  };
  const failed = () => lazy() && detailState()?.state === "failed";
  const hasFacts = () => !!resolved().directory || !!resolved().paths?.length;
  return (
    <ContentIdentityProvider value={props.input.identity ?? {}}>
      <PathProvider paths={props.input.pathSemantics}>
        <Show when={waiting()}>
          <p class="otk-muted" aria-busy="true">Loading skill...</p>
        </Show>
        <Show when={failed()}>
          <p class="otk-muted">Skill content unavailable.</p>
          <Show when={props.input.detail}>
            {(owner) => (
              <ActionButton
                action={{
                  availability: () => ({ available: true }),
                  subscribe: (listener) => owner().subscribe(listener),
                  run: () => {
                    owner().retry();
                    return Promise.resolve({ kind: "shown" });
                  },
                }}
              >
                Retry
              </ActionButton>
            )}
          </Show>
        </Show>
        <Show when={!waiting() && !failed()}>
          <Show when={hasFacts()}>
            <div class="otk-skill-preview-facts">
              <Show when={resolved().directory}>
                {(directory) => (
                  <p class="otk-skill-preview-directory otk-muted">
                    Base directory:{" "}
                    <ToolPath
                      path={directory()}
                      directory={props.input.sessionDirectory}
                    />
                  </p>
                )}
              </Show>
              <Show
                when={resolved().paths?.length ? resolved().paths : undefined}
              >
                {(paths) => (
                  <div class="otk-skill-preview-paths">
                    <For each={paths()} keyed={false}>
                      {(path) => (
                        <div class="otk-skill-preview-path">
                          <ToolPath
                            path={path()}
                            directory={props.input.sessionDirectory}
                          />
                        </div>
                      )}
                    </For>
                  </div>
                )}
              </Show>
            </div>
          </Show>
          <Show
            when={resolved().text}
            fallback={
              <p class="otk-muted">
                {skillEmptyMessage(props.input.status)}
              </p>
            }
          >
            {(text) => (
              <CodeBlock
                source={{
                  kind: "file",
                  text: text(),
                  lang: "markdown",
                  startLine: 1,
                }}
              />
            )}
          </Show>
        </Show>
      </PathProvider>
    </ContentIdentityProvider>
  );
}

export function registerSkillPreviewDialog(dialogs: DialogRegistry): void {
  dialogs.register<SkillPreviewInput>({
    id: "skill-preview",
    size: "standard",
    focusReturn: "origin",
    title: (input) => `Skill: ${input.name}`,
    component: (props) => <SkillPreviewView input={props.input} />,
  });
}
