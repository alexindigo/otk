// SPDX-License-Identifier: LGPL-3.0-only
import { writeClipboardData } from "../../clipboard.ts";
import "./PromptText.css" with { type: "text" };
import {
  type Chip,
  type Draft,
  draftCaret,
  type DraftEdit,
  draftSegments,
  type DraftSelection,
  inlineChip,
} from "@otk/client";
import {
  createEffect,
  createSignal,
  type Element as View,
  For,
  Show,
  untrack,
} from "solid-js";
import EditorPlaceholder from "../EditorPlaceholder.tsx";
import ScrollRegion from "../ScrollRegion.tsx";
import { acquireViewport } from "../viewport.ts";

export type PromptTextControl = {
  root(): HTMLElement | undefined;
  selection(): DraftSelection;
  select(range: DraftSelection): void;
  hasPendingPlacement(): boolean;
  composing(): boolean;
};

type Props = {
  id?: string;
  autofocus?: boolean;
  layout?: "fill";
  value: Draft;
  editable: boolean;
  labelID: string;
  placeholder: string;
  control(value: PromptTextControl): void;
  edit(edit: DraftEdit, before: DraftSelection): DraftSelection;
  caret(offset: number): void;
  pill(chip: () => Chip): View;
  onPaste(event: ClipboardEvent): void;
  onKeyDown(event: KeyboardEvent): void;
  onBlur(): void;
  onRepaint(previous: HTMLElement, apply: () => void): void;
};

const run = "[data-prompt-run]";
const atom = "[data-chip-id]";
const deleteTypes = new Set([
  "deleteContent",
  "deleteContentBackward",
  "deleteContentForward",
  "deleteWordBackward",
  "deleteWordForward",
  "deleteSoftLineBackward",
  "deleteSoftLineForward",
  "deleteEntireSoftLine",
  "deleteHardLineBackward",
  "deleteHardLineForward",
  "deleteByCut",
  "deleteByDrag",
]);
const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const words = new Intl.Segmenter(undefined, { granularity: "word" });
const ordered = (start: number, end: number): DraftSelection => ({
  start: Math.min(start, end),
  end: Math.max(start, end),
});

