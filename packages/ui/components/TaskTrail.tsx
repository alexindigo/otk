// SPDX-License-Identifier: LGPL-3.0-only
import {
  createMemo,
  createSignal,
  type Element,
  onSettled,
  Show,
} from "solid-js";
import {
  type ActionControl,
  type ContextTarget,
  hashFor,
  lamp,
  observeTime,
  remaining,
  type SessionRename,
  type TaskCrumb,
  type TrailCrumb,
  type TrailModel,
} from "@otk/client";
import type { SessionContextTarget } from "../features/session-context.ts";
import OverflowRow from "./OverflowRow.tsx";
import StatusLight from "./StatusLight.tsx";
import TitleEditor, { TitleLabel } from "./TitleEditor.tsx";
import { MAX_SESSION_TITLE } from "@otk/protocol";
import { ChevronIcon } from "./ChromeIcons.tsx";
import { location } from "./selection.ts";
import { contextTarget } from "./context-target.ts";
import ActionButton from "./ActionButton.tsx";
import { nativeAttributes } from "./native-attributes.ts";
import { breadcrumbRows } from "./list-presentation.ts";
import { selectionFocus } from "../keyboard/context.tsx";
import "./TaskTrail.css" with { type: "text" };

/** D67: data-only ancestry navigation. No sub-session inventory lives here. */
export default function TaskTrail(props: {
  model: TrailModel;
  selected?: string;
  sidecarId: string;
  title(id: string): string;
  tooltip(id: string): string;
  retry?(
    id: string,
  ): { attempt: number; message?: string; next?: number } | undefined;
  target(id: string): ContextTarget<SessionContextTarget>;
  openAction(id: string): ActionControl;
  rename?: SessionRename;
  feedbackID: string;
}) {
  const [now, setNow] = createSignal(Date.now());
  onSettled(() =>
    observeTime(1000, (at) => {
      if (
        props.selected && props.retry?.(props.selected)?.next !== undefined
      ) setNow(at);
    })
  );
  const retryLabel = (id: string) => {
    if (id !== props.selected) return;
    const retry = props.retry?.(id);
    if (!retry) return;
    const next = retry.next === undefined
      ? undefined
      : remaining(retry.next - now(), "second").spoken;
    return [
      `Retrying: attempt ${retry.attempt}`,
      retry.message,
      next && `Next attempt in ${next}`,
    ].filter(Boolean).join(". ");
  };
  const editing = (id: string) =>
    props.rename?.matches(
      { sidecarId: props.sidecarId, sessionID: id },
      "chip",
    );
  const compactTitle = (title: string, measure = false) => {
    const at = title.search(/\s/),
      first = at < 0 ? title : title.slice(0, at),
      tail = at < 0 ? "" : title.slice(at).trim();
    const omission = " ... ";
    return (
      <span class="otk-trail-compact-title">
        <span class="otk-trail-first">{first}</span>
        <Show when={tail}>
          <span class="otk-trail-ellipsis">{omission}</span>
          <span class="otk-trail-tail">
            <span>{measure ? tail.slice(-1) : tail}</span>
          </span>
        </Show>
      </span>
    );
  };
  // StatusLight reserves its full box for every state. Only the live control
  // reads paint; the measure frames and fit/reveal inputs borrow stable rows.
  const rows = createMemo(
    () =>
      breadcrumbRows(
        props.model.crumbs.map(({ status: _, ...crumb }) => crumb),
      ),
    {
      equals: (a, b) =>
        a.length === b.length && a.every((row, at) => {
          const next = b[at];
          return row.id === next.id && row.kind === next.kind &&
            row.helper === next.helper && row.external === next.external &&
            row.depth === next.depth;
        }),
    },
  );
  const separator = (first: boolean) => (
    <Show when={!first}>
      <span class="otk-trail-separator" aria-hidden="true">
        <ChevronIcon />
      </span>
    </Show>
  );
  const place = (row: TaskCrumb) =>
    location({
      class: "otk-trail-session otk-session-crumb",
      current: row.id === props.selected,
    });
  const liveCrumb = (row: TaskCrumb) => {
    const crumb = props.model.crumbs[row.depth];
    return crumb?.id === row.id ? crumb : undefined;
  };
  const crumbContent = (
    row: () => TaskCrumb,
    title: Element,
    measure = false,
  ) => (
    <>
      {measure
        ? <StatusLight small state={lamp(undefined)} />
        : (
          <Show when={liveCrumb(row())}>
            {(crumb: () => TrailCrumb) => (
              <StatusLight
                small
                state={crumb().status}
                label={retryLabel(row().id)}
              />
            )}
          </Show>
        )}
      {title}
    </>
  );
  // Keep reads inside the mounted label: the fit snapshot can refresh during
  // a pointer gesture without replacing the browser's pressed text node.
  const label = (
    row: () => TaskCrumb,
    compact: () => boolean,
    measure = false,
  ) =>
    crumbContent(
      row,
      <span class="otk-trail-title otk-crumb-title otk-control-label">
        <TitleLabel
          pending={editing(row().id)
            ? props.rename!.state.pendingTitle
            : undefined}
        >
          <Show when={compact()} fallback={props.title(row().id)}>
            <Show
              when={row().id === props.selected}
              fallback={compactTitle(props.title(row().id), measure)}
            >
              <Show when={measure} fallback={props.title(row().id)}>
                <span class="otk-trail-title-floor">
                  {props.title(row().id)}
                </span>
              </Show>
            </Show>
          </Show>
        </TitleLabel>
      </span>,
      measure,
    );
  const measure = (row: TaskCrumb & { first: boolean }, compact: boolean) => {
    const readRow = () => row;
    const readCompact = () => compact;
    return (
      <span class="otk-trail-measure">
        {separator(row.first)}
        <span class={place(row).class}>
          {label(readRow, readCompact, true)}
        </span>
      </span>
    );
  };
  return (
    <div class="otk-trail">
      <Show when={rows().find((row) => row.id === props.selected)}>
        {(row) => (
          <div class="otk-trail-floor" aria-hidden="true" inert>
            {measure(row(), true)}
          </div>
        )}
      </Show>
      <OverflowRow<TaskCrumb & { key: string; first: boolean }>
        singleLine
        items={rows()}
        required={rows().map((row) => row.id)}
        reveal={rows().find((row) => editing(row.id))?.id ?? props.selected}
        uncompacted={rows().filter((row) => editing(row.id)).map((row) =>
          row.id
        )}
        measure={(row) => measure(row, false)}
        compactMeasure={(row) => measure(row, true)}
        more={() => null}
      >
        {(row, compact, scrolling) => {
          const target = contextTarget(() => props.target(row().id));
          let control: HTMLElement | undefined;
          const bindFocus = selectionFocus(
            "crumb",
            () => row().id === props.selected,
            () => control,
          );
          const attributes = () => ({
            "data-crumb": row().id,
            "data-depth": row().depth,
            "data-helper": String(row().helper),
            "data-crumb-kind": row().kind,
          });
          const native = nativeAttributes(() => ({
            ...attributes(),
            ...place(row()),
          }));
          return (
            <span
              ref={bindFocus}
              class={["otk-trail-link", { "is-paged": scrolling() }]}
            >
              {separator(row().first)}
              <Show
                when={editing(row().id) && props.rename!.editing}
                fallback={
                  <ActionButton
                    action={props.openAction(row().id)}
                    href={hashFor({
                      sidecarId: props.sidecarId,
                      sessionID: row().id,
                    })}
                    ref={(element) => {
                      target(element);
                      control = element;
                    }}
                    location={place(row())}
                    attributes={attributes()}
                    title={props.tooltip(row().id)}
                    statusDescription={retryLabel(row().id)}
                    label={props.title(row().id)}
                  >
                    {label(row, compact)}
                  </ActionButton>
                }
              >
                <div
                  {...native.attributes}
                  ref={[target, native.ref]}
                  title={props.tooltip(row().id)}
                  aria-label={props.title(row().id)}
                >
                  {crumbContent(
                    row,
                    <TitleEditor
                      label="Rename session"
                      maxLength={MAX_SESSION_TITLE}
                      owner={props.rename!}
                      feedbackID={props.feedbackID}
                    />,
                  )}
                </div>
              </Show>
            </span>
          );
        }}
      </OverflowRow>
    </div>
  );
}
