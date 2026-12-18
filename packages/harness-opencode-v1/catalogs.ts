// SPDX-License-Identifier: LGPL-3.0-only
import {
  DirectoryCatalogs as Catalogs,
  type ProviderReadPort,
} from "@otk/harness";
import type { DirectoryCatalogKinds } from "@otk/protocol";
import type { PendingQuestions } from "./pending-questions.ts";
import type { Envelope } from "./types.ts";
export type { CatalogContributions, CatalogLease } from "@otk/harness";
import type { DirectoryCatalogOptions as CatalogOptions } from "@otk/harness";

const nativeCatalogEvents: Record<
  string,
  readonly (keyof DirectoryCatalogKinds)[]
> = {
  "catalog.updated": ["models"],
  "integration.updated": ["models", "resources", "commands"],
  "reference.updated": ["agents", "commands", "skills", "resources"],
  "project.updated": ["project"],
  "vcs.branch.updated": ["repository"],
};
export const catalogEventTypes: ReadonlySet<string> = new Set(
  Object.keys(nativeCatalogEvents),
);
export interface DirectoryCatalogOptions extends CatalogOptions {
  questions?: PendingQuestions;
}
/** Native invalidation and pending authority wrap the shared volatile owner. */
export class DirectoryCatalogs extends Catalogs {
  constructor(reads: ProviderReadPort, options: DirectoryCatalogOptions) {
    super(reads, {
      ...options,
      contributions: {
        models: {
          read: (directory, signal, owner, intent, warm, onAdmitted) =>
            reads.read("catalog.models", { directory }, {
              owner,
              signal,
              priority: intent === "warm" ? "background" : "user",
              ...(intent === "warm" ? { optional: true } : {}),
              warm,
              catalog: true,
              onAdmitted,
            }),
        },
        project: (directory, signal, owner, intent, _, onAdmitted) =>
          reads.read("catalog.project", { directory }, {
            owner,
            signal,
            priority: intent === "warm" ? "background" : "user",
            catalog: true,
            onAdmitted,
          }),
        repository: (directory, signal, owner, intent, _, onAdmitted) =>
          reads.read("catalog.repository", { directory }, {
            owner,
            signal,
            priority: intent === "warm" ? "background" : "user",
            catalog: true,
            onAdmitted,
          }),
        questions: async (
          directory,
          signal,
          owner,
          _intent,
          _promotion,
          onAdmitted,
        ) => {
          for (;;) {
            const capture = options.questions?.capture(directory);
            try {
              const value = await reads.read(
                "catalog.questions",
                { directory },
                {
                  owner,
                  priority: "attention",
                  onAdmitted,
                  signal,
                },
              );
              signal.throwIfAborted();
              if (!capture) return value;
              if (capture.commit(value)) {
                return options.questions!.directory(directory);
              }
            } finally {
              capture?.release();
            }
          }
        },
        ...options.contributions,
      },
    });
  }
  /** Borrow only models; watch and demand can join or promote the same work. */
  warmModels(directory: string): () => void {
    const lease = this.acquire(directory, false, "read");
    const controller = new AbortController();
    void lease.get("models", controller.signal, "warm").catch(
      () => {/* The catalog owner publishes acquisition failures. */},
    );
    return () => {
      controller.abort();
      lease.release();
    };
  }
  event(event: Envelope): readonly (keyof DirectoryCatalogKinds)[] | undefined {
    const kinds = nativeCatalogEvents[event.payload.type];
    if (!kinds) return;
    if (event.payload.type === "project.updated") {
      const id = event.payload.properties?.id;
      this.invalidateProject(
        typeof id === "string" ? id : undefined,
        event.directory,
      );
    } else if (event.directory === undefined) this.invalidateAll(kinds);
    else this.invalidate(event.directory, kinds);
    return kinds;
  }
}