/** Only selection geometry comes from the DOM. The browser never supplies draft text. */
export default function PromptText(props: Props): View {
  const [surface, replaceSurface] = createSignal(1);
  const [view, setView] = createSignal<HTMLDivElement>();
  const [placement, place] = createSignal<DraftSelection>();
  const [preedit, setPreedit] = createSignal<{
    draft: Draft;
    range: DraftSelection;
  }>();
  let remembered: DraftSelection | undefined;
  const rangeOf = (el: Element): DraftSelection | undefined => {
    if (!(el instanceof HTMLElement)) return;
    const start = el.dataset.promptRun;
    if (start !== undefined) {
      return { start: Number(start), end: Number(el.dataset.promptEnd) };
    }
    const chip = props.value.chips.find((chip) =>
      chip.id === el.dataset.chipId
    );
    if (chip && inlineChip(chip)) return chip;
  };
  const offset = (el: HTMLElement, node: Node, value: number): number => {
    if (el === node) {
      for (let i = value; i < el.childNodes.length; i++) {
        const next = el.childNodes[i];
        const range = next instanceof Element && rangeOf(next);
        if (range) return range.start;
      }
      return props.value.input.length;
    }
    const host = (node instanceof Element ? node : node.parentElement)?.closest(
      `${run},${atom}`,
    );
    const range = host && rangeOf(host);
    if (!range) return props.value.input.length;
    if (host.matches(atom)) return range.end;
    const local = node instanceof Text
      ? value
      : value === 0
      ? 0
      : range.end - range.start;
    return Math.min(range.start + local, range.end);
  };
  const nativeRange = (): DraftSelection | undefined => {
    const el = view(), cursor = el?.ownerDocument.getSelection();
    if (
      !el || !cursor?.anchorNode || !cursor.focusNode ||
      !el.contains(cursor.anchorNode) || !el.contains(cursor.focusNode)
    ) return;
    return ordered(
      offset(el, cursor.anchorNode, cursor.anchorOffset),
      offset(el, cursor.focusNode, cursor.focusOffset),
    );
  };
  const selection = () =>
    preedit()?.range ?? nativeRange() ?? remembered ??
      draftCaret(props.value.input.length);
  const locate = (el: HTMLElement, at: number): [Node, number] => {
    for (const child of el.children) {
      if (!child.matches(run)) continue;
      const range = rangeOf(child)!;
      if (at > range.end) continue;
      return child.firstChild
        ? [child.firstChild, Math.max(0, at - range.start)]
        : [child, 0];
    }
    return [el, el.childNodes.length];
  };
  const select = (range: DraftSelection) => {
    remembered = range;
    props.caret(range.end);
    place(range);
  };
  createEffect(
    () => ({ el: view(), target: placement(), model: props.value }),
    ({ el, target }) => {
      if (!el?.isConnected || !target || preedit()) return;
      if (el.ownerDocument.activeElement !== el) return;
      const start = locate(el, target.start),
        end = locate(el, target.end);
      el.ownerDocument.getSelection()?.setBaseAndExtent(...start, ...end);
      const caret = el.ownerDocument.createRange();
      caret.setStart(...end);
      caret.collapse(true);
      const viewport = acquireViewport(el);
      try {
        viewport.owner.revealCaret(caret);
      } finally {
        viewport.release();
      }
      place(undefined);
    },
  );
  props.control({
    root: view,
    selection,
    select,
    hasPendingPlacement: () => !!placement(),
    composing: () => !!preedit(),
  });

  const refresh = () => {
    if (preedit()) return;
    const range = nativeRange();
    if (!range) return;
    remembered = range;
    props.caret(range.end);
  };
  const apply = (edit: DraftEdit, before = selection()) =>
    select(props.edit(edit, before));
  const repaint = (range: DraftSelection) => {
    const el = view();
    if (el) props.onRepaint(el, () => select({ ...range }));
    remembered = range;
    props.caret(range.end);
    replaceSurface((key) => key + 1);
  };
  const replace = (range: DraftSelection, text: string) =>
    apply({ kind: "replace", range, text });

  const beforeInput = (event: InputEvent) => {
    if (preedit() || event.isComposing || !event.cancelable) return;
    event.preventDefault();
    const el = view();
    const current = selection();
    const target = event.getTargetRanges?.()[0];
    const range = target && el && el.contains(target.startContainer) &&
        el.contains(target.endContainer)
      ? ordered(
        offset(el, target.startContainer, target.startOffset),
        offset(el, target.endContainer, target.endOffset),
      )
      : current;
    const type = event.inputType;
    if (type === "historyUndo" || type === "historyRedo") {
      apply({ kind: type === "historyUndo" ? "undo" : "redo" });
    } else if (
      type === "insertText" || type === "insertReplacementText" ||
      type === "insertFromPaste" || type === "insertFromDrop" ||
      type === "insertFromYank"
    ) {
      const transfer = event.dataTransfer;
      const text = event.data ??
        (transfer?.types.includes("text/plain")
          ? transfer.getData("text/plain")
          : undefined);
      // Empty text replaces a selection; a missing payload does not.
      if (
        text !== undefined && (text.length > 0 || range.start !== range.end)
      ) {
        replace(range, text.replace(/\r\n?/g, "\n"));
      }
    } else if (type === "insertLineBreak" || type === "insertParagraph") {
      replace(range, "\n");
    } else if (deleteTypes.has(type)) {
      const backward = type.endsWith("Backward"),
        forward = type.endsWith("Forward");
      const chip = current.start === current.end && (backward || forward)
        ? props.value.chips.find((chip) =>
          inlineChip(chip) &&
          (backward ? chip.end === current.start : chip.start === current.end)
        )
        : undefined;
      if (chip) apply({ kind: "remove", id: chip.id });
      else if (range.start !== range.end) replace(range, "");
      else if (backward || forward) {
        const input = props.value.input;
        const at = current.start;
        const segmented = (type.startsWith("deleteWord") ? words : graphemes)
          .segment(input);
        const nearby = segmented.containing(backward ? at - 1 : at);
        if (nearby) {
          replace(
            ordered(
              at,
              backward ? nearby.index : nearby.index + nearby.segment.length,
            ),
            "",
          );
        }
      }
    }
  };
  const clipboard = (event: ClipboardEvent, cut: boolean) => {
    if (!event.clipboardData || preedit()) return;
    event.preventDefault();
    const range = selection();
    // Select-all can select a caret run without selecting any draft content.
    if (range.start === range.end) return;
    writeClipboardData(
      event.clipboardData,
      props.value.input.slice(range.start, range.end),
    );
    if (cut) replace(range, "");
  };
  const keyDown = (event: KeyboardEvent) => {
    if (preedit() || event.isComposing) return;
    const key = event.key.toLowerCase();
    if (
      (event.ctrlKey || event.metaKey) && !event.altKey &&
      (key === "z" || key === "y")
    ) {
      event.preventDefault();
      apply({ kind: key === "y" || event.shiftKey ? "redo" : "undo" });
      return;
    }
    props.onKeyDown(event);
  };
  const compositionStart = () => {
    setPreedit({ draft: props.value, range: selection() });
  };
  const compositionEnd = (event: CompositionEvent) => {
    const started = preedit();
    setPreedit(undefined);
    if (!started) return;
    const range = event.data
      ? props.edit({
        kind: "replace",
        range: started.range,
        text: event.data,
        expected: started.draft,
      }, started.range)
      : started.range;
    repaint(range);
  };
  const runs = () => {
    let left = "", start = 0;
    return draftSegments(props.value).map((segment) => {
      if (segment.kind === "chip") {
        left = segment.chip.id;
        start = segment.chip.end;
        return { ...segment, key: `chip-${left}` };
      }
      return { ...segment, key: `text-${left}`, start };
    });
  };
  const editor = (descriptionID: string) => (
    <Show when={surface()} keyed>
      {(_key) => (
        <ScrollRegion
          as="div"
          id={props.id ?? "otk-prompt-input"}
          autofocus={props.autofocus}
          axis="y"
          class="otk-prompt-input"
          role="textbox"
          data-otk-focus="content"
          aria-multiline="true"
          aria-labelledby={props.labelID}
          aria-describedby={descriptionID}
          contenteditable={props.editable ? "plaintext-only" : "false"}
          aria-readonly={props.editable ? undefined : "true"}
          spellcheck
          ref={setView}
          onBeforeInput={(event) => beforeInput(event as InputEvent)}
          onInput={(event) => {
            if (!preedit() && !(event as InputEvent).isComposing) {
              repaint(
                remembered ?? selection(),
              );
            }
          }}
          onCompositionStart={compositionStart}
          onCompositionEnd={compositionEnd}
          onKeyDown={keyDown}
          onKeyUp={refresh}
          onPointerDown={() => place(undefined)}
          onPointerUp={refresh}
          onSelect={refresh}
          onFocus={() => {
            const target = placement();
            if (target) place({ ...target });
          }}
          onBlur={props.onBlur}
          onPaste={props.onPaste}
          onCopy={(event) => clipboard(event, false)}
          onCut={(event) => clipboard(event, true)}
        >
          <For each={runs()} keyed={(segment) => segment.key}>
            {(segment) => {
              if (untrack(segment).kind === "chip") {
                const chip = () => (segment() as { chip: Chip }).chip;
                return props.pill(chip);
              }
              const item = () => segment() as { start: number; text: string };
              const display = () =>
                item().text +
                (!item().text || item().text.endsWith("\n") ? "\u200b" : "");
              return (
                <span
                  data-prompt-run={item().start}
                  data-prompt-end={item().start + item().text.length}
                >
                  {display()}
                </span>
              );
            }}
          </For>
        </ScrollRegion>
      )}
    </Show>
  );
  return (
    <EditorPlaceholder
      class={props.layout === "fill"
        ? "otk-prompt-text is-expanded"
        : "otk-prompt-text"}
      text={props.placeholder}
      empty={props.value.input === "" && !preedit()}
    >
      {editor}
    </EditorPlaceholder>
  );
}
