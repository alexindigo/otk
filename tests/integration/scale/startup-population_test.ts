// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";
import { join } from "@std/path";
import { start } from "../../../main.ts";
import { cfg } from "../../support/config.ts";
import { FakeLlm } from "../../support/fake-llm.ts";
import { nativeVersion } from "../../support/native.ts";
import { useNativeDiscovery } from "../../support/native-testing.ts";
import { test } from "../../support/resources.ts";
import { probeWarmHistory } from "../../support/startup-health.ts";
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
    for (const phase of ["cold", "warm"]) {
      let claims = 0, finishes = 0, commits = 0;
      let packets = 0,
        began = 0,
        atHealth = 0,
        beganAtHealth = 0,
        atWelcome = 0;
      const later = new Map<number, Promise<number>>();
      const first = Promise.withResolvers<void>();
      let beganAtFirst = 0;
      const listening = Promise.withResolvers<void>();
      const history = Promise.withResolvers<void>();
      let nativeReady = false, historyDone = false, warmSlices = 0;
      const app = start(
        settings,
        {
          section(name, _elapsed, fact) {
            if (name === "index:history-slice-start") began++;
            if (
              nativeReady && !historyDone &&
              (name === "index:history-slice-start" ||
                name === "index:seed-prepare-start" ||
                name === "index:seed-install-start")
            ) warmSlices++;
            if (name === "index:history-worker-commit") commits++;
            if (name !== "index:history-slice-end" || !fact) return;
            claims += fact.claimedOwners ?? 0;
            finishes += fact.observedFinishes ?? 0;
            if (!fact.rows) return; // Assembly and vetoed packets do not publish.
            packets++;
            if (packets === 1) {
              beganAtFirst = began;
              first.resolve();
            }
            if (phase !== "cold" || ![2, 8, 32, 64].includes(packets)) return;
            // Issue from the client after publication, without pausing the server.
            const issuedAt = began;
            const answer = Promise.resolve().then(async () => {
              const response = await fetch(url + "/api/health");
              assert(response.ok);
              assert((await response.json()).ok);
              return began - issuedAt;
            });
            void answer.catch(() => {});
            later.set(packets, answer);
          },
        },
        undefined,
        () => {},
        (name) => {
          if (name === "routes-listening") listening.resolve();
          if (name === "native-ready") nativeReady = true;
          if (name === "history-complete") {
            historyDone = true;
            history.resolve();
          }
        },
      );
      let client: WsClient | undefined;
      const stopProbe = new AbortController();
      let warmProbe: ReturnType<typeof probeWarmHistory> | undefined;
      try {
        await Promise.race([listening.promise, app]);
        if (phase === "warm") {
          warmProbe = probeWarmHistory({
            async probe(signal) {
              const response = await fetch(url + "/api/health", { signal });
              assert(response.ok);
              assert((await response.json()).ok);
            },
            slices: () => warmSlices,
            done: () => historyDone,
            signal: stopProbe.signal,
          });
          // The client may still be connecting when the first probe completes.
          void warmProbe.catch(() => {});
        }
        client = new WsClient(url);
        const welcomed = client.connect().then(() => {
          atWelcome = packets;
        });
        void welcomed.catch(() => {});
        if (warmProbe) {
          const [running, probes] = await Promise.all([
            app,
            warmProbe,
            welcomed,
          ]);
          assert(nativeReady, "warm restart did not reach native readiness");
          assert(historyDone, "warm history did not settle");
          assertEquals({ claims, finishes, commits }, {
            claims: 0,
            finishes: 0,
            commits: 0,
          });
          console.info(
            JSON.stringify({
              phase,
              packets,
              atWelcome,
              claims,
              finishes,
              commits,
              warmSlices,
              indexed: running.index.snapshotEntries().length,
              ...probes,
            }),
          );
          continue;
        }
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
        assert(
          atHealth <= 2,
          JSON.stringify({ phase, atHealth, packets }),
        );
        assert(
          beganAtHealth <= beganAtFirst + 1,
          JSON.stringify({ phase, beganAtFirst, beganAtHealth }),
        );
        for (const [issued, answer] of later) {
          const answered = await answer;
          assert(
            answered <= 1,
            JSON.stringify({ phase, issued, answered }),
          );
        }
        assertEquals(later.size, 4);
        assert(
          atWelcome < packets,
          JSON.stringify({ phase, atWelcome, packets }),
        );
        assert(claims > 0);
        assert(finishes > 0);
        assert(commits > 0);
        console.info(
          JSON.stringify({
            phase,
            packets,
            atHealth,
            atWelcome,
            claims,
            finishes,
            commits,
          }),
        );
        assert(running.index.snapshotEntries().length >= 4601);
      } finally {
        stopProbe.abort();
        await warmProbe?.catch(() => {});
        await client?.close();
        await (await app).stop();
      }
    }
  });
}
