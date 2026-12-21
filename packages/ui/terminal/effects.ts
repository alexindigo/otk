// SPDX-License-Identifier: MIT
/** One cancellable native schedule slot. Clear one-shots before invoking the
 * callback so a reentrant callback can schedule its own next lifetime. */
function scheduledEffect<Handle>(
  start: (run: () => void, delay: number) => Handle,
  stop: (id: Handle) => void,
  repeating = false,
) {
  let id: Handle | undefined;
  const cancel = () => {
    if (id === undefined) return;
    stop(id);
    id = undefined;
  };
  return {
    get active() {
      return id !== undefined;
    },
    cancel,
    schedule(run: () => void, delay = 0) {
      cancel();
      id = start(() => {
        if (!repeating) id = undefined;
        run();
      }, delay);
    },
  };
}

export function terminalTimeout() {
  return scheduledEffect(
    (run, delay) => globalThis.setTimeout(run, delay),
    (id) => globalThis.clearTimeout(id),
  );
}

export function terminalRepeat() {
  return scheduledEffect(
    (run, delay) => globalThis.setInterval(run, delay),
    (id) => globalThis.clearInterval(id),
    true,
  );
}

export function terminalFrame() {
  return scheduledEffect(
    (run) => globalThis.requestAnimationFrame(run),
    (id) => globalThis.cancelAnimationFrame(id),
  );
}
