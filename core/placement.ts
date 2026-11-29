// SPDX-License-Identifier: LGPL-3.0-only

export type PlacementScope = Readonly<{
  directory: string;
  projectID?: string;
}>;

/** Reads assignment facts, not runtime availability. An unavailable explicit
 * target must not fall through to a less specific assignment. */
export class PlacementResolver {
  constructor(
    readonly defaultInstance = "host",
    readonly assignments: (scope: PlacementScope) => {
      project?: string;
      program?: string;
    } = () => ({}),
  ) {}

  resolve(scope: PlacementScope): string {
    const { project, program } = this.assignments(scope);
    return project ?? program ?? this.defaultInstance;
  }
}
