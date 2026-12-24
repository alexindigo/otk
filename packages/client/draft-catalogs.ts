// SPDX-License-Identifier: LGPL-3.0-only
/** Owns the catalog leases an unsent session borrows from its place. */
import type { DraftPlace } from "./draft-place.ts";
import type {
  DraftCatalogBorrower,
  ServerResources,
} from "./server-resources.ts";
import type { ProjectSelection } from "./project-navigation.ts";

/** Lookups are read only when the update needs them, so a reactive caller
 * depends on no more than it used. */
export interface DraftCatalogFacts {
  /** The draft became a session, which has catalogs of its own. */
  live: boolean;
  target(): ProjectSelection | undefined;
  place(): DraftPlace | undefined;
  /** The instance whose catalog the composer shows. */
  selected(): string | undefined;
}

export interface DraftCatalogs {
  /** Safe to repeat: leases change only with the project or its instances. */
  update(facts: DraftCatalogFacts): DraftCatalogBorrower | undefined;
  /** Final: a later update opens nothing. */
  dispose(): void;
}

export function draftCatalogInstances(place: DraftPlace): string[] {
  return place.connected
    .filter((item) => item.capabilities.includes("catalogs"))
    .map((item) => item.id);
}

export function createDraftCatalogs(
  resources: Pick<ServerResources, "draftCatalogs">,
): DraftCatalogs {
  let borrower: DraftCatalogBorrower | undefined;
  let key: string | undefined;
  let disposed = false;
  const release = () => {
    const retired = borrower;
    borrower = undefined;
    key = undefined;
    retired?.dispose();
  };
  return {
    update(facts) {
      if (disposed) return undefined;
      if (facts.live) {
        release();
        return undefined;
      }
      const target = facts.target();
      const place = facts.place();
      // Leases outlive a moment without a place; the next one decides.
      if (!target || !place) return undefined;
      const { sidecarId, directory } = target;
      const ids = draftCatalogInstances(place);
      const next = JSON.stringify([sidecarId, directory, ids]);
      if (next === key) {
        borrower?.select(facts.selected());
        return borrower;
      }
      release();
      if (ids.length) {
        borrower = resources.draftCatalogs?.(
          sidecarId,
          directory,
          ids,
          facts.selected(),
        );
      }
      key = next;
      return borrower;
    },
    dispose() {
      disposed = true;
      release();
    },
  };
}
