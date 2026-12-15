// SPDX-License-Identifier: LGPL-3.0-only
import type { Files } from "@otk/contract";
import { ignoredFiles } from "@otk/harness";
import { isAbsolute } from "@std/path";

/** File capabilities in the host's own absolute filesystem namespace. */
export function hostEnvironmentFiles(): Files {
  const local: Files["local"] = async ({ path }, { signal }) => {
    signal.throwIfAborted();
    if (!isAbsolute(path)) throw new TypeError("A local path must be absolute");
    const resolved = await Deno.realPath(path);
    signal.throwIfAborted();
    return { path: resolved };
  };
  return {
    local,
    shared(_input, { signal }) {
      signal.throwIfAborted();
      return Promise.resolve({});
    },
    async ignored({ path, entries }, call) {
      const resolved = await local({ path }, call);
      const ignored = await ignoredFiles(resolved.path, entries, call.signal);
      call.signal.throwIfAborted();
      return { ignored: [...ignored] };
    },
  };
}
