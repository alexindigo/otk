// SPDX-License-Identifier: LGPL-3.0-only
import type { Context, Registration } from "@otk/contract";
import { OpencodeV2ServerAdapter } from "./adapter.ts";

type Dependencies = ConstructorParameters<typeof OpencodeV2ServerAdapter>;
type V2Registration = Omit<Registration, "create"> & {
  create(context: Context): OpencodeV2ServerAdapter;
};
type NativeSettings = Omit<
  Dependencies[0],
  "report" | "admission" | "storage" | "catalogSnapshots"
>;

/** Bind the managed service and its existing A10 worker to one registration.
 * Neither construction nor registration starts the native lifetime. */
export function registration(
  settings: NativeSettings,
  initial?: Dependencies[1],
  diagnostic?: Dependencies[2],
  fetcher?: Dependencies[3],
  reads?: Dependencies[4],
  dispatch?: Dependencies[5],
  phase?: Dependencies[6],
): V2Registration {
  return {
    core: 1,
    kind: "opencode-v2-server",
    displayName: "OpenCode",
    sessionCodes: { mint: "opcv2", accept: ["opcv2"] },
    create(context: Context): OpencodeV2ServerAdapter {
      return new OpencodeV2ServerAdapter(
        {
          ...settings,
          report: context.report,
          admission: context.admission,
          get storage() {
            return context.storage;
          },
          get catalogSnapshots() {
            return context.catalogSnapshots;
          },
        },
        initial,
        diagnostic,
        fetcher,
        reads,
        dispatch,
        phase,
      );
    },
  };
}
