// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertRejects, assertThrows } from "@std/assert";
import { join } from "@std/path";
import { parse, stringify } from "@std/toml";
import { validateContainerPath } from "../config.ts";
import {
  editTemplatePaths,
  readTemplateFile,
  TemplatePathEditError,
  writeTemplatePaths,
} from "../template-edit.ts";
import { validateContainerTemplate } from "../template.ts";
import { SHIPPED_TEMPLATE } from "../templates.ts";

Deno.test("template path edits replace only the selected assignment", () => {
  for (
    const old of [
      "mounts=[\"~/a\", '~/z#]name']",
      "mounts = [\r\n  \"~/a\",\r\n  '~/z#]name',\r\n]",
    ]
  ) {
    const prefix = '# lead\r\nlabel = "A [table] # label"\r\n  ';
    const suffix = '  # end\r\nshared = ["~/keep"]\r\n\r\n[opencode]\r\n';
    const next = editTemplatePaths(prefix + old + suffix, "mounts", {
      add: ['~/b"x'],
      remove: ["~/a"],
    });
    assertEquals(next, prefix + 'mounts = ["~/z#]name", "~/b\\"x"]' + suffix);
    assertEquals(parse(next).mounts, ["~/z#]name", '~/b"x']);
  }
});

Deno.test("missing template path key is inserted after the last path field, then network, then before tables", () => {
  const insert = 'readonly = ["~/notes"]\n';
  for (
    const [before, after] of [
      ["network = 'host'\nshared = ['~/share'] # comment\n", "\n[opencode]\n"],
      ["network = 'host' # comment\n", "env = []\n[opencode]\n"],
      ['label = "Personal"\n', "[opencode]\n"],
    ]
  ) {
    assertEquals(
      editTemplatePaths(before + after, "readonly", { add: ["~/notes"] }),
      before + insert + after,
    );
  }
});

Deno.test("template editor refuses comments inside the array, non-strings, table keys and duplicate keys", () => {
  for (
    const source of [
      'mounts = ["~/a", # keep me\n"~/b"]\n',
      'mounts = ["~/a", 3]\n',
      '[opencode]\nmounts = ["~/a"]\n',
      'mounts = ["~/a"]\n"mounts" = ["~/b"]\n',
      'mounts = ["~/a"]\n[opencode]\nmounts = ["~/b"]\n',
    ]
  ) {
    assertEquals(
      assertThrows(
        () => editTemplatePaths(source, "mounts", { add: ["~/c"] }),
        TemplatePathEditError,
      ).code,
      "unsafe-edit",
    );
  }
});

async function fileFixture(
  run: (fixture: {
    home: string;
    statePath: string;
    env: { HOME: string; XDG_CONFIG_HOME: string; XDG_DATA_HOME: string };
    path: string;
    source: string;
  }) => Promise<void>,
) {
  const home = await Deno.makeTempDir();
  try {
    const statePath = join(home, "state");
    const env = {
      HOME: home,
      XDG_CONFIG_HOME: join(home, "config"),
      XDG_DATA_HOME: join(home, "data"),
    };
    const dir = join(env.XDG_CONFIG_HOME, "otk/templates");
    for (
      const path of [
        dir,
        statePath,
        join(home, "Projects"),
        join(home, "Builds"),
      ]
    ) {
      await Deno.mkdir(path, { recursive: true });
    }
    const { claude: _, ...shipped } = SHIPPED_TEMPLATE;
    const source = stringify({ ...shipped, name: "personal", shared: [] });
    const path = join(dir, "personal.toml");
    await Deno.writeTextFile(path, source, { mode: 0o640 });
    await run({ home, statePath, env, path, source });
  } finally {
    await Deno.remove(home, { recursive: true });
  }
}

