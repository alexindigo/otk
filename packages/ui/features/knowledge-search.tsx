// SPDX-License-Identifier: LGPL-3.0-only
import {
  type FailureValue,
  knowledgeAnswerParts,
  type KnowledgeSearch,
  LOCAL_SIDECAR,
} from "@otk/client";
import type {
  RagCapabilities,
  RagDocument,
  RagHit,
  RagKind,
} from "@otk/protocol";
import {
  For,
  Match,
  onCleanup,
  onSettled,
  Show,
  Switch,
  untrack,
} from "solid-js";
import ActionButton from "../components/ActionButton.tsx";
import ChromeMeta from "../components/ChromeMeta.tsx";
import Clock from "../components/Clock.tsx";
import PaneState from "../components/PaneState.tsx";
import { ExclusiveSegment } from "../components/PreferenceControls.tsx";
import ProgressStatus from "../components/ProgressStatus.tsx";
import ScrollRegion from "../components/ScrollRegion.tsx";
import SearchField from "../components/SearchField.tsx";
import { toggle } from "../components/selection.ts";
import { sessionSelectionControl } from "../components/session-open.ts";
import { dialogAction } from "../components/surface/dialog-action.ts";
import { useCommandPorts } from "../keyboard/context.tsx";
import type { DialogProps, DialogRegistry } from "../registries/shell.ts";
import { useShellPorts } from "../shell/context.tsx";
import "./knowledge-search.css" with { type: "text" };

const filters: readonly {
  label: string;
  kind?: RagKind;
  capability?: keyof RagCapabilities;
}[] = [
  { label: "All" },
  { label: "Sessions", kind: "session", capability: "sessions" },
  { label: "Notes", kind: "note", capability: "notes" },
  { label: "Added", kind: "document", capability: "documents" },
  { label: "Logs", kind: "log", capability: "logs" },
];

const kindLabels = {
  session: "Session",
  note: "Note",
  document: "Added document",
  log: "Log",
};

export function registerKnowledgeSearchDialog(dialogs: DialogRegistry): void {
  dialogs.register({
    id: "knowledge-search",
    commandId: "search.open",
    title: "Search sessions & knowledge",
    size: "editor",
    contentScroll: true,
    component: KnowledgeSearchDialog,
  });
}

function guardedAction(run: () => void, enabled: () => boolean) {
  return {
    ...dialogAction(run),
    availability: () =>
      enabled() ? { available: true as const } : {
        available: false as const,
        reason: "This action is not available.",
      },
  };
}

function KnowledgeSearchDialog(props: DialogProps) {
  const shell = useShellPorts();
  const model = untrack(() =>
    shell.knowledgeSearch(
      shell.selection()?.sidecarId ?? shell.project()?.sidecarId ??
        LOCAL_SIDECAR,
    )
  );
  const { state } = model;
  onCleanup(model.dispose);
  onSettled(() => {
    void model.check();
  });
  const submit = guardedAction(
    () => void model.submit(),
    () => state.status === "available" && !!state.query.trim(),
  );
  return (
    <div class="otk-knowledge">
      <header class="otk-knowledge-header">
        <div
          role="group"
          aria-label="Knowledge search mode"
          class="otk-knowledge-actions"
        >
          <ExclusiveSegment
            class="otk-pill"
            selected={state.mode === "search"}
            action={dialogAction(() => model.setMode("search"))}
          >
            Search
          </ExclusiveSegment>
          <ExclusiveSegment
            class="otk-pill"
            selected={state.mode === "ask"}
            action={guardedAction(() => model.setMode("ask"), () =>
              state.capabilities.ask)}
          >
            Ask (Experimental)
          </ExclusiveSegment>
        </div>
        <div class="otk-knowledge-query">
          <SearchField
            name="knowledge-query"
            label="Search sessions and knowledge"
            placeholder={state.mode === "ask"
              ? "Ask about your index..."
              : "Search sessions and knowledge..."}
            value={state.query}
            autofocus
            inputRef={props.initialFocus}
            maxLength={state.mode === "ask" ? 4000 : 20_000}
            onQuery={model.setQuery}
            onKeyDown={(event) => {
              if (event.key !== "Enter" || event.isComposing) {
                return;
              }
              event.preventDefault();
              void model.submit();
            }}
          />
          <ActionButton class="otk-pill" appearance="primary" action={submit}>
            {state.mode === "ask" ? "Ask" : "Search"}
          </ActionButton>
        </div>
        <div role="group" aria-label="Sources" class="otk-knowledge-actions">
          <For each={filters}>
            {(filter) => (
              <ActionButton
                selection={toggle({
                  class: "otk-pill",
                  on: filter.kind
                    ? state.kinds.includes(filter.kind)
                    : !state.kinds.length,
                })}
                action={guardedAction(
                  () => model.toggleKind(filter.kind),
                  () =>
                    state.status === "available" &&
                    (!filter.capability ||
                      state.capabilities[filter.capability]),
                )}
              >
                {filter.label}
              </ActionButton>
            )}
          </For>
        </div>
      </header>
      <ScrollRegion
        axis="y"
        class="otk-knowledge-content"
        frameClass="otk-knowledge-scroll"
      >
        <Switch fallback={<SearchResults model={model} close={props.close} />}>
          <Match when={state.status === "checking"}>
            <PaneState placement="flow">
              <ProgressStatus text="Checking knowledge search..." />
            </PaneState>
          </Match>
          <Match when={state.status === "unconfigured"}>
            <PaneState placement="flow">
              <p>Knowledge search is not configured on this OTK server.</p>
              <p>
                Set <code>OTK_RAG_URL</code> or <code>[rag] url</code> in{" "}
                <code>otk.toml</code>.
              </p>
            </PaneState>
          </Match>
          <Match when={state.status === "unavailable"}>
            <Show
              when={state.statusFailure}
              fallback={
                <PaneState placement="flow">
                  <p>
                    {state.statusMessage ||
                      "The knowledge index is unavailable."}
                  </p>
                  <ActionButton
                    class="otk-pill"
                    action={dialogAction(() => void model.retry())}
                  >
                    Retry
                  </ActionButton>
                </PaneState>
              }
            >
              {(failure) => <FailurePane failure={failure()} />}
            </Show>
          </Match>
          <Match when={state.readerPhase !== "closed"}>
            <PassageReader model={model} />
          </Match>
          <Match when={state.mode === "ask"}>
            <AskResults model={model} close={props.close} />
          </Match>
        </Switch>
      </ScrollRegion>
    </div>
  );
}

