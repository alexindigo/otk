// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { fromFileUrl, join } from "@std/path";

/** Compile the real Solid components, then observe their DOM in the installed Chromium. */
Deno.test("Link, LinkActions, FormField, and Blocks enforce external link admission in Chromium DOM", async () => {
  const root = fromFileUrl(new URL("../../../", import.meta.url));
  const temp = await Deno.makeTempDir({ prefix: "external-links-ui-" });
  let server: Deno.HttpServer | undefined;
  try {
    await Deno.writeTextFile(
      join(temp, "index.html"),
      '<div id="app"></div><script type="module" src="./fixture.tsx"></script>',
    );
    await Deno.writeTextFile(join(temp, "fixture.tsx"), uiFixture(root));
    await Deno.writeTextFile(
      join(temp, "vite.config.ts"),
      `
      import config from ${JSON.stringify(join(root, "web/vite.config.ts"))};
      export default { ...config, root: ${
        JSON.stringify(temp)
      }, build: { outDir: "dist", minify: false } };
    `,
    );
    const build = await new Deno.Command(Deno.execPath(), {
      cwd: root,
      args: [
        "run",
        "-A",
        "npm:vite@8.2.0",
        "build",
        "--config",
        join(temp, "vite.config.ts"),
      ],
      stdout: "piped",
      stderr: "piped",
    }).output();
    assertEquals(build.code, 0, new TextDecoder().decode(build.stderr));
    server = Deno.serve(
      { hostname: "127.0.0.1", port: 0, onListen() {} },
      async (request) => {
        const pathname = new URL(request.url).pathname;
        const path = join(
          temp,
          "dist",
          pathname === "/" ? "index.html" : pathname,
        );
        const type = path.endsWith(".js")
          ? "text/javascript"
          : path.endsWith(".css")
          ? "text/css"
          : "text/html";
        try {
          return new Response(await Deno.readFile(path), {
            headers: { "content-type": type },
          });
        } catch {
          return new Response("", { status: 404 });
        }
      },
    );
    const browser = await new Deno.Command("node", {
      cwd: join(root, "tests/browser"),
      args: [
        "--input-type=module",
        "-e",
        browserProof(),
        `http://127.0.0.1:${(server.addr as Deno.NetAddr).port}`,
      ],
      stdout: "piped",
      stderr: "piped",
    }).output();
    console.log(new TextDecoder().decode(browser.stdout));
    assertEquals(browser.code, 0, new TextDecoder().decode(browser.stderr));
  } finally {
    await server?.shutdown();
    await Deno.remove(temp, { recursive: true });
  }
});

function uiFixture(root: string): string {
  return `
import { flush } from "solid-js";
import { render } from "@solidjs/web";
import { CommandHub } from "@otk/client";
import { CommandProvider } from ${
    JSON.stringify(join(root, "packages/ui/keyboard/context.tsx"))
  };
import Link from ${
    JSON.stringify(join(root, "packages/ui/components/Link.tsx"))
  };
import LinkActions from ${
    JSON.stringify(join(root, "packages/ui/components/LinkActions.tsx"))
  };
import FormField from ${
    JSON.stringify(join(root, "packages/ui/components/FormField.tsx"))
  };
import Blocks from ${
    JSON.stringify(join(root, "packages/ui/components/Blocks.tsx"))
  };

const app = document.querySelector("#app");
let dispose;
function mount(view) {
  dispose?.();
  app.textContent = "";
  const commands = new CommandHub();
  dispose = render(() => (
    <CommandProvider commands={commands}>
      {view()}
    </CommandProvider>
  ), app);
  flush();
}

window.proof = {
  mountLink(href, newTab, text) {
    mount(() => (
      <Link href={href} newTab={newTab} description="Test link">
        {text}
      </Link>
    ));
  },
  mountLinkActions(href) {
    mount(() => (
      <LinkActions
        href={href}
        targetLabel="Test target"
        description="Open test link in a new tab."
      />
    ));
  },
  mountExternalField(url) {
    mount(() => (
      <FormField
        field={{ type: "external", key: "step", url }}
        draft={{}}
        onValue={() => {}}
        onText={() => {}}
        onChoice={() => {}}
        onCustomText={() => {}}
        onAddCustom={() => {}}
      />
    ));
  },
  mountBlocks(links) {
    const inline = links.flatMap(([label, href], index) => [
      ...(index > 0 ? [{ i: "text", text: " " }] : []),
      { i: "link", href, inline: [{ i: "text", text: label }] },
    ]);
    mount(() => (
      <Blocks blocks={[{ b: "paragraph", inline }]} />
    ));
  },
};
`;
}

