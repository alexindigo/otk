// SPDX-License-Identifier: LGPL-3.0-only
import type { LocalHost } from "./host.ts";

interface OwnedHandle {
  close(): Promise<void>;
}

/** One adapter start's use of a host: every operation and handle ends at close(). */
export interface LocalLifetime {
  /** The host whose operations are bound to this lifetime. */
  readonly host: LocalHost;
  /** Aborted when close() begins. */
  readonly signal: AbortSignal;
  /** Pipes and forwards opened through `host` that are still open. */
  readonly activeHandles: number;
  /** Aborts pending operations, closes owned handles and waits for both. */
  close(): Promise<void>;
}

export function createLocalLifetime(source: LocalHost): LocalLifetime {
  const lifetime = new AbortController();
  const handles = new Set<OwnedHandle>();
  const inFlight = new Set<Promise<unknown>>();
  const lateCloseErrors: unknown[] = [];
  let shutdown: Promise<void> | undefined;

  function signalFor(caller?: AbortSignal): AbortSignal {
    lifetime.signal.throwIfAborted();
    caller?.throwIfAborted();
    return caller
      ? AbortSignal.any([lifetime.signal, caller])
      : lifetime.signal;
  }

  function track<T>(
    operation: (signal: AbortSignal) => Promise<T>,
    caller?: AbortSignal,
  ): Promise<T> {
    const pending = Promise.resolve().then(async () => {
      const signal = signalFor(caller);
      try {
        const value = await operation(signal);
        lifetime.signal.throwIfAborted();
        return value;
      } catch (error) {
        lifetime.signal.throwIfAborted();
        throw error;
      }
    });
    inFlight.add(pending);
    const forget = () => inFlight.delete(pending);
    void pending.then(forget, forget);
    return pending;
  }

  function adopt<T extends OwnedHandle>(
    launch: (signal: AbortSignal) => Promise<T>,
    whenClosed: (handle: T) => Promise<unknown>,
    caller?: AbortSignal,
  ): Promise<T> {
    return track(async (signal) => {
      const handle = await launch(signal);
      if (signal.aborted) {
        try {
          await handle.close();
        } catch (error) {
          if (lifetime.signal.aborted) lateCloseErrors.push(error);
          else throw error;
        }
        signal.throwIfAborted();
      }
      handles.add(handle);
      const forget = () => handles.delete(handle);
      void whenClosed(handle).then(forget, forget);
      return handle;
    }, caller);
  }

  const { files, process } = source;
  const host: LocalHost = {
    home: source.home,
    files: {
      stat: (path, signal) => track((bound) => files.stat(path, bound), signal),
      read: (path, options, signal) =>
        track((bound) => files.read(path, options, bound), signal),
      list: (path, options, signal) =>
        track((bound) => files.list(path, options, bound), signal),
      mkdir: (path, options, signal) =>
        track((bound) => files.mkdir(path, options, bound), signal),
      write: (path, bytes, signal) =>
        track((bound) => files.write(path, bytes, bound), signal),
    },
    process: {
      which: (name, signal) =>
        track((bound) => process.which(name, bound), signal),
      env: (name, signal) => track((bound) => process.env(name, bound), signal),
      run: (input, signal) =>
        track((bound) => process.run(input, bound), signal),
      pipe: (input, signal) =>
        adopt(
          (bound) => process.pipe(input, bound),
          (handle) => handle.exited,
          signal,
        ),
    },
    forward: (target, signal) =>
      adopt(
        (bound) => source.forward(target, bound),
        (handle) => handle.closed,
        signal,
      ),
  };

  async function closeOwnedHandles(): Promise<void> {
    const closing = [...handles].map(async (handle) => {
      try {
        await handle.close();
      } finally {
        handles.delete(handle);
      }
    });
    const [results] = await Promise.all([
      Promise.allSettled(closing),
      Promise.allSettled(inFlight),
    ]);
    const errors = results.flatMap((result) =>
      result.status === "rejected" ? [result.reason] : []
    );
    errors.push(...lateCloseErrors);
    if (errors.length) {
      throw new AggregateError(errors, "Local handle cleanup failed");
    }
  }

  return {
    host,
    signal: lifetime.signal,
    get activeHandles() {
      return handles.size;
    },
    close() {
      if (shutdown) return shutdown;
      // Install the promise before abort listeners can reenter close().
      const deferred = Promise.withResolvers<void>();
      shutdown = deferred.promise;
      lifetime.abort();
      void closeOwnedHandles().then(deferred.resolve, deferred.reject);
      return shutdown;
    },
  };
}
