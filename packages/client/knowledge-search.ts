// SPDX-License-Identifier: LGPL-3.0-only
import type {
  RagAskInput,
  RagAskResult,
  RagCapabilities,
  RagCitation,
  RagDocument,
  RagHit,
  RagIssue,
  RagKind,
  RagReadInput,
  RagSearchInput,
  RagStatus,
} from "@otk/protocol";
import { type FailureValue, failureValue } from "./failure-features.ts";
import type { Rpc } from "./rpc.ts";
import type { Selection } from "./session.ts";
import type { StateFactory } from "./state.ts";

export type KnowledgeMode = "search" | "ask";

export interface KnowledgeSearchState {
  status: "checking" | RagStatus["state"];
  capabilities: RagCapabilities;
  statusFailure?: FailureValue;
  statusMessage?: string;
  mode: KnowledgeMode;
  query: string;
  kinds: RagKind[];
  searchPhase: "idle" | "searching" | "results" | "empty" | "failed";
  hits: readonly RagHit[];
  nextCursor?: string;
  total?: number;
  issues: readonly RagIssue[];
  searchFailure?: FailureValue;
  askPhase: "idle" | "asking" | "answered" | "no-answer" | "failed";
  answer?: RagAskResult;
  askFailure?: FailureValue;
  readerPhase: "closed" | "reading" | "ready" | "failed";
  readerHit?: RagHit;
  document?: RagDocument;
  readerFailure?: FailureValue;
}

export interface KnowledgeSearch {
  readonly state: Readonly<KnowledgeSearchState>;
  subscribe(listener: (state: KnowledgeSearchState) => void): () => void;
  check(): Promise<void>;
  setMode(mode: KnowledgeMode): void;
  setQuery(query: string): void;
  toggleKind(kind?: RagKind): void;
  submit(): Promise<void>;
  loadMore(): Promise<void>;
  read(hit: RagHit): Promise<void>;
  readPage(cursor: string): Promise<void>;
  back(): void;
  retry(): Promise<void>;
  sessionTarget(hit: RagHit): Selection | undefined;
  dispose(): void;
}

type Demand =
  | { method: "rag.status" }
  | { method: "rag.search"; input: RagSearchInput; append: boolean }
  | { method: "rag.ask"; input: RagAskInput }
  | { method: "rag.read"; input: RagReadInput; hit: RagHit };

const labels = {
  "rag.status": "Checking knowledge search",
  "rag.search": "Searching sessions and knowledge",
  "rag.read": "Reading passage",
  "rag.ask": "Writing an answer",
};

const noCapabilities: Readonly<RagCapabilities> = {
  sessions: false,
  notes: false,
  documents: false,
  logs: false,
  projectScope: false,
  ask: false,
};

function startDemand(draft: KnowledgeSearchState, demand: Demand): void {
  switch (demand.method) {
    case "rag.status":
      draft.status = "checking";
      draft.statusFailure = undefined;
      break;
    case "rag.search":
      draft.searchPhase = "searching";
      draft.searchFailure = undefined;
      if (!demand.append) {
        closeReader(draft);
        draft.hits = [];
        draft.issues = [];
        draft.total = undefined;
        draft.nextCursor = undefined;
      }
      break;
    case "rag.ask":
      closeReader(draft);
      draft.askPhase = "asking";
      draft.answer = undefined;
      draft.askFailure = undefined;
      break;
    case "rag.read":
      draft.readerPhase = "reading";
      if (draft.readerHit?.ref !== demand.hit.ref) draft.document = undefined;
      draft.readerHit = demand.hit;
      draft.readerFailure = undefined;
      break;
  }
}

function failDemand(
  draft: KnowledgeSearchState,
  demand: Demand,
  failure: FailureValue,
): void {
  switch (demand.method) {
    case "rag.status":
      draft.status = "unavailable";
      draft.capabilities = noCapabilities;
      draft.statusFailure = failure;
      break;
    case "rag.search":
      draft.searchPhase = "failed";
      draft.searchFailure = failure;
      break;
    case "rag.ask":
      draft.askPhase = "failed";
      draft.askFailure = failure;
      break;
    case "rag.read":
      draft.readerPhase = "failed";
      draft.readerFailure = failure;
      break;
  }
}

