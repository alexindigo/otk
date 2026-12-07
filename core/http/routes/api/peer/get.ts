// SPDX-License-Identifier: LGPL-3.0-only
import type { Handler } from "@pathfinder/pathfinder";
import "../../../app.ts";

const handler: Handler = (request, { app }) =>
  app.peerTransport?.upgrade(request._raw) ??
    new Response(null, { status: 404 });
export default handler;
