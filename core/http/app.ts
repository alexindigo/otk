// SPDX-License-Identifier: LGPL-3.0-only
import type { AuthState } from "../auth/state.ts";
import type { ServiceConfig } from "../config/schema.ts";
import type { Connections } from "../ws/connections.ts";
import type { Harness } from "@otk/harness";
import type { BootstrapRequests } from "./bootstrap.ts";
import type { TerminalSockets } from "../terminals/mux.ts";
import type { InlineImages } from "../files/inline-images.ts";
import type { LocalFileHttp } from "../files/local-file-http.ts";
import type { PluginAssetsHttp } from "../plugins/assets.ts";
import type { PageSeed } from "./static.ts";
import type { WebSocketPeerTransport } from "../peers/websocket.ts";
declare module "@pathfinder/pathfinder" {
  interface App {
    cfg: ServiceConfig;
    auth: AuthState;
    bootstrap: BootstrapRequests;
    connections: Connections;
    backend: Harness;
    staticRoot: string;
    pageSeed?: PageSeed;
    build: string;
    instance: string;
    operationDiagnostic?(operation: string, id: string, cause: unknown): void;
    terminals?: TerminalSockets;
    inlineImages?: InlineImages;
    localFiles?: LocalFileHttp;
    pluginAssets?: PluginAssetsHttp;
    peerTransport?: WebSocketPeerTransport;
  }
}