function FailurePane(props: { failure: FailureValue }) {
  return <PaneState placement="flow" feedback={props.failure || undefined} />;
}

function SearchResults(props: { model: KnowledgeSearch; close(): void }) {
  const { state } = props.model;
  return (
    <>
      <div aria-live="polite" class="otk-knowledge-notice">
        <Show when={state.searchPhase === "searching"}>
          <ProgressStatus text="Searching sessions and knowledge..." />
        </Show>
        <Show when={state.issues.length > 0}>
          <p>Some sources could not be searched.</p>
          <For each={state.issues}>
            {(issue) => <p>{issue.source}: {issue.message}</p>}
          </For>
        </Show>
      </div>
      <Switch>
        <Match when={state.searchPhase === "idle"}>
          <PaneState message="Enter a query to search the index." />
        </Match>
        <Match when={state.searchPhase === "empty"}>
          <PaneState message="No matching passages." />
        </Match>
        <Match when={state.searchPhase === "failed"}>
          <FailurePane failure={state.searchFailure ?? ""} />
        </Match>
      </Switch>
      <Show when={state.hits.length > 0}>
        <ChromeMeta class="otk-knowledge-count">
          {state.total === undefined
            ? `${state.hits.length} results`
            : `${state.hits.length} of ${state.total} results`}
        </ChromeMeta>
        <HitList hits={state.hits} model={props.model} close={props.close} />
        <Show when={state.searchPhase === "results" && state.nextCursor}>
          <ActionButton
            class="otk-pill"
            action={dialogAction(() => void props.model.loadMore())}
          >
            Load more
          </ActionButton>
        </Show>
      </Show>
    </>
  );
}

function HitList(props: {
  hits: readonly RagHit[];
  model: KnowledgeSearch;
  close(): void;
}) {
  return (
    <ul class="otk-knowledge-results" aria-label="Passages">
      <For each={props.hits}>
        {(hit) => <HitCard hit={hit} model={props.model} close={props.close} />}
      </For>
    </ul>
  );
}

function hitTime(timestamp?: string): number | undefined {
  if (!timestamp || !/^\d{4}-\d{2}-\d{2}/.test(timestamp)) return;
  const value = Date.parse(timestamp);
  return Number.isFinite(value) ? value : undefined;
}

function HitCard(
  props: { hit: RagHit; model: KnowledgeSearch; close(): void },
) {
  const { commands } = useCommandPorts();
  const time = () => hitTime(props.hit.timestamp);
  return (
    <li class="otk-knowledge-hit">
      <header>
        <h3>{props.hit.title}</h3>
        <div class="otk-knowledge-meta">
          <ChromeMeta class="otk-knowledge-kind">
            {kindLabels[props.hit.kind]}
          </ChromeMeta>
          <Show when={props.hit.sourceLabel}>
            {(source) => <ChromeMeta>{source()}</ChromeMeta>}
          </Show>
          <Show when={props.hit.location}>
            {(location) => <ChromeMeta>{location()}</ChromeMeta>}
          </Show>
          <Show when={time() !== undefined}>
            <Clock at={time()!} />
          </Show>
          <Show when={(props.hit.passageCount ?? 0) > 1}>
            <ChromeMeta>{props.hit.passageCount} passages</ChromeMeta>
          </Show>
        </div>
      </header>
      <p class="otk-knowledge-text">{props.hit.snippet}</p>
      <div class="otk-knowledge-actions">
        <Show when={props.model.sessionTarget(props.hit)}>
          {(target) => (
            <ActionButton
              class="otk-pill"
              action={sessionSelectionControl(
                commands,
                target(),
                props.hit.title,
              )}
              onShown={props.close}
            >
              Open session
            </ActionButton>
          )}
        </Show>
        <ActionButton
          class="otk-pill"
          action={dialogAction(() => void props.model.read(props.hit))}
        >
          Read
        </ActionButton>
      </div>
    </li>
  );
}

