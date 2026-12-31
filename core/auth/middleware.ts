// SPDX-License-Identifier: LGPL-3.0-only
import { HttpError, type Middleware } from "@pathfinder/pathfinder";
import type { ServiceConfig } from "../config/schema.ts";
import type {} from "../http/app.ts";
import { peerWebSocketPath } from "../peers/websocket.ts";
export function allowedOrigin(
  req: Request,
  cfg: Pick<ServiceConfig, "server">,
): boolean {
  const origin = req.headers.get("origin");
  return origin !== null && origin !== "null" &&
    (origin === new URL(req.url).origin || cfg.server.origins.includes(origin));
}
const publicPaths = new Set([
  "/api/health",
  "/api/setup",
  "/api/login",
  "/api/session",
  "/api/request-events",
]);
const middleware: Middleware = async (request, { app }) => {
  // Peer protocol admission is separate. It cannot reach browser RPCs.
  if (request.path === peerWebSocketPath && request.method === "GET") return;
  // This route independently admits only scoped read-only view capabilities.
  if (
    request.method === "GET" &&
    request.path.startsWith("/api/local-file-view/") &&
    !request.headers.has("upgrade")
  ) return;
  // Discovery is public metadata, never a credential-bearing bootstrap call.
  // Keep its CORS separate so even a refused Origin can read the diagnosis.
  if (
    request.path === "/api/discovery" &&
    (request.method === "GET" || request.method === "OPTIONS")
  ) {
    if (request.method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: {
          "Access-Control-Allow-Origin": "*",
          "Access-Control-Allow-Methods": "GET, OPTIONS",
        },
      });
    }
    return (response) => {
      response.headers.set("Access-Control-Allow-Origin", "*");
    };
  }
  const upgrade = request.headers.get("upgrade")?.split(",").some((token) =>
    token.trim().toLowerCase() === "websocket"
  );
  if (
    !allowedOrigin(request._raw, app.cfg) &&
    (request.method !== "GET" || upgrade)
  ) throw new HttpError(403, { code: "origin", message: "Origin not allowed" });
  if (request.method === "OPTIONS") {
    const origin = request.headers.get("origin")!;
    return new Response(null, {
      status: 204,
      headers: {
        "Access-Control-Allow-Origin": origin,
        "Access-Control-Allow-Credentials": "true",
        "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
        "Access-Control-Allow-Headers":
          "Content-Type, X-OTK-Request, X-OTK-Receipt",
        "Vary": "Origin",
      },
    });
  }
  if (!publicPaths.has(request.path)) {
    if (app.auth.setupRequired) {
      throw new HttpError(503, { code: "setup_required" });
    }
    if (!await app.auth.authenticated(request._raw)) {
      throw new HttpError(401, { code: "unauthenticated" });
    }
  }
  const origin = request.headers.get("origin");
  return (response) => {
    if (origin && app.cfg.server.origins.includes(origin)) {
      response.headers.set("Access-Control-Allow-Origin", origin);
      response.headers.set("Access-Control-Allow-Credentials", "true");
      response.headers.append("Vary", "Origin");
    }
  };
};
export default middleware;
