// SPDX-License-Identifier: LGPL-3.0-only
import type { Adapter, Context, Registration } from "@otk/contract";
import { OpencodeV1Adapter } from "./adapter.ts";

type Dependencies = ConstructorParameters<typeof OpencodeV1Adapter>;
type V1Registration = Omit<Registration, "create"> & {
  create(context: Context): Adapter;
};
type ObserveDeletion = (id: string, deleted: boolean) => void;

export function registration(
  settings: Omit<Dependencies[0], "report" | "context" | "admission">,
  fetcher?: Dependencies[2],
  nativeReader?: Dependencies[3],
  diagnostic?: Dependencies[4],
  bindDeletion?: (observe: ObserveDeletion) => void,
): V1Registration {
  return {
    core: 1,
    kind: "opencode-v1",
    displayName: "OpenCode",
    sessionCodes: { mint: "opcv1", accept: ["opcv1"] },
    reader: "opencode-v1",
    create(context: Context): Adapter {
      const backend = new OpencodeV1Adapter(
        {
          ...settings,
          report: context.report,
          admission: context.admission,
          context,
        },
        undefined,
        fetcher,
        nativeReader,
        diagnostic,
      );
      bindDeletion?.(function observeNativeDeletion(id, deleted) {
        if (deleted) backend.retireSession(id);
        else backend.restoreSession(id);
      });
      return backend.contract();
    },
  };
}