Deno.test("template write compares revisions and preserves mode and file bytes outside the assignment", () =>
  fileFixture(async ({ env, statePath, path, source }) => {
    const { revision } = await readTemplateFile("personal", env);
    const next = await writeTemplatePaths(
      "personal",
      "mounts",
      {
        add: ["~/Builds"],
      },
      revision,
      env,
      statePath,
    );
    assertEquals(
      (await readTemplateFile("personal", env)).revision,
      next.revision,
    );
    assertEquals((await Deno.stat(path)).mode! & 0o777, 0o640);
    const expected = source.replace(
      'mounts = ["~/Projects"]',
      'mounts = ["~/Projects", "~/Builds"]',
    );
    assertEquals(await Deno.readTextFile(path), expected);
    assertEquals(
      validateContainerTemplate(parse(expected), "personal").mounts,
      ["~/Projects", "~/Builds"],
    );
    assertEquals(
      (await assertRejects(
        () =>
          writeTemplatePaths(
            "personal",
            "mounts",
            { remove: ["~/Builds"] },
            revision,
            env,
            statePath,
          ),
        TemplatePathEditError,
      )).code,
      "stale",
    );
    assertEquals(await Deno.readTextFile(path), expected);
  }));

Deno.test("template write refuses a symlink without changing either link or target", () =>
  fileFixture(async ({ env, statePath, path, source }) => {
    const target = path + ".target";
    await Deno.rename(path, target);
    await Deno.symlink(target, path);
    assertEquals(
      (await assertRejects(
        () =>
          writeTemplatePaths(
            "personal",
            "mounts",
            { add: ["~/Builds"] },
            "",
            env,
            statePath,
          ),
        TemplatePathEditError,
        "Template is a link; edit the target file directly",
      )).code,
      "unsafe-edit",
    );
    assertEquals(await Deno.readLink(path), target);
    assertEquals(await Deno.readTextFile(target), source);
  }));

Deno.test("template writes reject empty mounts, invalid paths and duplicate bind destinations", () =>
  fileFixture(async ({ env, statePath, path, source }) => {
    const { revision } = await readTemplateFile("personal", env);
    for (
      const [field, change, message] of [
        ["mounts", { remove: ["~/Projects"] }, "at least one workspace"],
        [
          "shared",
          { add: [join(env.HOME, "Projects")] },
          "duplicate bind path",
        ],
        ["mounts", { add: ["~/missing"] }, "does not exist"],
      ] as const
    ) {
      assertEquals(
        (await assertRejects(
          () =>
            writeTemplatePaths(
              "personal",
              field,
              change,
              revision,
              env,
              statePath,
            ),
          TemplatePathEditError,
          message,
        )).code,
        "invalid-path",
      );
    }
    assertEquals(await Deno.readTextFile(path), source);
  }));

Deno.test("container path validation checks shape, existence, kind and private roots", () =>
  fileFixture(async ({ home, statePath, env }) => {
    const file = join(home, "notes");
    const instances = join(env.XDG_DATA_HOME, "otk/instances");
    const instance = join(instances, "other");
    await Deno.writeTextFile(file, "test fixture");
    await Deno.mkdir(instance, { recursive: true });
    await Deno.symlink(statePath, join(home, "state-link"));
    const protectedPaths = { statePath, instances };
    assertEquals(
      await validateContainerPath("readonly", "~/notes", home, protectedPaths),
      file,
    );
    assertEquals(
      await validateContainerPath("shared", "~/Builds", home, protectedPaths),
      join(home, "Builds"),
    );
    for (
      const [value, message] of [
        ["relative", "absolute or ~/"],
        ["~/a:b", "colons"],
        ["~/a\tb", "control characters"],
        ["~/not-there", "does not exist"],
        ["~/notes", "not a directory"],
        ["/", "private home"],
        [home, "private home"],
        [instance, "instance data"],
        [statePath, "OTK state"],
        ["~/state-link", "OTK state"],
      ]
    ) {
      await assertRejects(
        () => validateContainerPath("mounts", value, home, protectedPaths),
        Error,
        message,
      );
    }
  }));
