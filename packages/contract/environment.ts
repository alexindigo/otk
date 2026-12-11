// SPDX-License-Identifier: LGPL-3.0-only
import type { Call } from "./call.ts";
import type { ContractFailure } from "./failure.ts";
import type {
  HomeShare,
  ProcessState,
  RouteDirection,
  RouteState,
} from "./values.ts";

/** Draft 9 B2 and G9: opaque handles are plain strings. */
export type Handle = string;

/** Draft 9 B2-B3: immutable view for this instance of a place and epoch.
 * @implementedBy otk
 */
export interface EnvironmentView {
  readonly id: string;
  readonly epoch: number;
  readonly facets: EnvironmentFacets;
}

/** Draft 9 B2: feature-detected facets; the set is fixed per epoch.
 * @implementedBy otk
 */
export interface EnvironmentFacets {
  readonly status?: EnvironmentStatus;
  readonly home?: Home;
  readonly process?: Process;
  readonly files?: Files;
  readonly routes?: Routes;
  readonly ports?: Ports;
  readonly terminal?: Terminal;
  readonly programs?: Programs;
}

/** Draft 9 B5: the needs of one adapter with resolved settings.
 * @implementedBy adapter
 */
export interface Needs {
  facets: readonly (keyof EnvironmentFacets)[];
  routes: readonly {
    name: string;
    direction: RouteDirection;
    protocol?: string;
  }[];
  home: readonly { path: string; share?: HomeShare; purpose?: string }[];
  env: { reserved: readonly string[] };
}

/** Draft 9 B2: readers render an unknown status as unavailable (G4).
 * @implementedBy otk
 */
export interface PlaceStatus {
  state: string;
  problem?: ContractFailure;
}

/** Draft 9 B2 and G9: live state by call or subscription.
 * @implementedBy otk
 */
export interface EnvironmentStatus {
  get(input: Record<string, never>, call: Call): Promise<PlaceStatus>;
  changes(
    input: { cb: (status: PlaceStatus) => void },
    call: Call,
  ): { unsubscribe: () => void };
}

/** Draft 9 B2: shared place home, including entries from needs.
 * @implementedBy otk
 */
export interface Home {
  readonly path: string;
}

/** Draft 9 B2 and B4: place-local command, with secrets in env or stdin only. */
export type ProcessInput = {
  argv: readonly string[];
  env?: Readonly<Record<string, string>>;
  cwd?: string;
  stdin?: Uint8Array;
};

/** Draft 9 B2: process handles are scoped to this instance and epoch.
 * @implementedBy otk
 */
export interface Process {
  /** Attached process; abort closes stdin and terminates the child. */
  run(input: ProcessInput, call: Call): Promise<{ handle: Handle }>;
  /** Detached process; a shared service is never ended by OTK. */
  spawn(
    input: ProcessInput & { shared?: boolean },
    call: Call,
  ): Promise<{ handle: Handle }>;
  /** An adopted process may be observed, not signalled. */
  adopt(input: { pid: number }, call: Call): Promise<{ handle: Handle }>;
  state(
    input: { handle: Handle },
    call: Call,
  ): Promise<{ state: ProcessState }>;
  signal(
    input: { handle: Handle; signal: string },
    call: Call,
  ): Promise<Record<string, never>>;
  output(
    input: { handle: Handle },
    call: Call,
  ): Promise<
    { stdout: ReadableStream<Uint8Array>; stderr: ReadableStream<Uint8Array> }
  >;
  owned(
    input: Record<string, never>,
    call: Call,
  ): Promise<{ items: readonly Handle[]; cursor?: string }>;
  which(input: { name: string }, call: Call): Promise<{ path?: string }>;
  env(input: { name: string }, call: Call): Promise<{ value?: string }>;
}

/** Draft 9 B2 and B4: local bytes are untrusted; opens must not follow links.
 * @implementedBy otk
 */
export interface Files {
  local(input: { path: string }, call: Call): Promise<{ path: string }>;
  /** Exact-directory storage identity. */
  shared(input: { path: string }, call: Call): Promise<{ id?: string }>;
}

/** Draft 9 B2: declared and dynamic routes of this instance. Never persist reach.
 * @implementedBy otk
 */
export interface Routes {
  state(
    input: { name: string } | { handle: Handle },
    call: Call,
  ): Promise<
    {
      state: RouteState;
      listen?: string;
      reach?: string;
      credential?: string;
      problem?: ContractFailure;
    }
  >;
  open(
    input: {
      direction: RouteDirection;
      address?: string;
      port?: number;
      hostPort?: number;
    },
    call: Call,
  ): Promise<
    { handle: Handle; listen?: string; reach?: string; credential?: string }
  >;
  close(input: { handle: Handle }, call: Call): Promise<Record<string, never>>;
}

/** Draft 9 B2: present only when the place's network namespace is shared.
 * @implementedBy otk
 */
export interface Ports {
  allocate(input: { name: string }, call: Call): Promise<{ port: number }>;
}

/** Draft 9 B2: terminal launches recorded per instance.
 * @implementedBy otk
 */
export interface Terminal {
  launch(
    input: {
      argv: readonly string[];
      env?: Readonly<Record<string, string>>;
      cwd?: string;
      term?: string;
    },
    call: Call,
  ): Promise<{ launchID: string }>;
  close(
    input: { launchID: string },
    call: Call,
  ): Promise<Record<string, never>>;
}

/** Draft 9 B2: paths of programs supplied by the place.
 * @implementedBy otk
 */
export interface Programs {
  readonly paths: Readonly<Record<string, string>>;
}
