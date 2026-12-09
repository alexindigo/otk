// SPDX-License-Identifier: LGPL-3.0-only
import type { ProjectMove, ProjectOrderFrame } from "@otk/protocol";
import type { ProjectOrderStore, StoreWrite } from "@otk/store";
import {
  admittedDirectories,
  applyProjectOrderAdmission,
  planProjectOrderAdmission,
  type ProjectOrderIdentity,
} from "./project-order-admission.ts";

/** The only owner of project rank; checkout topology remains native evidence. */
export class ProjectOrder {
  #revision = 1;
  #frames = new Map<string, ProjectOrderFrame>();
  #listeners = new Set<(user: string) => void>();
  #seeded = new Set<string>();
  #admitted = new Map<string, Set<string>>();
  #stop: () => void;
  constructor(
    readonly store: ProjectOrderStore,
    readonly identity: ProjectOrderIdentity,
  ) {
    this.#stop = store.listen(({ user }) => {
      this.#revision++;
      this.#frames.delete(user);
      this.#admitted.delete(user);
      for (const listener of this.#listeners) listener(user);
    });
  }
  get revision(): number {
    return this.#revision;
  }
  listen(listener: (user: string) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }
  close(): void {
    this.#stop();
    this.#listeners.clear();
  }
  frame(user: string): ProjectOrderFrame {
    let frame = this.#frames.get(user);
    if (frame?.revision !== this.revision) {
      frame = {
        t: "projects.order",
        revision: this.revision,
        projects: this.store.list(user).map(({ id, directories }) => ({
          id,
          directories,
        })),
      };
      this.#frames.set(user, frame);
    }
    return frame;
  }
  needsAdmission(user: string, directories: Iterable<string>): boolean {
    if (!this.#seeded.has(user)) return true;
    for (const directory of directories) {
      if (!this.committedDirectory(user, directory)) return true;
    }
    return false;
  }
  committedDirectory(user: string, directory: string): boolean {
    const admitted = this.#admitted.get(user) ??
      admittedDirectories(this.store, user);
    this.#admitted.set(user, admitted);
    return admitted.has(directory);
  }
  replay(user: string): boolean {
    return !this.#seeded.has(user);
  }
  accepted(user: string): void {
    this.#seeded.add(user);
  }
  move(user: string, params: ProjectMove, tx?: StoreWrite): void {
    this.store.move(user, params.id, params, tx);
  }
  admit(
    user: string,
    directories: Iterable<string>,
    revised: Iterable<string> = [],
  ): void {
    let admitted = this.#admitted.get(user);
    if (!admitted) {
      admitted = admittedDirectories(this.store, user);
      this.#admitted.set(user, admitted);
    }
    const work = planProjectOrderAdmission(
      this.store,
      this.identity,
      user,
      !this.#seeded.has(user),
      admitted,
      directories,
      revised,
    );
    if (work) {
      this.store.db.write((tx) =>
        applyProjectOrderAdmission(this.store, tx, this.identity, user, work)
      );
      this.#admitted.set(user, admittedDirectories(this.store, user));
    }
    this.#seeded.add(user);
  }
}
