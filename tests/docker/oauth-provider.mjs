// SPDX-License-Identifier: LGPL-3.0-only
// OpenCode V2's Promise Plugin.define returns this public plugin shape unchanged.
import { createServer } from "node:http";
import { lookup } from "node:dns/promises";
import assert from "node:assert/strict";

async function callbackHost(host) {
  if (host === "127.0.0.1") return host;
  const { address } = await lookup(host, { family: 6 });
  assert.equal(address, "::1");
  return address;
}

export default {
  id: "otk-fixture-auth",
  async setup(ctx) {
    const { origin, port, listenHost, redirectHost } = ctx.options;
    let listener;
    const credential = (methodID) => ({
      type: "oauth",
      methodID,
      access: "fixture-access",
      refresh: "fixture-refresh",
      expires: Date.now() + 60_000,
    });
    await ctx.integration.transform((editor) => {
      const integrationID = "otk-fixture";
      editor.update("otk-fixture-mcp", (value) => {
        value.name = "Fixture Workspace";
      });
      editor.method.update({
        integrationID: "otk-fixture-mcp",
        method: { type: "key", label: "API key" },
      });
      editor.update(integrationID, (value) => {
        value.name = "Fixture Cloud";
      });
      editor.method.update({
        integrationID,
        method: { type: "key", label: "API key" },
      });
      editor.method.update({
        integrationID,
        method: { type: "oauth", id: "browser", label: "Browser sign-in" },
        async authorize() {
          listener?.closeAllConnections();
          listener?.close();
          let finish;
          const callback = new Promise((resolve) => {
            finish = resolve;
          });
          const server = createServer((request, response) => {
            if (request.url !== "/callback?code=fixture") {
              response.writeHead(404).end();
              return;
            }
            response.setHeader("Connection", "close");
            response.end("Fixture sign-in accepted", () => {
              server.close();
              finish(credential("browser"));
            });
          });
          listener = server;
          const host = await callbackHost(listenHost);
          await new Promise((resolve, reject) => {
            server.once("error", reject);
            server.listen({ port, host, ipv6Only: host === "::1" }, resolve);
          });
          assert.equal(server.address().address, host);
          const url = new URL("/authorize", origin);
          url.searchParams.set(
            "redirect_uri",
            `http://${redirectHost}:${port}/callback`,
          );
          return {
            url: url.href,
            mode: "auto",
            callback,
            expiresAt: Date.now() + 30_000,
            instructions: "Open the sign-in page to connect Fixture Cloud.",
          };
        },
      });
      editor.method.update({
        integrationID,
        method: { type: "oauth", id: "device", label: "Device code" },
        authorize() {
          return Promise.resolve({
            url: new URL("/device", origin).href,
            mode: "auto",
            callback: new Promise(() => {}),
            expiresAt: Date.now() + 30_000,
            instructions: "Enter code: DEMO-1234",
          });
        },
      });
    });
    return () => {
      listener?.closeAllConnections();
      listener?.close();
    };
  },
};
