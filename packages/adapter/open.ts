// SPDX-License-Identifier: LGPL-3.0-only
// Internal helpers for the contract's type text; not re-exported by mod.ts.

declare const openString: unique symbol;
/**
 * v3's open union `Known | (string & {})`: any string is accepted while the
 * known values stay visible to editors. Spelled without `{}`, which the
 * project lint bans.
 */
export type OpenString<Known extends string> =
  | Known
  | (string & { readonly [openString]?: never });

/** v3's `Readonly<Record<string, string | boolean>>` option values. */
export type OptionValues = Readonly<Record<string, string | boolean>>;

/** v3's `Readonly<Record<string, unknown>>` instance settings. */
export type AdapterSettings = Readonly<Record<string, unknown>>;
