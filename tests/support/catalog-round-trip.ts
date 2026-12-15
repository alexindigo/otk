// SPDX-License-Identifier: LGPL-3.0-only
import { type ModelCatalog, modelCatalogCodec } from "@otk/protocol";

/** Send a native model catalog through the host wire codec. */
export function roundTripModelCatalog(catalog: ModelCatalog): ModelCatalog {
  const decoder = modelCatalogCodec.create();
  for (const chunk of modelCatalogCodec.chunks(catalog, 1)) {
    decoder.append(chunk);
  }
  return decoder.finish();
}
