// SPDX-License-Identifier: LGPL-3.0-only
/** Plain public package consumer: no application/store/HTTP composition. */
import { hostedRegistration } from "../support/hosted-registration.ts";
import {
  OpencodeV1Adapter,
  type OpencodeV1AdapterConfig,
  registration,
} from "@otk/harness-opencode-v1";
export function catalogConsumer(
  config: Omit<OpencodeV1AdapterConfig, "report" | "context" | "admission">,
  fetcher = fetch,
  reader?: Parameters<typeof registration>[2],
) {
  let native!: OpencodeV1Adapter;
  const hosted = hostedRegistration({
    ...registration(config, fetcher, reader),
    create(context) {
      native = new OpencodeV1Adapter(
        { ...config, context, report: context.report },
        undefined,
        fetcher,
        reader,
      );
      return native.contract();
    },
  }, config.messages);
  return Object.assign(hosted, { catalogs: native.catalogs });
}
