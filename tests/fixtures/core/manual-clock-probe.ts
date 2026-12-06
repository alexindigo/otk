// SPDX-License-Identifier: LGPL-3.0-only
globalThis.onmessage = function reportTime() {
  globalThis.postMessage(performance.now());
};
