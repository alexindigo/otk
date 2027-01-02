// SPDX-License-Identifier: LGPL-3.0-only
import {
  assertEquals,
  assertNotMatch,
  assertStringIncludes,
} from "@std/assert";
import { fromFileUrl, join } from "@std/path";

const read = (file: string) =>
  Deno.readTextFile(new URL(`../components/${file}`, import.meta.url));

Deno.test("Menu and Popover never discover, mutate, style or dismiss private buttons", async () => {
  const menu = await read("surface/Menu.tsx");
  assertNotMatch(
    menu,
    /querySelectorAll|setAttribute|\.tabIndex\s*=|\.textContent/,
  );
  assertStringIncludes(menu, "createMenuRegistry");
  assertStringIncludes(menu, "nextMenuTypeahead(rows, at, prefix)");
  assertNotMatch(await read("surface/Menu.css"), /\.otk-menu-items\s+button/);
  const popover = await read("surface/Popover.tsx");
  assertNotMatch(popover, /closest\(["']button["']\)|dismissOnAction/);
});

/** Real Solid rendering proves both private controls and isolated submenu ownership. */
Deno.test("registered Menu controls alone own roles, roving, typeahead and activation dismissal in Chromium", async () => {
  const root = fromFileUrl(new URL("../../../", import.meta.url));
  const temp = await Deno.makeTempDir({ prefix: "menu-encapsulation-" });
  let server: Deno.HttpServer | undefined;
  try {
    await Deno.writeTextFile(
      join(temp, "index.html"),
      '<div id="app"></div><script type="module" src="./fixture.tsx"></script>',
    );
    await Deno.writeTextFile(join(temp, "fixture.tsx"), menuFixture(root));
    await Deno.writeTextFile(
      join(temp, "vite.config.ts"),
      `import config from ${JSON.stringify(join(root, "web/vite.config.ts"))};
export default { ...config, root: ${
        JSON.stringify(temp)
      }, build: { outDir: "dist", minify: false } };`,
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
    }).output();
    assertEquals(build.code, 0, new TextDecoder().decode(build.stderr));
    server = Deno.serve(
      { hostname: "127.0.0.1", port: 0, onListen() {} },
      async (request) => {
        const path = new URL(request.url).pathname;
        const file = join(temp, "dist", path === "/" ? "index.html" : path);
        const type = file.endsWith(".js")
          ? "text/javascript"
          : file.endsWith(".css")
          ? "text/css"
          : "text/html";
        try {
          return new Response(await Deno.readFile(file), {
            headers: { "content-type": type },
          });
        } catch {
          return new Response("", { status: 404 });
        }
      },
    );
    const proof = await new Deno.Command("node", {
      cwd: join(root, "tests/browser"),
      args: [
        "--input-type=module",
        "-e",
        browserProof(),
        `http://127.0.0.1:${(server.addr as Deno.NetAddr).port}`,
      ],
    }).output();
    console.log(new TextDecoder().decode(proof.stdout));
    assertEquals(proof.code, 0, new TextDecoder().decode(proof.stderr));
  } finally {
    await server?.shutdown();
    await Deno.remove(temp, { recursive: true });
  }
});

function menuFixture(root: string): string {
  return `
import { createSignal } from "solid-js";
import { render } from "@solidjs/web";
import Menu from ${
    JSON.stringify(join(root, "packages/ui/components/surface/Menu.tsx"))
  };
import MenuItem from ${
    JSON.stringify(join(root, "packages/ui/components/surface/MenuItem.tsx"))
  };
import { useMenuItem } from ${
    JSON.stringify(
      join(root, "packages/ui/components/surface/menu-registry.ts"),
    )
  };
import { CommandProvider } from ${
    JSON.stringify(join(root, "packages/ui/keyboard/context.tsx"))
  };
import { CommandHub } from "@otk/client";

function Item(props) {
  const binding = useMenuItem({ label: () => props.label, available: () => !props.disabled });
  return <button id={props.id} role={binding?.role} ref={binding?.ref}
    tabindex={binding?.tabIndex()} class={binding?.class} disabled={props.disabled}
    onClick={event => { window.hits.push([props.label, event.altKey]); binding?.onActivate(event); }}>
    <span>{props.text ?? props.label}</span>
  </button>;
}
window.hits = [];
const [available, setAvailable] = createSignal(true);
window.hideAlpha = () => setAvailable(false);
render(() => <CommandProvider commands={new CommandHub()}>
  <Menu label="Root" trigger="Root" optionActivation={() => true}>
    <Item id="alpha" label="Alpha" text="Decorative text" disabled={!available()} />
    <button id="private" style={{"text-align": "right"}}>Private Alpha</button>
    <Item id="beta" label="Beta" />
    <MenuItem kind="plain" label="Execute row" action={{
      availability: () => ({ available: true }), subscribe: () => () => {},
      run: () => { window.hits.push(["Action row"]); return Promise.resolve({kind:"shown"}); }
    }}/>
    <Menu label="Submenu" trigger="Submenu">
      <Item id="child" label="Child" />
      <button id="child-private">Private child</button>
    </Menu>
  </Menu>
  <Menu label="Retained" trigger="Retained" dismissOnAction={false}>
    <Item id="retained" label="Keep open" />
  </Menu>
  <Item id="outside" label="Outside" />
</CommandProvider>, document.getElementById("app"));
`;
}

function browserProof(): string {
  return `
import { chromium } from "@playwright/test";
import assert from "node:assert/strict";
const browser = await chromium.launch({headless:true});
try {
  const page = await browser.newPage();
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.goto(process.argv[1]);
  const root = page.getByRole("menu", {name:"Root", exact:true});
  const open = async () => {
    await page.getByRole("button", {name:"Root", exact:true}).focus();
    await page.keyboard.press("Enter");
    await root.waitFor({state:"visible"});
  };
  await open();
  const alpha = page.locator("#alpha"), beta = page.locator("#beta"), privateButton = page.locator("#private");
  assert.equal(await alpha.getAttribute("role"), "menuitem");
  assert.equal(await alpha.getAttribute("tabindex"), "0");
  assert.equal(await beta.getAttribute("tabindex"), "-1");
  assert.equal(await privateButton.getAttribute("role"), null);
  assert.equal(await privateButton.getAttribute("tabindex"), null);
  assert.equal(await privateButton.evaluate(el => el.classList.contains("otk-menu-item")), false);
  assert.equal(await privateButton.evaluate(el => getComputedStyle(el).textAlign), "right");
  await page.keyboard.press("ArrowDown");
  assert.equal(await beta.evaluate(el => el === document.activeElement), true);
  await page.keyboard.press("Home");
  assert.equal(await alpha.evaluate(el => el === document.activeElement), true);
  await page.keyboard.press("b");
  assert.equal(await beta.evaluate(el => el === document.activeElement), true);
  await page.keyboard.press("a");
  await page.keyboard.press("Home");
  await page.keyboard.press("End");
  assert.equal(await page.getByRole("menuitem", {name:"Submenu", exact:true}).evaluate(el => el === document.activeElement), true);
  await privateButton.click();
  assert.equal(await root.isVisible(), true);
  await page.keyboard.press("ArrowDown");
  assert.equal(await privateButton.evaluate(el => el === document.activeElement), true);
  await page.keyboard.press("Escape");
  await open();
  await beta.focus();
  await page.keyboard.press("a");
  assert.equal(await alpha.evaluate(el => el === document.activeElement), true);
  await page.evaluate(() => window.hideAlpha());
  await page.waitForFunction(() => document.getElementById("beta").tabIndex === 0);
  await page.getByRole("menuitem", {name:"Submenu", exact:true}).click();
  const sub = page.getByRole("menu", {name:"Submenu", exact:true});
  await sub.waitFor({state:"visible"});
  assert.equal(await root.isVisible(), true);
  await page.locator("#child-private").click();
  assert.equal(await sub.isVisible(), true);
  assert.equal(await root.isVisible(), true);
  await page.locator("#child").focus();
  await page.keyboard.press("ArrowDown");
  assert.equal(await page.locator("#child").evaluate(el => el === document.activeElement), true);
  await page.keyboard.press("Enter");
  assert.equal(await sub.isVisible(), false);
  assert.equal(await root.isVisible(), false);
  await open();
  await root.getByRole("menuitem", {name:"Execute row", exact:true}).click();
  assert.equal(await root.isVisible(), false);
  await open();
  await beta.focus();
  await page.keyboard.press("Alt+Enter");
  assert.deepEqual(await page.evaluate(() => window.hits.at(-1)), ["Beta", true]);
  assert.equal(await root.isVisible(), false);
  await page.getByRole("button", {name:"Retained", exact:true}).click();
  await page.locator("#retained").click();
  assert.equal(await page.getByRole("menu", {name:"Retained"}).isVisible(), true);
  assert.equal(await page.locator("#outside").getAttribute("role"), null);
  assert.equal(await page.locator("#outside").getAttribute("class"), null);
  assert.equal(await page.locator("#outside").getAttribute("tabindex"), null);
  assert.deepEqual(errors, []);
  console.log("Menu DOM proof: private controls, nested registry, labels, roving and dismissal verified");
} finally {
  await browser.close();
}
`;
}
