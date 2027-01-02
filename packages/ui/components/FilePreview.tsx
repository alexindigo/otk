// SPDX-License-Identifier: LGPL-3.0-only
import {
  createEffect,
  createSignal,
  type Element,
  onCleanup,
  Show,
} from "solid-js";
import { formatBytes, metaList, type PathMention } from "@otk/client";
import {
  type EffectiveFileRenderer,
  type FilePreview,
  MAX_PREVIEW_TEXT_BYTES,
} from "@otk/protocol";
import type { ThemeEngine } from "../theme/engine.ts";
import { useOperationReporter } from "../keyboard/context.tsx";
import type { FileTarget } from "../features/file-paths.tsx";
import type { DialogRegistry } from "../registries/shell.ts";
import { ContentIdentityProvider } from "../features/transcript-context.tsx";
import CodeBlock from "./CodeBlock.tsx";
import ScrollRegion from "./ScrollRegion.tsx";
import "./FilePreview.css" with { type: "text" };
import { FileDialogActions, FileDialogFacts } from "./FileDialogParts.tsx";
import { PreferenceSegments } from "./PreferenceControls.tsx";
import {
  canPreviewFile,
  filePreviewOrigin,
  initialFilePreviewMode,
  isHtmlPreviewFile,
} from "./file-preview-mode.ts";
export { isHtmlPreviewFile } from "./file-preview-mode.ts";

type Input = {
  preview: Extract<FilePreview, { kind: "text" }>;
  line?: PathMention["line"];
  target: FileTarget;
  url: string;
  renderer?: () => EffectiveFileRenderer | undefined;
  theme?: Pick<ThemeEngine, "snapshot" | "subscribe">;
  onOpenFile?(path: string, line?: PathMention["line"]): void | Promise<void>;
};

function FilePreviewView(props: { input: Input; close(): void }): Element {
  const report = useOperationReporter();
  const frameOrigin = () => filePreviewOrigin(props.input.url, location.href);
  const preview = () => props.input.preview;
  const [mode, setMode] = createSignal(
    initialFilePreviewMode(
      preview().name,
      props.input.line,
      preview().size,
      props.input.renderer?.(),
    ),
  );
  const [explicitSource, setExplicitSource] = createSignal(false);
  const renderer = () => props.input.renderer?.();
  const canPreview = () =>
    canPreviewFile(
      preview().name,
      preview().size,
      props.input.line,
      renderer(),
    );
  let frame: HTMLIFrameElement | undefined;
  const syncTheme = () => {
    const theme = props.input.theme?.snapshot();
    if (theme) {
      frame?.contentWindow?.postMessage({
        type: "otk-preview-theme",
        theme: theme.selected,
      }, frameOrigin());
    }
  };
  createEffect(canPreview, (available) => {
    setMode(available && !explicitSource() ? "preview" : "source");
  });
  async function openFile(
    path: string,
    line?: PathMention["line"],
  ): Promise<void> {
    try {
      await props.input.onOpenFile?.(path, line);
    } catch (cause) {
      report(cause, { actionLabel: "Open preview" });
    }
  }
  const message = (event: MessageEvent) => {
    if (
      event.source !== frame?.contentWindow || event.origin !== frameOrigin()
    ) return;
    if (event.data?.type === "otk-preview-escape") props.close();
    if (
      event.data?.type === "otk-preview-open-file" &&
      typeof event.data.path === "string"
    ) {
      void openFile(event.data.path, event.data.line);
    }
  };
  globalThis.addEventListener("message", message);
  onCleanup(() => globalThis.removeEventListener("message", message));
  onCleanup(props.input.theme?.subscribe(syncTheme) ?? (() => {}));
  const marked = () => {
    const line = props.input.line;
    return line &&
      (line.start === line.end
        ? `line ${line.start} marked`
        : `lines ${line.start}-${line.end} marked`);
  };
  return (
    <ContentIdentityProvider value={props.input.target}>
      <div class="otk-file-preview">
        <div class="otk-file-preview-header">
          <div class="otk-file-preview-details">
            <FileDialogFacts
              path={preview().resolved}
              facts={metaList([
                "Text",
                preview().truncated
                  ? `first ${formatBytes(MAX_PREVIEW_TEXT_BYTES)} of ${
                    formatBytes(preview().size)
                  }`
                  : formatBytes(preview().size),
                marked(),
                renderer() && preview().size > renderer()!.maxRenderBytes
                  ? `Preview limit ${formatBytes(renderer()!.maxRenderBytes)}`
                  : undefined,
              ])}
            />
          </div>
          <Show
            when={canPreview()}
          >
            <div class="otk-file-preview-modes">
              <PreferenceSegments
                label={isHtmlPreviewFile(preview().name)
                  ? "HTML view"
                  : "File view"}
                value={mode()}
                options={[
                  { value: "preview", label: "Preview" },
                  { value: "source", label: "Source" },
                ]}
                onValue={(value) => {
                  setExplicitSource(value === "source");
                  setMode(value);
                }}
              />
            </div>
          </Show>
        </div>
        <Show
          when={mode() === "preview"}
          fallback={
            <ScrollRegion class="otk-file-preview-code">
              <CodeBlock
                source={{
                  kind: "file",
                  text: preview().text,
                  lang: preview().lang,
                  startLine: 1,
                }}
                mark={props.input.line}
              />
            </ScrollRegion>
          }
        >
          <iframe
            class={`otk-file-preview-frame${
              isHtmlPreviewFile(preview().name) ? " is-html" : ""
            }`}
            ref={frame}
            onLoad={syncTheme}
            src={props.input.url}
            title={preview().name}
          />
        </Show>
      </div>
    </ContentIdentityProvider>
  );
}

export function registerFilePreviewDialog(dialogs: DialogRegistry): void {
  dialogs.register<Input>({
    id: "file-preview",
    size: "editor",
    contentScroll: true,
    focusReturn: "origin",
    title: (input) => input.preview.name,
    component: (props) => (
      <FilePreviewView input={props.input} close={props.close} />
    ),
    actions: (props) => (
      <FileDialogActions
        target={props.input.target}
        name={props.input.preview.name}
      />
    ),
  });
}