function PassageReader(props: { model: KnowledgeSearch }) {
  const { state } = props.model;
  return (
    <section class="otk-knowledge-reader" aria-label="Passage reader">
      <header class="otk-knowledge-actions">
        <ActionButton class="otk-pill" action={dialogAction(props.model.back)}>
          Back
        </ActionButton>
        <h3>{state.document?.title ?? state.readerHit?.title}</h3>
        <Show when={state.document?.location ?? state.readerHit?.location}>
          {(location) => <ChromeMeta>{location()}</ChromeMeta>}
        </Show>
      </header>
      <Show when={state.readerPhase === "reading"}>
        <PaneState placement="flow">
          <ProgressStatus text="Reading passage..." />
        </PaneState>
      </Show>
      <Show when={state.readerPhase === "failed"}>
        <FailurePane failure={state.readerFailure ?? ""} />
      </Show>
      <Show when={state.document}>
        {(document) => <ReaderPage model={props.model} document={document()} />}
      </Show>
    </section>
  );
}

function ReaderPage(props: { model: KnowledgeSearch; document: RagDocument }) {
  return (
    <>
      <For each={props.document.blocks}>
        {(block) => (
          <div
            class={["otk-knowledge-block", { "is-matched": block.matched }]}
          >
            <Show when={block.label}>
              {(label) => <ChromeMeta>{label()}</ChromeMeta>}
            </Show>
            <p class="otk-knowledge-text">{block.text}</p>
          </div>
        )}
      </For>
      <Show
        when={props.document.page !== undefined &&
          props.document.pages !== undefined}
      >
        <ChromeMeta>
          Page {props.document.page} of {props.document.pages}
        </ChromeMeta>
      </Show>
      <Show when={props.model.state.readerPhase === "ready"}>
        <div class="otk-knowledge-actions">
          <Show when={props.document.previousCursor}>
            {(cursor) => (
              <ActionButton
                class="otk-pill"
                action={dialogAction(() => void props.model.readPage(cursor()))}
              >
                Previous
              </ActionButton>
            )}
          </Show>
          <Show when={props.document.nextCursor}>
            {(cursor) => (
              <ActionButton
                class="otk-pill"
                action={dialogAction(() => void props.model.readPage(cursor()))}
              >
                Next
              </ActionButton>
            )}
          </Show>
        </div>
      </Show>
    </>
  );
}

function AskResults(props: { model: KnowledgeSearch; close(): void }) {
  const { state } = props.model;
  return (
    <>
      <p class="otk-knowledge-warning">
        Experimental: answers can be wrong -- verify cited sources.
      </p>
      <Switch>
        <Match when={state.askPhase === "idle"}>
          <PaneState message="Enter a question about the indexed sources." />
        </Match>
        <Match when={state.askPhase === "asking"}>
          <PaneState placement="flow">
            <ProgressStatus text="Writing an answer..." />
          </PaneState>
        </Match>
        <Match when={state.askPhase === "failed"}>
          <FailurePane failure={state.askFailure ?? ""} />
        </Match>
      </Switch>
      <Show when={state.answer}>
        {(answer) => (
          <>
            <Show
              when={answer().found}
              fallback={
                <>
                  <p>{answer().answer || "No supported answer was found."}</p>
                  <Show when={answer().citations.length > 0}>
                    <h3>Closest passages</h3>
                    <HitList
                      hits={answer().citations.map(({ hit }) => hit)}
                      model={props.model}
                      close={props.close}
                    />
                  </Show>
                </>
              }
            >
              <p class="otk-knowledge-text">
                <For
                  each={knowledgeAnswerParts(
                    answer().answer,
                    answer().citations,
                  )}
                >
                  {(part) => (
                    <Show when={part.citation} fallback={part.text}>
                      {(citation) => (
                        <ActionButton
                          class="otk-pill otk-knowledge-citation"
                          tooltip={`Read cited passage: ${citation().hit.title}`}
                          action={dialogAction(() =>
                            void props.model.read(citation().hit)
                          )}
                        >
                          {part.text}
                        </ActionButton>
                      )}
                    </Show>
                  )}
                </For>
              </p>
            </Show>
            <For each={answer().warnings}>
              {(warning) => <p class="otk-knowledge-warning">{warning}</p>}
            </For>
          </>
        )}
      </Show>
    </>
  );
}
