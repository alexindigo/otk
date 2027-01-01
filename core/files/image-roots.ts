// SPDX-License-Identifier: LGPL-3.0-only
import { basename, isAbsolute, normalize } from "@std/path/posix";
import { type ProjectTopology, UNKNOWN_REPOSITORY } from "@otk/protocol";

export interface CheckoutTopology {
  topology(directory: string): ProjectTopology | undefined;
  topologies(): ProjectTopology[];
  availability(
    directory: string,
  ): "present" | "removed" | "unknown" | undefined;
}

export interface ImageRootGrantsReader {
  rootsFor(query: {
    sessionID?: string;
    projectRoot?: string;
    programID?: string;
  }): readonly string[];
}

/** Expand operator templates with the same checkout authority as the inbox. */
export class ImageRoots {
  constructor(
    private readonly options: {
      templates: readonly string[];
      home: string;
      identity: CheckoutTopology;
      grants?: ImageRootGrantsReader;
      programFor?: (directory: string) => string | undefined;
    },
  ) {}

  enabled(): boolean {
    return this.options.templates.length > 0;
  }

  canonicalProjectRoot(directory: string): string | undefined {
    if (!isAbsolute(directory)) return undefined;
    const root = this.options.identity.topology(directory)?.canonicalRoot;
    return normalize(
      root && root !== UNKNOWN_REPOSITORY ? root : directory,
    );
  }

  roots(directory: string, sessionID?: string): string[] {
    if (!isAbsolute(directory) || !this.enabled()) return [];
    const { home, identity, templates } = this.options;
    const root = identity.topology(directory)?.canonicalRoot;
    const canonical = this.canonicalProjectRoot(directory)!;
    const project = basename(canonical);
    const paths = new Set<string>();
    const add = (path: string) => {
      if (isAbsolute(path)) paths.add(normalize(path));
    };
    for (const template of templates) {
      if (template === "{checkouts}") {
        add(directory);
        add(canonical);
        if (root && root !== UNKNOWN_REPOSITORY) {
          for (const checkout of identity.topologies()) {
            if (
              checkout.canonicalRoot === canonical &&
              identity.availability(checkout.leafDirectory) !== "removed"
            ) {
              add(checkout.leafDirectory);
            }
          }
        }
      } else {
        const components = template.split("/");
        if (
          components.includes("{project}") &&
          (!project || project.startsWith("."))
        ) continue;
        if (components[0] === "~") {
          if (!isAbsolute(home)) continue;
          components[0] = home === "/" ? "" : home.replace(/\/$/, "");
        }
        add(
          components.map((part) => part === "{project}" ? project : part).join(
            "/",
          ),
        );
      }
    }
    if (this.options.grants) {
      const programID = this.options.programFor?.(directory);
      for (
        const granted of this.options.grants.rootsFor({
          sessionID,
          projectRoot: canonical,
          programID,
        })
      ) {
        if (isAbsolute(granted)) {
          const clean = normalize(granted);
          if (clean !== "/") paths.add(clean);
        }
      }
    }
    return [...paths];
  }
}
