// SPDX-License-Identifier: LGPL-3.0-only
import "./SkillPreview.css" with { type: "text" };
import { type Element, For, Show } from "solid-js";
import type { PathSemantics } from "@otk/protocol";
import type { DialogRegistry } from "../registries/shell.ts";
import {
  type ContentIdentity,
  ContentIdentityProvider,
} from "../features/transcript-context.tsx";
import { PathProvider } from "./PathProvider.tsx";
import CodeBlock from "./CodeBlock.tsx";
import ToolPath from "./tools/ToolPath.tsx";
import { skillEmptyMessage, type TurnPathSkill } from "./turn-path.ts";

export interface SkillPreviewInput extends TurnPathSkill {
  sessionDirectory?: string;
  pathSemantics?: PathSemantics;
  identity?: ContentIdentity;
}

export function SkillPreviewView(props: { input: SkillPreviewInput }): Element {
  const hasFacts = () => !!props.input.directory || !!props.input.paths?.length;
  return (
    <ContentIdentityProvider value={props.input.identity ?? {}}>
      <PathProvider paths={props.input.pathSemantics}>
        <Show when={hasFacts()}>
          <div class="otk-skill-preview-facts">
            <Show when={props.input.directory}>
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
              when={props.input.paths?.length ? props.input.paths : undefined}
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
          when={props.input.text}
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
