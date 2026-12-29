// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { fromFileUrl, join } from "@std/path";

/** Compile the real Solid component, then observe its DOM in the installed Chromium. */
Deno.test("Blocks renders formatted live AST, retains settled DOM and geometry, and has no historical/reduced-motion typing", async () => {
  const root = fromFileUrl(new URL("../../../", import.meta.url));
  const temp = await Deno.makeTempDir({ prefix: "blocks-browser-" });
  let server: Deno.HttpServer | undefined;
  try {
    await Deno.writeTextFile(
      join(temp, "index.html"),
      '<div id="app"></div><script type="module" src="./fixture.tsx"></script>',
    );
    await Deno.writeTextFile(join(temp, "fixture.tsx"), blocksFixture(root));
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
        blocksBrowserProof(),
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

function blocksFixture(root: string): string {
  return `
import { createSignal, flush } from "solid-js";
import { render } from "@solidjs/web";
import Blocks from ${
    JSON.stringify(join(root, "packages/ui/components/Blocks.tsx"))
  };
import ${JSON.stringify(join(root, "packages/ui/theme.css"))};
const frames = new Map();
let id = 0, time = performance.now(), dispose;
window.requestAnimationFrame = callback => (frames.set(++id, callback), id);
window.cancelAnimationFrame = handle => frames.delete(handle);
const p = text => ({b:"paragraph",inline:[{i:"text",text}]});
const [value, setValue] = createSignal({blocks:[]});
const app = document.querySelector("#app");
function mount(input) {
  dispose?.();
  frames.clear();
  setValue(input);
  flush();
  dispose = render(() => <Blocks blocks={value().blocks} pending={value().pending}
    streaming={value().streaming} settledMarkdown />, app);
  flush();
}
function update(input) { setValue(input); flush(); }
function step() {
  time += 16;
  const callbacks = [...frames.values()];
  frames.clear();
  callbacks.forEach(callback => callback(time));
  flush();
}
window.proof = { mount, update, step, p, frames, flush };
`;
}

function blocksBrowserProof(): string {
  return `
import { chromium } from "@playwright/test";
import assert from "node:assert/strict";
const browser = await chromium.launch({headless:true});
try {
  const page = await browser.newPage();
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.goto(process.argv[1]);
  await page.waitForFunction(() => !!window.proof);
  const result = await page.evaluate(() => {
    const {mount, update, step, p, frames} = window.proof;
    const assert = (ok, message) => { if (!ok) throw new Error(message); };
    const heading = {b:"heading",level:2,inline:[{i:"text",text:"Heading"}]};
    const rich = {b:"paragraph",inline:[{i:"strong",inline:[{i:"text",text:"bold"}]},
      {i:"text",text:" and "},{i:"code",text:"inline"}]};
    const list = {b:"list",ordered:false,items:[{blocks:[p("item")]}]};
    const code = {b:"code",text:"const a = 1;",lang:"text"};
    const blocks = [heading, rich, list, code];
    mount({blocks,pending:{from:0,text:"## Heading\\n\\n**bold** and \`inline\`\\n\\n- item\\n\\n\`\`\`\\nconst a = 1;\\n\`\`\`"},streaming:true});
    assert(document.querySelector("h2")?.textContent === "Heading", "live heading was raw");
    assert(document.querySelector("strong")?.textContent === "bold", "live strong was raw");
    assert(document.querySelector("p code")?.textContent === "inline", "live inline code was raw");
    assert(document.querySelector("ul li")?.textContent === "item", "live list was raw");
    assert(document.querySelector('[data-code-kind="fence"]'), "live fence missing");
    assert(document.querySelector("[data-markdown-pending]").style.whiteSpace === "", "raw pre-wrap retained");
    // Fenced code borrows ScrollRegion's layout frames, not reveal frames.
    const mountedText = document.querySelector(".otk-text").textContent;
    for (let count = 0; frames.size && count < 10; count++) {
      step();
      assert(document.querySelector(".otk-text").textContent === mountedText, "cached text typed after mount");
    }
    assert(frames.size === 0, "cached mount left idle frames");
    assert(document.getAnimations().length === 0, "cached mount faded");
    const geometry = () => [...document.querySelectorAll(".otk-text > .otk-prose-block, .otk-prose-live-edge > .otk-prose-block")]
      .map(node => { const r = node.getBoundingClientRect(); return [r.x,r.y,r.width,r.height]; });
    const before = geometry();
    update({blocks,pending:{from:1,text:"**bold** and \`inline\`\\n\\n- item\\n\\n\`\`\`\\nconst a = 1;\\n\`\`\`"},streaming:true});
    assert(JSON.stringify(geometry()) === JSON.stringify(before), "settling heading changed geometry");
    const settledHeading = document.querySelector("h2");
    update({blocks,pending:{from:2,text:"- item\\n\\n\`\`\`\\nconst a = 1;\\n\`\`\`"},streaming:true});
    assert(document.querySelector("h2") === settledHeading, "settled prefix remounted");
    assert(JSON.stringify(geometry()) === JSON.stringify(before), "settling prose changed geometry");
    update({blocks,pending:{from:3,text:"\`\`\`\\nconst a = 1;\\n\`\`\`"},streaming:true});
    assert(JSON.stringify(geometry()) === JSON.stringify(before), "settling list changed geometry");
    update({blocks,streaming:false});
    assert(JSON.stringify(geometry()) === JSON.stringify(before), "terminal settlement changed geometry");
    for (let count = 0; frames.size && count < 10; count++) step();
    assert(frames.size === 0, "settlement left idle frames");
    const old = {blocks:[p("line one"),p("line two")],pending:{from:0,text:"line one\\n\\nline two"},streaming:true};
    mount(old);
    update({blocks:[old.blocks[0],p("line two " + "new ".repeat(100))],pending:{from:1,text:"line two " + "new ".repeat(100)},streaming:true});
    assert(document.querySelector("[data-markdown-pending]").textContent === "line two", "visible overlap flashed or retyped");
    assert(frames.size === 1, "growth did not own exactly one frame");
    step();
    assert(document.querySelector("[data-markdown-pending]").textContent.startsWith("line two"), "visible overlap regressed");
    let count = 0;
    while (frames.size && count++ < 300) step();
    assert(frames.size === 0, "caught-up stream kept idle frames");
    assert(document.querySelector("[data-markdown-pending]").textContent === "line two " + "new ".repeat(100), "final text was lost");
    mount({blocks:[p("seed ")],pending:{from:0,text:"seed "},streaming:true});
    update({blocks:[p("seed hello")],pending:{from:0,text:"seed hello"},streaming:true});
    step();
    assert(document.querySelector("[data-markdown-pending]").textContent === "seed hello", "word-boundary snapping did not finish the leaf");
    assert(frames.size === 0, "fully visible snapped text left invisible reveal frames");
    mount({...old,streaming:false});
    assert(frames.size === 0 && document.querySelector(".otk-text").textContent === "line oneline two", "history mounted with typing");
    return {formatted:true, geometry:true, retainedPrefix:true, settlementContinuity:true, idleFrames:frames.size};
  });
  await page.emulateMedia({reducedMotion:"reduce"});
  await page.evaluate(() => {
    const {mount,update,p,frames} = window.proof;
    mount({blocks:[p("old")],pending:{from:0,text:"old"},streaming:true});
    update({blocks:[p("old new words")],pending:{from:0,text:"old new words"},streaming:true});
    if (frames.size || document.querySelector("[data-markdown-pending]").textContent !== "old new words" ||
      document.getAnimations().length) throw new Error("reduced-motion update animated or queued");
  });
  assert.deepEqual(errors, []);
  console.log(JSON.stringify({...result,reducedMotion:true,browserErrors:errors.length}));
} finally {
  await browser.close();
}
`;
}