function browserProof(): string {
  return `
import { chromium } from "@playwright/test";
import assert from "node:assert/strict";

const browser = await chromium.launch({ headless: true });
try {
  const page = await browser.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(process.argv[1]);
  await page.waitForFunction(() => !!window.proof);

  const summary = await page.evaluate(() => {
    const app = document.querySelector("#app");
    const assert = (ok, message) => { if (!ok) throw new Error(message); };

    // 1. <Link>
    const badNewTab = [
      "https:///foo",
      "http://\\\\foo",
      "http:foo",
      "/weird-path",
      "#ja",
      "mailto:?subject=hi",
      "mailto:alice@example.test#",
    ];
    for (const href of badNewTab) {
      window.proof.mountLink(href, true, "Label " + href);
      assert(app.querySelectorAll("a").length === 0, "Link rendered <a> for " + href);
      assert(app.textContent === "Label " + href, "Link dropped text for " + href);
    }

    for (const href of ["https://example.test/docs", "mailto:alice@example.test"]) {
      window.proof.mountLink(href, true, "Valid");
      const a = app.querySelector("a");
      assert(!!a, "Link missing <a> for " + href);
      assert(a.getAttribute("href") === href, "Link href mismatch for " + href);
      assert(a.getAttribute("target") === "_blank", "Link target mismatch for " + href);
      assert(a.getAttribute("rel") === "noopener noreferrer", "Link rel mismatch for " + href);
    }

    window.proof.mountLink("#session/local/s1", false, "Jump");
    const samePage = app.querySelector("a");
    assert(!!samePage, "Same-page hash Link missing <a>");
    assert(samePage.getAttribute("href") === "#session/local/s1", "Same-page href mismatch");
    assert(samePage.getAttribute("target") === null, "Same-page Link unexpectedly set target");

    // 2. <LinkActions>
    for (const href of ["https:///foo", "http://\\\\foo", "http:foo"]) {
      window.proof.mountLinkActions(href);
      assert(app.querySelectorAll("a").length === 0, "LinkActions rendered <a> for " + href);
      assert(app.querySelectorAll("button").length === 0, "LinkActions rendered Copy button for " + href);
    }
    window.proof.mountLinkActions("https://example.test/auth");
    assert(app.querySelectorAll("a").length === 1, "Valid LinkActions missing <a>");
    assert(app.querySelectorAll("button").length === 1, "Valid LinkActions missing Copy button");

    // 3. <FormField type="external">
    for (const url of ["https:///foo", "http://\\\\foo", "http:foo"]) {
      window.proof.mountExternalField(url);
      assert(app.querySelectorAll("a").length === 0, "FormField rendered <a> for " + url);
      assert(
        app.textContent.includes("This external address cannot be opened safely."),
        "FormField missing unsafe fallback for " + url,
      );
    }
    window.proof.mountExternalField("https://example.test/step");
    assert(app.querySelectorAll("a").length === 1, "Valid FormField missing LinkActions <a>");
    assert(
      !app.textContent.includes("This external address cannot be opened safely."),
      "Valid FormField showed unsafe fallback",
    );

    // 4. <Blocks>
    window.proof.mountBlocks([
      ["Triple", "https:///foo"],
      ["Backslash", "http://\\\\foo"],
      ["MissingSlashes", "http:foo"],
      ["WeirdDest", "weird-dest"],
      ["BareHash", "#ja"],
      ["BareQuery", "?lang=ja"],
      ["ProtoRel", "//example.test/x"],
      ["JsLink", "javascript:alert(1)"],
      ["HashMail", "mailto:alice@example.test#"],
    ]);
    assert(app.querySelectorAll("a").length === 0, "Blocks rendered <a> for invalid links");
    for (const label of ["Triple", "Backslash", "MissingSlashes", "WeirdDest", "BareHash", "BareQuery", "ProtoRel", "JsLink", "HashMail"]) {
      assert(app.textContent.includes(label), "Blocks dropped text for " + label);
    }

    window.proof.mountBlocks([
      ["Docs", "https://example.test/docs#ja"],
      ["Mail", "mailto:alice@example.test"],
    ]);
    const validAnchors = [...app.querySelectorAll("a.otk-prose-link")];
    assert(validAnchors.length === 2, "Blocks did not render both valid links");
    assert(validAnchors[0].getAttribute("href") === "https://example.test/docs#ja", "Docs href mismatch");
    assert(validAnchors[1].getAttribute("href") === "mailto:alice@example.test", "Mail href mismatch");
    for (const a of validAnchors) {
      assert(a.getAttribute("target") === "_blank", "Blocks link missing target=_blank");
      assert(a.getAttribute("rel") === "noopener noreferrer", "Blocks link missing rel");
    }

    return { link: true, linkActions: true, formField: true, blocks: true };
  });

  assert.deepEqual(errors, []);
  console.log(JSON.stringify({ ...summary, browserErrors: errors.length }));
} finally {
  await browser.close();
}
`;
}
