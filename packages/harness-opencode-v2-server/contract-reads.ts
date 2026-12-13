// SPDX-License-Identifier: LGPL-3.0-only
import type {
  AdapterCapabilities,
  AttachmentReference,
  ContractFailure,
  DirectoryCatalogEntry,
  DirectoryCatalogValues,
  DirectoryCatalogWatchResult,
  PromptHistoryFact,
  SessionAgentFact,
  SessionModelsResult,
  UploadedAttachmentFact,
} from "@otk/contract";
import type { V2Catalogs } from "./catalogs.ts";
import type { HistoryReads } from "./history.ts";
import type { Transcript } from "./transcript.ts";
import { callRead, refuse } from "./client.ts";
import { directoryPath } from "./contract-workspace.ts";
import { opencodeV2SessionID as ids } from "./ids.ts";
import { questionFact } from "./pending.ts";

type Catalog = Awaited<ReturnType<V2Catalogs["watch"]>>;
type Models = Awaited<ReturnType<V2Catalogs["models"]["listModels"]>>;
type Agent = Awaited<ReturnType<V2Catalogs["agents"]["listAgents"]>>[number];
type History = NonNullable<Awaited<ReturnType<HistoryReads["entry"]>>>;
interface ImageReads {
  attachment(
    input: {
      messageID: string;
      partID: string;
      sessionID: string;
      maxBytes: number;
    },
    signal: AbortSignal,
  ): Promise<UploadedAttachmentFact | null>;
}

export function modelFacts(catalog: Models): SessionModelsResult {
  return {
    items: catalog.providers.flatMap((
      { id: provider, name: providerName, models },
    ) =>
      models.map(({ id: model, free, ...facts }) => ({
        ...facts,
        ref: { provider, model },
        providerName,
        free: free ?? undefined,
      }))
    ),
    providers: catalog.providers.map(function provider({ models: _, ...fact }) {
      return fact;
    }),
    provenance: catalog.provenance,
    ...(catalog.default ? { defaults: [{ model: catalog.default }] } : {}),
    defaultState: catalog.defaultState,
    defaultVariant: catalog.defaultVariant,
  };
}

export function agentFact(
  { id, name, description, color, model, primary, mention, variant }:
    & Agent
    & { primary?: boolean; mention?: boolean },
): SessionAgentFact {
  return {
    id: id ?? name,
    name,
    description,
    color,
    model,
    primary,
    mention,
    variant,
  };
}

function entry<T, U>(
  input: {
    state: "digesting" | "ready" | "unavailable";
    value?: T;
    failure?: DirectoryCatalogEntry<U>["failure"];
  } | undefined,
  map: (value: T) => U,
): DirectoryCatalogEntry<U> | undefined {
  if (!input) return;
  return {
    state: input.state === "digesting" ? "refreshing" : input.state,
    ...(input.value !== undefined ? { value: map(input.value) } : {}),
    ...(input.failure ? { failure: input.failure } : {}),
  };
}

function same<T>(value: T): T {
  return value;
}

function catalogFacts({ paths, values }: Catalog): DirectoryCatalogWatchResult {
  return {
    paths: { style: paths.style },
    values: {
      agents: entry(
        values.agents,
        (agents) =>
          agents.map(({ primary, mention, variant, ...row }) => ({
            ...agentFact(row),
            primary,
            mention,
            variant,
          })),
      ),
      commands: entry(values.commands, same),
      skills: entry(values.skills, same),
      models: entry(values.models, modelFacts),
      resources: entry(values.resources, same),
      resourceTemplates: entry(values.resourceTemplates, same),
      files: entry(values.files, same),
      questions: entry(values.questions, (items) => items.map(questionFact)),
      config: entry(
        values.config,
        (items) =>
          items.map(({ type, path, order, model, variant, defaultAgent }) => ({
            type,
            path,
            order,
            model,
            variant,
            defaultAgent,
          })),
      ),
      project: entry(values.project, same),
      repository: entry(values.repository, same),
    } satisfies DirectoryCatalogValues,
  };
}

function catalogKinds(
  values: readonly string[],
): (keyof DirectoryCatalogValues)[] {
  return values.flatMap(function supported(kind) {
    switch (kind) {
      case "agents":
      case "commands":
      case "skills":
      case "models":
      case "resources":
      case "resourceTemplates":
      case "files":
      case "questions":
      case "config":
      case "project":
      case "repository":
        return [kind];
      default:
        return [];
    }
  });
}

function legacyRef({ message, part }: AttachmentReference) {
  return { messageID: message, partID: part };
}

export function historyFact(value: History): PromptHistoryFact {
  return {
    ...value,
    parts: value.parts.map(function readPart(part) {
      if (part.kind !== "file" || part.source !== "path") return part;
      const { range, ...rest } = part;
      if (!range) return rest;
      if (range.end === undefined) {
        refuse("unsupported", "The recalled file line range has no end.");
      }
      return { ...rest, range: { start: range.start, end: range.end } };
    }),
  };
}

function attachmentFact(
  { name, mime, dataBase64 }: {
    name: string;
    mime: string;
    dataBase64: string;
  },
) {
  return { name, mime, dataBase64 };
}

