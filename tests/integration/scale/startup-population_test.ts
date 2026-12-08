// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";
import { join } from "@std/path";
import { Finishes, SessionOwners } from "@otk/store";
import { start } from "../../../main.ts";
import { cfg } from "../../support/config.ts";
import { FakeLlm } from "../../support/fake-llm.ts";
import { nativeVersion } from "../../support/native.ts";
import { useNativeDiscovery } from "../../support/native-testing.ts";
import { test } from "../../support/resources.ts";
import { V2SessionScale } from "../../support/v2-session-scale.ts";
import { WsClient } from "../../support/ws-client.ts";

if (nativeVersion === "2.2.6") {
  test("health answers between V2 startup packets over 4,601 sessions, cold and warm", async () => {
    const fixture = await V2SessionScale.loadPopulation(
      new FakeLlm(),
      4600,
      12,
    );
    await useNativeDiscovery(fixture);
    const settings = cfg();
    settings.auth.type = "none";
    settings.harness = {
      ...settings.harness,
      type: fixture.kind,
      db: fixture.db,
    };
    settings.state.path = join(fixture.root, "otk");
    const reserve = Deno.listen({ hostname: "127.0.0.1", port: 0 });
    settings.server.port = reserve.addr.port;
    reserve.close();
    const url = `http://127.0.0.1:${settings.server.port}`;
    const claim = SessionOwners.prototype.claim;
    const finish = Finishes.prototype.observe;
    let claims = 0, finishes = 0;
    SessionOwners.prototype.claim = function (...args) {
      claims++;
      return claim.apply(this, args);
    };
    Finishes.prototype.observe = function (...args) {
      finishes++;
      return finish.apply(this, args);
    };
    try {
      for (const phase of ["cold", "warm"]) {
        claims = finishes = 0;
        let packets = 0,
          began = 0,
          atHealth = 0,
          beganAtHealth = 0,
          atWelcome = 0;
        const later = new Map<number, Promise<number>>();
        const first = Promise.withResolvers<void>();
        const listening = Promise.withResolvers<void>();
        const history = Promise.withResolvers<void>();
        const app = start(
          settings,
          {
            section(name) {
              if (name === "index:startup-packet-start") began++;
              if (name !== "index:startup-packet") return;
              packets++;
              if (packets === 1) first.resolve();
              if (![2, 8, 32, 64].includes(packets)) return;
              // Issue from the client after publication, without pausing the server.
              const answer = Promise.resolve().then(async () => {
                const response = await fetch(url + "/api/health");
                assert(response.ok);
                assert((await response.json()).ok);
                return began;
              });
              void answer.catch(() => {});
              later.set(packets, answer);
            },
          },
          undefined,
          () => {},
          (name) => {
            if (name === "routes-listening") listening.resolve();
            if (name === "history-complete") history.resolve();
          },
        );
        let client: WsClient | undefined;
        try {
          await Promise.race([listening.promise, app]);
          client = new WsClient(url);
          const welcomed = client.connect().then(() => {
            atWelcome = packets;
          });
          void welcomed.catch(() => {});
          // Startup can now resolve before history starts. A startup error
          // still fails the test, but success cannot trigger the probe.
          await Promise.race([first.promise, app.then(() => first.promise)]);
          assertEquals(packets, 1, "health must be issued after packet one");
          const served = fetch(url + "/api/health").then(async (response) => {
            assert(response.ok);
            assert((await response.json()).ok);
            atHealth = packets;
            beganAtHealth = began;
          });
          await Promise.all([served, welcomed]);
          const running = await app;
          await history.promise;
          assert(packets > 1);
          assertEquals(
            atHealth,
            1,
            JSON.stringify({ phase, atHealth, packets }),
          );
          assertEquals(
            beganAtHealth,
            1,
            JSON.stringify({ phase, beganAtHealth }),
          );
          for (const [issued, answer] of later) {
            const answered = await answer;
            assertEquals(
              answered,
              issued,
              JSON.stringify({ phase, issued, answered }),
            );
          }
          assertEquals(later.size, 4);
          assert(
            atWelcome < packets,
            JSON.stringify({ phase, atWelcome, packets }),
          );
          if (phase === "cold") {
            assert(claims > 0);
            assert(finishes > 0);
          } else assertEquals({ claims, finishes }, { claims: 0, finishes: 0 });
          console.info(
            JSON.stringify({
              phase,
              packets,
              atHealth,
              atWelcome,
              claims,
              finishes,
            }),
          );
          assert(running.index.snapshotEntries().length >= 4601);
        } finally {
          await client?.close();
          await (await app).stop();
        }
      }
    } finally {
      SessionOwners.prototype.claim = claim;
      Finishes.prototype.observe = finish;
    }
  });
}
