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

/** Draft 9 B2. @implementedBy adapter */
// deno-lint-ignore no-empty-interface -- additional inputs are optional.
export interface PlaceStatusInput {}

/** Draft 9 B2 and G9. @implementedBy adapter */
export interface PlaceChangesInput {
  cb: (status: PlaceStatus) => void;
}

/** Draft 9 B2 and G9. @implementedBy otk */
export interface PlaceChangesResult {
  unsubscribe: () => void;
}

/** Draft 9 B2 and G9: live state by call or subscription.
 * @implementedBy otk
 */
export interface EnvironmentStatus {
  get(input: PlaceStatusInput, call: Call): Promise<PlaceStatus>;
  changes(input: PlaceChangesInput, call: Call): PlaceChangesResult;
}

/** Draft 9 B2: shared place home, including entries from needs.
 * @implementedBy otk
 */
export interface Home {
  readonly path: string;
}

/** Draft 9 B2 and B4: place-local command, with secrets in env or stdin only.
 * @implementedBy adapter
 */
export interface ProcessInput {
  argv: readonly string[];
  env?: Readonly<Record<string, string>>;
  /** Names removed from the environment the process would inherit. A name that
   * is also in env ends up set.
   */
  unset?: readonly string[];
  cwd?: string;
  stdin?: Uint8Array;
}

/** Draft 9 B2. @implementedBy adapter */
export interface SpawnInput extends ProcessInput {
  shared?: boolean;
}

/** Draft 9 B2. @implementedBy adapter */
export interface AdoptInput {
  pid: number;
}

/** Draft 9 B2. @implementedBy otk */
export interface RunResult {
  handle: Handle;
}

/** Draft 9 B2 and B4. @implementedBy adapter */
export interface PipeInput {
  argv: readonly string[];
  env?: Readonly<Record<string, string>>;
  /** Names removed from the environment the process would inherit. A name that
   * is also in env ends up set.
   */
  unset?: readonly string[];
  cwd?: string;
}

/** Draft 9 B2 and G9. @implementedBy otk */
export interface PipeResult {
  handle: Handle;
  stdin: WritableStream<Uint8Array>;
  stdout: ReadableStream<Uint8Array>;
  stderr: ReadableStream<Uint8Array>;
}

/** Draft 9 B2. @implementedBy otk */
export interface SpawnResult {
  handle: Handle;
}

/** Draft 9 B2. @implementedBy otk */
export interface AdoptResult {
  handle: Handle;
}

/** Draft 9 B2. @implementedBy adapter */
export interface ProcessStateInput {
  handle: Handle;
}

/** Draft 9 B2. @implementedBy otk */
export interface ProcessStateResult {
  state: ProcessState;
}

/** Draft 9 B2. @implementedBy adapter */
export interface ProcessWaitInput {
  handle: Handle;
}

/** Draft 9 B2. Both absent: the process ended and its outcome is unknown.
 * @implementedBy otk
 */
export interface ProcessWaitResult {
  /** Exit code as the place reports it. A container reports death by signal
   * as 128 plus the signal number.
   */
  code?: number;
  /** Set only when the place can prove it. */
  signal?: string;
}

/** Draft 9 B2. @implementedBy adapter */
export interface SignalInput {
  handle: Handle;
  signal: string;
}

/** Draft 9 B2. @implementedBy otk */
// deno-lint-ignore no-empty-interface -- additional result fields are optional.
export interface SignalResult {}

/** Draft 9 B2. @implementedBy adapter */
export interface ProcessOutputInput {
  handle: Handle;
}

/** Draft 9 B2 and G9. @implementedBy otk */
export interface ProcessOutputResult {
  stdout: ReadableStream<Uint8Array>;
  stderr: ReadableStream<Uint8Array>;
}

/** Draft 9 B2. @implementedBy adapter */
// deno-lint-ignore no-empty-interface -- additional inputs are optional.
export interface OwnedInput {}

/** Draft 9 B2. @implementedBy otk */
export interface OwnedResult {
  items: readonly Handle[];
  cursor?: string;
}

/** Draft 9 B2. @implementedBy adapter */
export interface WhichInput {
  name: string;
}

/** Draft 9 B2. @implementedBy otk */
export interface WhichResult {
  path?: string;
}

/** Draft 9 B2. @implementedBy adapter */
export interface EnvInput {
  name: string;
}

/** Draft 9 B2. @implementedBy otk */
export interface EnvResult {
  value?: string;
}

/** Draft 9 B2: process handles are scoped to this instance and epoch.
 * @implementedBy otk
 */