function cancelDemand(
  draft: KnowledgeSearchState,
  method: Demand["method"],
): void {
  switch (method) {
    case "rag.status":
      break;
    case "rag.search":
      draft.searchPhase = draft.hits.length ? "results" : "idle";
      break;
    case "rag.ask":
      draft.askPhase = "idle";
      break;
    case "rag.read":
      closeReader(draft);
      break;
  }
}

function closeReader(draft: KnowledgeSearchState): void {
  draft.readerPhase = "closed";
  draft.readerHit = undefined;
  draft.document = undefined;
  draft.readerFailure = undefined;
}

function resultHits(
  previous: readonly RagHit[],
  incoming: readonly RagHit[],
): readonly RagHit[] {
  const byID = new Map(previous.map((hit) => [hit.id, hit]));
  for (const hit of incoming) {
    if (!byID.has(hit.id)) byID.set(hit.id, hit);
  }
  return [...byID.values()];
}

export interface KnowledgeAnswerPart {
  text: string;
  citation?: RagCitation;
}

/** Split only citation IDs supplied by the response. All other text stays text. */
export function knowledgeAnswerParts(
  answer: string,
  citations: readonly RagCitation[],
): KnowledgeAnswerPart[] {
  const byID = new Map(
    citations.map((citation) => [String(citation.id), citation]),
  );
  const parts: KnowledgeAnswerPart[] = [];
  let offset = 0;
  for (const match of answer.matchAll(/\[(\d+)\]/g)) {
    const citation = byID.get(match[1]);
    if (!citation) continue;
    if (match.index > offset) {
      parts.push({ text: answer.slice(offset, match.index) });
    }
    parts.push({ text: match[0], citation });
    offset = match.index + match[0].length;
  }
  if (offset < answer.length) parts.push({ text: answer.slice(offset) });
  return parts;
}

