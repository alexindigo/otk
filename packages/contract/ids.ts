// SPDX-License-Identifier: LGPL-3.0-only
declare const sessionID: unique symbol;
declare const instanceID: unique symbol;

/** Draft 9 A11: `<code>-<native>`, with no instance part. */
export type SessionID = string & { readonly [sessionID]: true };

/** Draft 9 A11: the `<code>-` regex fragment also used by the wire qualifier. */
export const sessionIDQualifier: string = String.raw`[a-z]{3}v[0-9]+-`;

/** Draft 9 A2 and A11: the code to mint, and the codes this registration accepts.
 * @implementedBy adapter
 */
export interface SessionCodes {
  mint: string;
  accept: readonly string[];
}

/** Draft 9 A11 and C4: opaque identity recorded per place and slot. */
export type InstanceID = string & { readonly [instanceID]: true };