export interface Process {
  /** Attached process; abort closes stdin and terminates the child. */
  run(input: ProcessInput, call: Call): Promise<RunResult>;
  /** Draft 9 B2: attached process with two-way streams, e.g. a stdio protocol.
   * Abort via call.signal closes stdin, then terminates, then kills, as run.
   * Secrets only via env, never argv. Absent: no two-way process streams.
   */
  pipe?(input: PipeInput, call: Call): Promise<PipeResult>;
  /** Detached process; a shared service is never ended by OTK. */
  spawn(input: SpawnInput, call: Call): Promise<SpawnResult>;
  /** An adopted process may be observed, not signalled. */
  adopt(input: AdoptInput, call: Call): Promise<AdoptResult>;
  state(input: ProcessStateInput, call: Call): Promise<ProcessStateResult>;
  /** Resolves once the process has ended. Aborting the call stops the waiting,
   * never the process. Absent: the outcome cannot be observed.
   */
  wait?(input: ProcessWaitInput, call: Call): Promise<ProcessWaitResult>;
  signal(input: SignalInput, call: Call): Promise<SignalResult>;
  output(input: ProcessOutputInput, call: Call): Promise<ProcessOutputResult>;
  owned(input: OwnedInput, call: Call): Promise<OwnedResult>;
  which(input: WhichInput, call: Call): Promise<WhichResult>;
  env(input: EnvInput, call: Call): Promise<EnvResult>;
}

/** Draft 9 B2. @implementedBy adapter */
export interface LocalInput {
  path: string;
}

/** Draft 9 B2. @implementedBy otk */
export interface LocalResult {
  path: string;
}

/** Draft 9 B2. @implementedBy adapter */
export interface SharedInput {
  path: string;
}

/** Draft 9 B2. @implementedBy otk */
export interface SharedResult {
  id?: string;
}

/** Draft 9 B2: query the ignore verdicts for entries under one directory. @implementedBy adapter */
export interface IgnoredFilesInput {
  path: string;
  entries: readonly string[];
}

/** Draft 9 B2: exact input entries excluded by the directory's ignore rules. @implementedBy otk */
export interface IgnoredFilesResult {
  ignored: readonly string[];
}

/** Draft 9 B2 and B4: local bytes are untrusted; opens must not follow links.
 * @implementedBy otk
 */
export interface Files {
  local(input: LocalInput, call: Call): Promise<LocalResult>;
  /** Exact-directory storage identity. */
  shared(input: SharedInput, call: Call): Promise<SharedResult>;
  ignored?(input: IgnoredFilesInput, call: Call): Promise<IgnoredFilesResult>;
}

/** Draft 9 B2: declared route selector. @implementedBy adapter */
export interface RouteStateByName {
  name: string;
}

/** Draft 9 B2: dynamic route selector. @implementedBy adapter */
export interface RouteStateByHandle {
  handle: Handle;
}

/** Draft 9 B2. @implementedBy otk */
export interface RouteStateResult {
  state: RouteState;
  listen?: string;
  reach?: string;
  credential?: string;
  problem?: ContractFailure;
}

/** Draft 9 B2. @implementedBy adapter */
export interface RouteOpenInput {
  direction: RouteDirection;
  address?: string;
  port?: number;
  hostPort?: number;
}

/** Draft 9 B2. @implementedBy otk */
export interface RouteOpenResult {
  handle: Handle;
  listen?: string;
  reach?: string;
  credential?: string;
}

/** Draft 9 B2. @implementedBy adapter */
export interface RouteCloseInput {
  handle: Handle;
}

/** Draft 9 B2. @implementedBy otk */
// deno-lint-ignore no-empty-interface -- additional result fields are optional.
export interface RouteCloseResult {}

/** Draft 9 B2: declared and dynamic routes of this instance. Never persist reach.
 * @implementedBy otk
 */
export interface Routes {
  state(
    input: RouteStateByName | RouteStateByHandle,
    call: Call,
  ): Promise<RouteStateResult>;
  open(input: RouteOpenInput, call: Call): Promise<RouteOpenResult>;
  close(input: RouteCloseInput, call: Call): Promise<RouteCloseResult>;
}

/** Draft 9 B2. @implementedBy adapter */
export interface AllocatePortInput {
  name: string;
}

/** Draft 9 B2. @implementedBy otk */
export interface AllocatePortResult {
  port: number;
}

/** Draft 9 B2: present only when the place's network namespace is shared.
 * @implementedBy otk
 */
export interface Ports {
  allocate(input: AllocatePortInput, call: Call): Promise<AllocatePortResult>;
}

/** Draft 9 B2. @implementedBy adapter */
export interface TerminalLaunchInput {
  argv: readonly string[];
  env?: Readonly<Record<string, string>>;
  cwd?: string;
  term?: string;
}

/** Draft 9 B2. @implementedBy otk */
export interface TerminalLaunchResult {
  launchID: string;
}

/** Draft 9 B2. @implementedBy adapter */
export interface TerminalCloseInput {
  launchID: string;
}

/** Draft 9 B2. @implementedBy otk */
// deno-lint-ignore no-empty-interface -- additional result fields are optional.
export interface TerminalCloseResult {}

/** Draft 9 B2: terminal launches recorded per instance.
 * @implementedBy otk
 */
export interface Terminal {
  launch(input: TerminalLaunchInput, call: Call): Promise<TerminalLaunchResult>;
  close(input: TerminalCloseInput, call: Call): Promise<TerminalCloseResult>;
}

/** Draft 9 B2: paths of programs supplied by the place.
 * @implementedBy otk
 */
export interface Programs {
  readonly paths: Readonly<Record<string, string>>;
}