export function createKnowledgeSearch(
  rpc: Pick<Rpc, "call">,
  factory: StateFactory,
  sidecarId: string,
): KnowledgeSearch {
  const store = factory<KnowledgeSearchState>({
    status: "checking",
    capabilities: noCapabilities,
    mode: "search",
    query: "",
    kinds: [],
    searchPhase: "idle",
    hits: [],
    issues: [],
    askPhase: "idle",
    readerPhase: "closed",
  });
  const { state, update } = store;
  const failures = new Map<Demand["method"], Demand>();
  let searchInput: RagSearchInput | undefined;
  let version = 0;
  let disposed = false;
  let active:
    | { method: Demand["method"]; controller: AbortController }
    | undefined;

  function abort(): Demand["method"] | undefined {
    ++version;
    const previous = active;
    active = undefined;
    previous?.controller.abort();
    return previous?.method;
  }

  async function send(demand: Demand): Promise<void> {
    if (disposed) return;
    const previous = abort();
    const token = version;
    const controller = new AbortController();
    const options = {
      signal: controller.signal,
      presentation: "feature-owned",
    } as const;
    active = { method: demand.method, controller };
    const current = () => token === version;
    failures.delete(demand.method);
    update((draft) => {
      if (previous && previous !== demand.method) cancelDemand(draft, previous);
      startDemand(draft, demand);
    });
    try {
      switch (demand.method) {
        case "rag.status": {
          const result = await rpc.call("rag.status", {}, options);
          if (current()) {
            update((draft) => {
              draft.status = result.state;
              draft.capabilities = result.capabilities;
              draft.statusMessage = result.message;
              if (!result.capabilities.ask) draft.mode = "search";
            });
          }
          break;
        }
        case "rag.search": {
          const result = await rpc.call("rag.search", demand.input, options);
          if (!current()) return;
          searchInput = demand.input;
          update((draft) => {
            draft.hits = resultHits(draft.hits, result.hits);
            draft.searchPhase = draft.hits.length ? "results" : "empty";
            draft.nextCursor = result.nextCursor;
            draft.total = result.total;
            draft.issues = result.issues;
          });
          break;
        }
        case "rag.ask": {
          const result = await rpc.call("rag.ask", demand.input, options);
          if (current()) {
            update((draft) => {
              draft.answer = result;
              draft.askPhase = result.found ? "answered" : "no-answer";
            });
          }
          break;
        }
        case "rag.read": {
          const result = await rpc.call("rag.read", demand.input, options);
          if (current()) {
            update((draft) => {
              draft.document = result;
              draft.readerPhase = "ready";
            });
          }
          break;
        }
      }
    } catch (cause) {
      if (!current()) return;
      failures.set(demand.method, demand);
      const failure = failureValue(cause, {
        actionLabel: labels[demand.method],
        target: { sidecarId },
      });
      update((draft) =>
        failDemand(
          draft,
          demand,
          failure && {
            ...failure,
            action: { label: "Retry", run: () => void send(demand) },
          },
        )
      );
    } finally {
      if (current()) active = undefined;
    }
  }

  function check(): Promise<void> {
    return send({ method: "rag.status" });
  }

  function setMode(mode: KnowledgeMode): void {
    if (state.mode === mode || mode === "ask" && !state.capabilities.ask) {
      return;
    }
    const previous = active?.method === "rag.status" ? undefined : abort();
    update((draft) => {
      if (previous) cancelDemand(draft, previous);
      closeReader(draft);
      draft.mode = mode;
    });
  }

  function setQuery(query: string): void {
    update((draft) => {
      draft.query = query;
    });
  }

  function toggleKind(kind?: RagKind): void {
    update((draft) => {
      draft.kinds = !kind
        ? []
        : draft.kinds.includes(kind)
        ? draft.kinds.filter((value) => value !== kind)
        : [...draft.kinds, kind];
    });
  }

  async function submit(): Promise<void> {
    const query = state.query.trim();
    if (!query || state.status !== "available") return;
    const kinds = [...state.kinds];
    if (state.mode === "ask") {
      await send({ method: "rag.ask", input: { question: query, kinds } });
    } else {
      await send({
        method: "rag.search",
        input: { query, kinds },
        append: false,
      });
    }
  }

  async function loadMore(): Promise<void> {
    if (!searchInput || !state.nextCursor || state.searchPhase !== "results") {
      return;
    }
    await send({
      method: "rag.search",
      input: { ...searchInput, cursor: state.nextCursor },
      append: true,
    });
  }

  function read(hit: RagHit): Promise<void> {
    return send({ method: "rag.read", input: { ref: hit.ref }, hit });
  }

  async function readPage(cursor: string): Promise<void> {
    const hit = state.readerHit;
    if (!hit || state.readerPhase !== "ready") return;
    await send({ method: "rag.read", input: { ref: hit.ref, cursor }, hit });
  }

  function back(): void {
    if (active?.method === "rag.read") abort();
    failures.delete("rag.read");
    update(closeReader);
  }

  async function retry(): Promise<void> {
    const method = state.readerPhase === "failed"
      ? "rag.read"
      : state.status === "unavailable"
      ? "rag.status"
      : state.mode === "ask"
      ? "rag.ask"
      : "rag.search";
    const demand = failures.get(method);
    if (demand) await send(demand);
    else if (method === "rag.status") await check();
  }

  function sessionTarget(hit: RagHit): Selection | undefined {
    if (hit.session) return { sidecarId, sessionID: hit.session.sessionID };
  }

  function dispose(): void {
    disposed = true;
    failures.clear();
    abort();
  }

  return {
    state,
    subscribe: store.subscribe,
    check,
    setMode,
    setQuery,
    toggleKind,
    submit,
    loadMore,
    read,
    readPage,
    back,
    retry,
    sessionTarget,
    dispose,
  };
}