export function contractReads(
  transcript: Transcript,
  catalogs: V2Catalogs | undefined,
  indexedUsage: boolean,
  images: ImageReads | undefined,
  history: HistoryReads | undefined,
  changed: () => void,
): AdapterCapabilities {
  return {
    "revert.commit": {
      latest({ id }, { signal }) {
        signal.throwIfAborted();
        const commit = transcript.revertCommit.latest(id);
        return commit ? { commit: { ...commit } } : {};
      },
    },
    source: {
      read: ({ id, ref }, call) =>
        callRead(
          call,
          async (signal) => ({
            source: await transcript.source(id, ref, signal),
          }),
        ),
    },
    ...(indexedUsage && {
      usage: {
        get({ id }, { signal }) {
          signal.throwIfAborted();
          ids.decode(id);
          return Promise.reject(
            {
              outcome: "unavailable",
              code: "native.unavailable",
              text: "The native usage index is unavailable.",
            } satisfies ContractFailure,
          );
        },
      },
    }),
    ...(catalogs && {
      files: {
        find: ({ id, query }, call) =>
          callRead(
            call,
            async (signal) => ({
              items: await catalogs.files.findFiles(id, query, signal),
            }),
          ),
      },
      "catalogs.session": {
        agents: ({ id }, call) =>
          callRead(
            call,
            async (signal) => ({
              items: (await catalogs.catalogs.get(
                await catalogs.directory(id, signal),
                "agents",
                signal,
              )).map(
                agentFact,
              ),
            }),
          ),
        models: ({ id }, call) =>
          callRead(
            call,
            async (signal) =>
              modelFacts(await catalogs.models.listModels(id, signal)),
          ),
      },
      "catalogs.directory": directoryCatalog(catalogs, changed),
    }),
    ...(history && {
      history: {
        entry: ({ id, message }, call) =>
          callRead(call, async (signal) => {
            const entry = await history.entry(id, message, signal);
            return entry ? { entry: historyFact(entry) } : {};
          }),
        list: ({ workspace }, call) =>
          callRead(
            call,
            async (signal) => ({
              items:
                (await history.listHistory(signal, directoryPath(workspace)))
                  .map(historyFact),
            }),
          ),
        attachment: ({ ref }, call) =>
          callRead(
            call,
            async (signal) => ({
              attachment: attachmentFact(
                await history.attachment(legacyRef(ref), signal),
              ),
            }),
          ),
        attachments: ({ refs }, call) =>
          callRead(call, async (signal) => ({
            items: (await history.attachments(refs.map(legacyRef), signal)).map(
              ({ ref, part }) => ({
                ref: { message: ref.messageID, part: ref.partID },
                attachment: attachmentFact(part),
              }),
            ),
          })),
      },
    }),
    ...(images && {
      images: {
        list({ source }, { signal }) {
          signal.throwIfAborted();
          if (source !== "attached" && source !== "tool") {
            return Promise.resolve({
              items: [],
              count: 0,
              complete: false,
              unsupported: true as const,
            });
          }
          // Only the A10 reader owns the incremental native gallery index.
          return Promise.reject(
            {
              outcome: "unavailable",
              code: "native.unavailable",
              text: "The native image index is unavailable.",
            } satisfies ContractFailure,
          );
        },
        attachment: ({ id, ref, maxBytes }, call) =>
          callRead(call, async (signal) => {
            const part = await images.attachment({
              sessionID: id,
              ...legacyRef(ref),
              maxBytes,
            }, signal);
            return part ? { attachment: attachmentFact(part) } : {};
          }),
      },
    }),
  };
}

function directoryCatalog(
  catalogs: V2Catalogs,
  changed: () => void,
): NonNullable<AdapterCapabilities["catalogs.directory"]> {
  // A host re-reads a watched value with the same Call signal after notification.
  // One subscription owns all re-reads for this lease; re-reading never subscribes again.
  const watches = new WeakMap<AbortSignal, Map<string, Promise<Catalog>>>();
  return {
    watch: ({ workspace, files }, call) =>
      callRead(call, async (signal) => {
        const directory = directoryPath(workspace);
        let leases = watches.get(signal);
        if (!leases) watches.set(signal, leases = new Map());
        const key = JSON.stringify([directory, !!files]);
        let latest = leases.get(key);
        if (!latest) {
          let revision: number | undefined;
          const subscribed = leases;
          latest = catalogs.watch(
            directory,
            function updated(value) {
              subscribed.set(key, Promise.resolve(value));
              if (
                revision !== undefined && revision !== value.revision
              ) changed();
              revision = value.revision;
            },
            signal,
            files,
          );
          leases.set(key, latest);
          const value = await latest;
          revision ??= value.revision;
          return catalogFacts(value);
        }
        return catalogFacts(await latest);
      }),
    demand: ({ workspace, kinds, intent }, call) =>
      callRead(call, async (signal) => {
        const directory = directoryPath(workspace);
        if (intent !== "warm" && intent !== "consumer") {
          refuse("unsupported", "Unknown catalog intent.");
        }
        const known = catalogKinds(kinds);
        if (known.length) {
          await catalogs.demand(directory, {
            kinds: known,
            intent: intent === "warm" ? "warm" : "consumer",
          }, signal);
        }
        return {};
      }),
    refresh: ({ workspace, kinds }, call) =>
      callRead(call, async (signal) => {
        const known = kinds && catalogKinds(kinds);
        const directory = directoryPath(workspace);
        if (!known || known.length) {
          await catalogs.refresh(directory, signal, known);
        }
        return {};
      }),
  };
}
