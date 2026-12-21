// SPDX-License-Identifier: LGPL-3.0-only
import type { Handler } from "@pathfinder/pathfinder";
import "../../../app.ts";
const handler: Handler = (request, { app }) => {
  // Browser networking answers control pings even when the renderer sleeps.
  // Old clients retain the application deadline and JSON pong contract.
  const idleTimeout = app.connections.requests.policy.silencems / 1000;
  const upgrade = request.upgrade({}, { idleTimeout });
  upgrade.socket.then((socket) => app.connections.accept(socket, true));
  return upgrade.response;
};
export default handler;
