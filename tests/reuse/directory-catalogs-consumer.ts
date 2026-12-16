// SPDX-License-Identifier: LGPL-3.0-only
/** Plain public package consumer: no application/store/HTTP composition. */
import { hostedRegistration } from "../support/hosted-registration.ts";
import type { Context } from "@otk/contract";
import {
  OpencodeV1Adapter,
  type OpencodeV1AdapterConfig,
  registration,
} from "@otk/harness-opencode-v1";
export function catalogConsumer(
  config: Omit<OpencodeV1AdapterConfig, "report" | "context">,
  fetcher = fetch,
  admission?: Context["admission"],
) {
  let native!: OpencodeV1Adapter;
  const hosted = hostedRegistration(
    {
      ...registration(config, fetcher),
      create(context) {
        native = new OpencodeV1Adapter(
          { ...config, context, report: context.report },
          fetcher,
        );
        return native;
      },
    },
    config.messages,
    undefined,
    undefined,
    undefined,
    admission,
  );
  return Object.assign(hosted, { catalogs: native.catalogs });
}
