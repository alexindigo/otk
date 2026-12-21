// SPDX-License-Identifier: LGPL-3.0-only
import { HarnessError } from "@otk/harness";
import {
  type DesiredSigning,
  OTHER_CONTAINER_PROGRAM,
  type SigningConflict,
  type SigningPolicyEntry,
  type SigningScope,
  type SigningSelection,
} from "@otk/protocol";
import type { SigningStore, StoreWrite } from "@otk/store";
import type { PlacementScope } from "../placement.ts";
import type { ProjectPrograms } from "./programs.ts";

export const defaultSigningScope: SigningScope = Object.freeze({
  kind: "default",
  id: "",
});
const other: SigningScope = Object.freeze({
  kind: "program",
  id: OTHER_CONTAINER_PROGRAM,
});

export function resolveSigningPolicy(
  scope: SigningScope,
  member: string | undefined,
  read: (scope: SigningScope) => SigningSelection | undefined,
): DesiredSigning | undefined {
  const chain = [scope];
  if (scope.kind === "project") {
    chain.push(member ? { kind: "program", id: member } : other);
  }
  if (scope.kind !== "default") chain.push(defaultSigningScope);
  for (const source of chain) {
    const key = read(source);
    if (key) return { key, source };
  }
}

export class SigningPolicy {
  constructor(
    readonly store: SigningStore,
    readonly programs: ProjectPrograms,
  ) {}

  requireScope(user: string, scope: SigningScope): void {
    if (
      scope.kind === "program" && scope.id !== other.id &&
      !this.programs.store.hasActive(user, scope.id)
    ) {
      throw new HarnessError("params", "Unknown program");
    }
    if (scope.kind === "project" && !this.programs.order.root(user, scope.id)) {
      throw new HarnessError("params", "Unknown project");
    }
  }

  #resolve(user: string, scope: SigningScope): DesiredSigning | undefined {
    const member = scope.kind === "project"
      ? this.programs.frame(user).members[scope.id]?.program
      : undefined;
    return resolveSigningPolicy(
      scope,
      member,
      (source) => this.store.policy(source),
    );
  }

  /** Resolve afresh; the eventual broker must independently admit the checkout. */
  desired(user: string, context: PlacementScope): DesiredSigning | undefined {
    const scope = this.programs.placementScope(user, context);
    return this.#resolve(user, scope.kind === "project" ? scope : other);
  }

  forScope(user: string, scope: SigningScope): DesiredSigning | undefined {
    return this.#resolve(user, scope);
  }

  knownProject(user: string, path: string): string | undefined {
    const canonical = this.programs.identity.topology?.(path)?.canonicalRoot;
    const direct = this.programs.order.alias(user, path);
    const parent = canonical && this.programs.order.alias(user, canonical);
    if (direct && parent && direct !== parent) {
      throw new Error("Ambiguous signing checkout");
    }
    return direct || parent || undefined;
  }

  entries(user: string): SigningPolicyEntry[] {
    const scopes: SigningScope[] = [defaultSigningScope, other];
    for (const program of this.programs.store.list(user)) {
      if (!program.dismissed) scopes.push({ kind: "program", id: program.id });
    }
    for (const { id } of this.programs.order.list(user)) {
      scopes.push({ kind: "project", id });
    }
    return scopes.map((scope) => this.#entry(user, scope));
  }

  #entry(user: string, scope: SigningScope): SigningPolicyEntry {
    const setting = this.store.policy(scope) ?? "inherit";
    const desired = this.#resolve(user, scope);
    return { scope, setting, ...(desired ? { desired } : {}) };
  }

  merge(
    retired: string,
    survivor: string,
    tx: StoreWrite,
  ): SigningConflict | undefined {
    const scope = { kind: "project", id: retired } as const;
    const discarded = this.store.policy(scope);
    if (!discarded) return;
    const kept = this.store.policy({ kind: "project", id: survivor });
    this.store.setPolicy(scope, undefined, tx);
    if (
      kept?.fingerprint === discarded.fingerprint &&
      kept.holderID === discarded.holderID &&
      JSON.stringify(kept.allowed) === JSON.stringify(discarded.allowed)
    ) return;
    return {
      t: "signing.conflict",
      survivor,
      retired,
      kept: kept ?? "inherit",
      discarded,
    };
  }
}
