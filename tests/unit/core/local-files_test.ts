// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertRejects } from "@std/assert";
import { fromFileUrl, join, toFileUrl } from "@std/path";
import { HarnessError } from "@otk/harness";
import {
  MAX_PATH_CHARS,
  MAX_PREVIEW_IMAGE_BYTES,
  MAX_PREVIEW_TEXT_BYTES,
  MAX_STAT_PATHS,
  OperationFailure,
} from "@otk/protocol";
import { ImageRoots } from "../../../core/files/image-roots.ts";
import {
  LocalFiles,
  mapContainerPath,
  mapContainerRoots,
  matchAllowedRoots,
} from "../../../core/files/local-files.ts";

async function tree(
  test: (
    tree: { root: string; home: string; work: string; files: LocalFiles },
  ) => Promise<void>,
  allowHome = false,
) {
  const root = await Deno.makeTempDir();
  const home = join(root, "home"),
    work = join(root, "work"),
    deny = join(home, "state");
  try {
    await Deno.mkdir(work);
    await Deno.mkdir(deny, { recursive: true });
    await test({
      root,
      home,
      work,
      files: new LocalFiles({
        home,
        deny: [deny],
        roots: new ImageRoots({
          home,
          templates: allowHome ? ["{checkouts}", home] : [
            "{checkouts}",
            "~/Documents/{project}",
            "~/TemporaryFiles/{project}",
          ],
          identity: {
            topology: () => undefined,
            availability: () => undefined,
            topologies: () => [],
          },
        }),
      }),
    });
  } finally {
    await Deno.remove(root, { recursive: true });
  }
}

Deno.test("local file facts check roots, symlinks, credentials and regular files", () =>
  tree(async ({ root, home, work, files }) => {
    const write = (path: string) => Deno.writeTextFile(path, "hello");
    for (const name of ["a.txt", ".envrc", "x.pem", "state/private.txt"]) {
      await write(join(home, name));
    }
    await Deno.mkdir(join(home, ".ssh"));
    await write(join(home, ".ssh/id_ed25519"));
    await write(join(home, ".ssh/known_hosts"));
    await write(join(work, "relative.txt"));
    await Deno.writeFile(join(work, "blob"), new Uint8Array([0]));
    await write(join(root, "outside.txt"));
    await Deno.mkdir(join(root, "work-neighbor"));
    await write(join(root, "work-neighbor/a.txt"));
    await Deno.symlink(join(root, "outside.txt"), join(work, "away.txt"));
    await Deno.symlink(join(work, "relative.txt"), join(root, "into.txt"));
    await Deno.symlink(join(home, ".envrc"), join(work, "harmless.txt"));
    if (Deno.build.os !== "windows") {
      assert(
        (await new Deno.Command("mkfifo", { args: [join(work, "fifo")] })
          .output()).success,
      );
      const start = performance.now();
      assertEquals((await files.stat(work, ["fifo"]))[0].status, "absent");
      assert(performance.now() - start < 1000);
    }
    const paths = [
      "~/a.txt",
      "relative.txt",
      toFileUrl(join(work, "relative.txt")).href,
      "file://localhost" + join(work, "relative.txt"),
      "../into.txt",
      ".",
      "blob",
      "../../etc/passwd",
      "file://remote/x",
      "away.txt",
      "../work-neighbor/a.txt",
      "~/.envrc",
      "~/.ssh/id_ed25519",
      "~/.ssh/known_hosts",
      "~/x.pem",
      "~/state/private.txt",
      "harmless.txt",
    ];
    const facts = await files.stat(work, paths);
    assertEquals(facts.map((fact) => fact.path), paths);
    assertEquals(facts.map((fact) => fact.status), [
      "file",
      "file",
      "file",
      "file",
      "file",
      "directory",
      "file",
      ...Array(10).fill("absent"),
    ]);
    assertEquals(facts[0], {
      path: paths[0],
      status: "file",
      resolved: join(home, "a.txt"),
      size: 5,
      preview: "none",
      outside: true,
      grantFolder: home,
    });
    assert(facts[1].status === "file");
    assertEquals(facts[1].preview, "text");
    assertEquals(facts[2], {
      ...facts[1],
      path: paths[2],
      resolved: fromFileUrl(paths[2]),
    });
    assertEquals(facts[4], {
      ...facts[1],
      path: paths[4],
      resolved: join(root, "into.txt"),
      preview: "none",
      outside: true,
      grantFolder: root,
    });
    assertEquals(facts[5], {
      path: ".",
      status: "directory",
      resolved: work,
      size: 0,
      preview: "none",
    });
    assertEquals(facts[6], {
      path: "blob",
      status: "file",
      resolved: join(work, "blob"),
      size: 1,
      preview: "none",
    });
  }));

Deno.test("file requests reject invalid input and honor cancellation", () =>
  tree(async ({ work, files }) => {
    assertEquals(
      (await files.stat(work, Array(MAX_STAT_PATHS).fill("missing"))).length,
      MAX_STAT_PATHS,
    );
    await assertRejects(
      () => files.stat(work, Array(MAX_STAT_PATHS + 1).fill("missing")),
      HarnessError,
    );
    for (
      const bad of [
        "",
        "a\0z",
        "b\x1f",
        "c\u0085",
        "x".repeat(MAX_PATH_CHARS + 1),
      ]
    ) {
      await assertRejects(() => files.stat(work, [bad]), HarnessError);
      await assertRejects(() => files.preview(work, bad), HarnessError);
    }
    await assertRejects(
      () => files.stat(work, ["."], AbortSignal.abort()),
      DOMException,
      "aborted",
    );
  }));

Deno.test("previews cap bytes, trim split UTF-8 and verify image MIME", () =>
  tree(async ({ work, files }) => {
    const prefix = "x".repeat(MAX_PREVIEW_TEXT_BYTES - 1);
    const text = prefix + "🍏\n";
    await Deno.writeTextFile(join(work, "file.ts"), text);
    await Deno.writeTextFile(join(work, "pretend.png"), "plain text");
    await Deno.writeTextFile(
      join(work, "a.svg"),
      '<svg xmlns="http://www.w3.org/2000/svg"/>',
    );
    await Deno.writeFile(
      join(work, "a.png"),
      new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]),
    );
    await Deno.writeTextFile(join(work, "large.png"), "x");
    await Deno.truncate(join(work, "large.png"), MAX_PREVIEW_IMAGE_BYTES + 1);
    await Deno.writeFile(join(work, "binary.txt"), new Uint8Array([255]));
    assertEquals(await files.preview(work, "file.ts"), {
      kind: "text",
      name: "file.ts",
      resolved: join(work, "file.ts"),
      size: new TextEncoder().encode(text).length,
      text: prefix,
      truncated: true,
      lang: "ts",
    });
    const png = await files.preview(work, "a.png"),
      svg = await files.preview(work, "a.svg");
    assertEquals(png.kind === "image" && png.mime, "image/png");
    assertEquals(svg.kind === "image" && svg.mime, "image/svg+xml");
    assertEquals((await files.preview(work, "pretend.png")).kind, "text");
    const large = await files.preview(work, "large.png");
    assertEquals(large.kind === "none" && large.reason, "too-large");
    const binary = await files.preview(work, "binary.txt");
    assertEquals(binary.kind === "none" && binary.reason, "binary");
    const directory = await files.preview(work, ".");
    assertEquals(directory.kind === "none" && directory.reason, "directory");
    const failure = await assertRejects(
      () => files.preview(work, "gone"),
      OperationFailure,
    );
    assertEquals(failure.code, "file-unavailable");
  }));
const imageLimits = { maxbytes: 1024, maxpixels: 40_000_000 };
const testPng = (width = 320, height = 200, size = 33) => {
  const png = new Uint8Array(size);
  png.set([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82]);
  const view = new DataView(png.buffer);
  view.setUint32(16, width);
  view.setUint32(20, height);
  return png;
};

Deno.test("file facts keep actions for images outside either preview boundary", () =>
  tree(async ({ files, home, work }) => {
    const png = testPng();
    const inside = join(work, "inside.png");
    const outside = join(home, "outside.png");
    const inbound = join(home, "inbound.png");
    const outbound = join(work, "outbound.png");
    await Deno.writeFile(inside, png);
    await Deno.writeFile(outside, png);
    await Deno.symlink(inside, inbound);
    await Deno.symlink(outside, outbound);

    const paths = [inside, outside, inbound, outbound];
    assertEquals(
      await files.stat(work, paths),
      [
        {
          path: inside,
          status: "file",
          resolved: inside,
          size: png.length,
          preview: "image",
        },
        {
          path: outside,
          status: "file",
          resolved: outside,
          size: png.length,
          preview: "none",
          outside: true,
          grantFolder: home,
        },
        {
          path: inbound,
          status: "file",
          resolved: inbound,
          size: png.length,
          preview: "none",
          outside: true,
          grantFolder: home,
        },
        {
          path: outbound,
          status: "file",
          resolved: outbound,
          size: png.length,
          preview: "none",
          outside: true,
        },
      ],
    );
  }));

Deno.test({
  name: "regular paths do not substitute for an unavailable descriptor proof",
  permissions: { read: "inherit", write: "inherit", run: false },
  fn: () =>
    tree(async ({ files, work }) => {
      await Deno.writeTextFile(join(work, "ordinary.txt"), "fixture");
      await Deno.writeFile(join(work, "ordinary.png"), testPng());
      const realPath = Deno.realPath;
      const readLink = Deno.readLink;
      const denied = () => Promise.reject(new Deno.errors.NotCapable());
      Deno.realPath = (path) =>
        String(path).startsWith("/proc/") ? denied() : realPath(path);
      Deno.readLink = (path) =>
        String(path).startsWith("/proc/") ? denied() : readLink(path);
      try {
        await assertRejects(
          () => files.preview(work, "ordinary.txt"),
          OperationFailure,
        );
        const path = "ordinary.png";
        const fact = {
          path,
          status: "unavailable",
          reason: "missing",
        } as const;
        assertEquals(await files.imageFacts(work, [path], imageLimits), [fact]);
        assertEquals(await files.imageBytes(work, path, imageLimits), { fact });
        assertEquals(await files.stat(work, ["ordinary.txt"]), [
          { path: "ordinary.txt", status: "absent" },
        ]);
      } finally {
        Deno.realPath = realPath;
        Deno.readLink = readLink;
      }
    }),
});

Deno.test("preview and inline images share the allowed-folder boundary", () =>
  tree(async ({ files, home, work }) => {
    const project = join(home, "TemporaryFiles/work");
    const outside = join(home, "Downloads");
    await Deno.mkdir(project, { recursive: true });
    await Deno.mkdir(join(outside, "folder.png"), { recursive: true });
    await Deno.writeFile(join(project, "image.png"), testPng());
    await Deno.symlink(join(outside, "folder.png"), join(work, "alias.png"));
    const inside = "~/TemporaryFiles/work/image.png";
    assertEquals((await files.preview(work, inside)).kind, "image");
    assertEquals(
      (await files.imageFacts(work, [inside], imageLimits))[0]
        .status,
      "image",
    );
    for (
      const [path, grantFolder] of [
        ["~/Downloads/missing.png", outside],
        ["alias.png", undefined],
        ["~/TemporaryFiles/work/../../Downloads/missing.png", outside],
      ] as const
    ) {
      assertEquals(
        (await files.imageFacts(work, [path], imageLimits))[0],
        {
          path,
          status: "unavailable",
          reason: "outside",
          ...(grantFolder ? { grantFolder } : {}),
        },
      );
      assertEquals(await files.preview(work, path), {
        kind: "unavailable",
        reason: "outside",
      }, path);
    }
  }));

Deno.test("inline image roots guard both lexical and canonical containment", () =>
  tree(async ({ files, root, home, work }) => {
    const project = join(home, "TemporaryFiles/work");
    await Deno.mkdir(project, { recursive: true });
    await Deno.writeFile(join(project, "image.png"), testPng());
    await Deno.writeFile(join(work, "image.png"), testPng());
    await Deno.writeFile(join(root, "outside.png"), testPng());
    await Deno.symlink(join(root, "outside.png"), join(work, "outbound.png"));
    await Deno.symlink(join(work, "image.png"), join(root, "inbound.png"));
    const realPath = Deno.realPath;
    const touched: string[] = [];
    Deno.realPath = (path) => {
      touched.push(String(path));
      return realPath(path);
    };
    try {
      assertEquals(
        await files.imageFacts(work, ["../inbound.png"], imageLimits),
        [{
          path: "../inbound.png",
          status: "unavailable",
          reason: "outside",
          grantFolder: root,
        }],
      );
      assertEquals(await files.preview(work, "../inbound.png"), {
        kind: "unavailable",
        reason: "outside",
      });
      assertEquals(touched, []);
    } finally {
      Deno.realPath = realPath;
    }
    assertEquals(
      (await files.imageFacts(work, ["outbound.png"], imageLimits))[0],
      { path: "outbound.png", status: "unavailable", reason: "outside" },
    );
    for (const path of ["image.png", "~/TemporaryFiles/work/image.png"]) {
      const [fact] = await files.imageFacts(work, [path], imageLimits);
      assert(fact.status === "image");
      assertEquals([fact.width, fact.height, fact.mime], [
        320,
        200,
        "image/png",
      ]);
    }
  }));

Deno.test("inline image policy conceals credential paths and dotfiles even through aliases", () =>
  tree(async ({ files, home, work }) => {
    await Deno.mkdir(join(work, ".private"));
    const paths = [
      ".envrc",
      ".private/photo.png",
      "id_ed25519",
      "~/.photo.png",
      "~/state/photo.png",
    ];
    for (const path of paths) {
      await Deno.writeFile(
        path.startsWith("~/") ? join(home, path.slice(2)) : join(work, path),
        testPng(),
      );
    }
    await Deno.symlink(
      join(work, ".private/photo.png"),
      join(work, "alias.png"),
    );
    paths.push("alias.png");
    assertEquals(
      await files.imageFacts(work, paths, imageLimits),
      paths.map((path) => ({ path, status: "unavailable", reason: "denied" })),
    );
  }, true));

Deno.test("inline images sniff MIME, refuse declarations and apply byte and pixel limits", () =>
  tree(async ({ files, work }) => {
    await Deno.writeFile(join(work, "misnamed.jpg"), testPng());
    await Deno.writeTextFile(join(work, "wrong.png"), "not an image");
    await Deno.writeTextFile(join(work, "wrong.svg"), "<html><svg/></html>");
    await Deno.writeTextFile(
      join(work, "valid.txt"),
      '\uFEFF<?xml version="1.0"?> <!-- comment --> <svg viewBox="0 0 40 20"><title>Drawing</title></svg>',
    );
    await Deno.writeTextFile(join(work, "doctype.svg"), "<!DOCTYPE svg><svg/>");
    await Deno.writeTextFile(
      join(work, "entity.svg"),
      '<svg><!ENTITY sample "value"></svg>',
    );
    await Deno.writeFile(join(work, "max.png"), testPng(320, 200, 1024));
    await Deno.writeFile(join(work, "above.png"), testPng(320, 200, 1025));
    await Deno.writeFile(join(work, "pixels.png"), testPng(10_000, 10_000));
    const paths = [
      "misnamed.jpg",
      "wrong.png",
      "wrong.svg",
      "valid.txt",
      "doctype.svg",
      "entity.svg",
      "max.png",
      "above.png",
      "pixels.png",
    ];
    const states = (await files.imageFacts(work, paths, imageLimits))
      .map((f) =>
        f.status === "image"
          ? [f.mime, f.width, f.height, f.size]
          : f.status === "unavailable"
          ? [f.reason, f.limit]
          : [f.status]
      );
    assertEquals(states, [
      ["image/png", 320, 200, 33],
      ["not-image", undefined],
      ["not-image", undefined],
      [
        "image/svg+xml",
        40,
        20,
        (await Deno.stat(join(work, "valid.txt"))).size,
      ],
      ["not-image", undefined],
      ["not-image", undefined],
      ["image/png", 320, 200, 1024],
      ["too-large", 1024],
      ["too-many-pixels", 40_000_000],
    ]);
  }));

Deno.test("inline-image read refuses a regular file whose identity changed before open", () =>
  tree(async ({ files, work }) => {
    const target = join(work, "target.png");
    const replacement = join(work, "replacement.png");
    await Deno.writeFile(target, testPng());
    await Deno.writeFile(replacement, testPng(60, 40));
    const stat = Deno.stat;
    let swapped = false;
    Deno.stat = async (path) => {
      const info = await stat(path);
      if (path === target && !swapped) {
        await Deno.rename(replacement, target);
        swapped = true;
      }
      return info;
    };
    try {
      assertEquals(
        await files.imageBytes(work, "target.png", imageLimits),
        {
          fact: {
            path: "target.png",
            status: "unavailable",
            reason: "missing",
          },
        },
      );
      assert(swapped);
    } finally {
      Deno.stat = stat;
    }
  }));

Deno.test("inline dimensions use raster headers and oriented JPEG dimensions", () =>
  tree(async ({ files, work }) => {
    const gif = Uint8Array.from([
      71,
      73,
      70,
      56,
      57,
      97,
      36,
      0,
      27,
      0,
      0,
      0,
      0,
    ]);
    const jpeg = Uint8Array.from([
      0xff,
      0xd8,
      0xff,
      0xe1,
      0,
      34,
      69,
      120,
      105,
      102,
      0,
      0,
      73,
      73,
      42,
      0,
      8,
      0,
      0,
      0,
      1,
      0,
      0x12,
      1,
      3,
      0,
      1,
      0,
      0,
      0,
      6,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      0xff,
      0xc0,
      0,
      11,
      8,
      0,
      27,
      0,
      36,
      1,
      1,
      0x11,
      0,
      0xff,
      0xd9,
    ]);
    const webp = (kind: string) => {
      const bytes = new Uint8Array(30);
      bytes.set(new TextEncoder().encode("RIFF\0\0\0\0WEBP" + kind));
      return bytes;
    };
    const lossy = webp("VP8 ");
    lossy.set([0x9d, 1, 0x2a, 36, 0, 27, 0], 23);
    const lossless = webp("VP8L");
    lossless[20] = 0x2f;
    new DataView(lossless.buffer).setUint32(21, 35 | (26 << 14), true);
    const extended = webp("VP8X");
    extended[24] = 35;
    extended[27] = 26;
    const fixtures = [["gif", gif], ["jpeg", jpeg], ["lossy", lossy], [
      "lossless",
      lossless,
    ], ["extended", extended]] as const;
    for (const [name, bytes] of fixtures) {
      await Deno.writeFile(join(work, name), bytes);
    }
    const facts = await files.imageFacts(
      work,
      fixtures.map(([name]) => name),
      imageLimits,
    );
    assertEquals(
      facts.map((fact) =>
        fact.status === "image" ? [fact.mime, fact.width, fact.height] : fact
      ),
      [
        ["image/gif", 36, 27],
        ["image/jpeg", 27, 36],
        ["image/webp", 36, 27],
        ["image/webp", 36, 27],
        ["image/webp", 36, 27],
      ],
    );
  }));

Deno.test("mapContainerPath and mapContainerRoots map unmounted container HOME while keeping bind mounts on host", () => {
  const home = "/home/user";
  const mapping = {
    privateHome: "/home/user/.local/share/otk/instances/p-abc/home",
    mounts: ["/home/user/Projects/otk", "/home/user/Documents"],
  };
  assertEquals(
    mapContainerPath(
      "/home/user/.cache/agent/tmp/agent/images/ses_1/shot.webp",
      home,
      mapping,
    ),
    "/home/user/.local/share/otk/instances/p-abc/home/.cache/agent/tmp/agent/images/ses_1/shot.webp",
  );
  assertEquals(
    mapContainerPath("/home/user/Projects/otk/docs/a.png", home, mapping),
    "/home/user/Projects/otk/docs/a.png",
  );
  assertEquals(
    mapContainerPath("/var/data/shared/a.png", home, mapping),
    "/var/data/shared/a.png",
  );
  assertEquals(
    mapContainerPath("/home/user", home, mapping),
    "/home/user/.local/share/otk/instances/p-abc/home",
  );
  assertEquals(
    mapContainerPath("/home/user/.cache/a.png", home, undefined),
    "/home/user/.cache/a.png",
  );
  assertEquals(
    mapContainerRoots(
      [
        "/home/user/Projects/otk",
        "/home/user/.cache/agent/tmp/agent/images/ses_1",
        "/home/user/.cache/agent/tmp/agent/images/ses_1",
      ],
      home,
      mapping,
    ),
    [
      "/home/user/Projects/otk",
      "/home/user/.local/share/otk/instances/p-abc/home/.cache/agent/tmp/agent/images/ses_1",
    ],
  );
});

Deno.test("resolveGrantFolder normalizes parent folders and rejects root, credentials, and deny paths", () =>
  tree(async ({ root, home, work, files }) => {
    await Deno.mkdir(join(home, ".ssh"), { recursive: true });
    await Deno.mkdir(join(home, "Downloads"), { recursive: true });
    await Deno.symlink("/", join(root, "root-alias"));

    assertEquals(
      await files.resolveGrantFolder(work, "~/Downloads/shot.png"),
      join(home, "Downloads"),
    );
    assertEquals(
      await files.resolveGrantFolder(
        work,
        toFileUrl(join(home, "Downloads/shot.png")).href,
      ),
      join(home, "Downloads"),
    );
    assertEquals(
      await files.resolveGrantFolder(work, "sub/shot.png"),
      join(work, "sub"),
    );
    assertEquals(
      await files.resolveGrantFolder(
        work,
        "~/.cache/agent/tmp/agent/images/ses_123/shot.png",
      ),
      join(home, ".cache/agent/tmp/agent/images/ses_123"),
    );

    for (
      const blocked of [
        "/root.png",
        join(root, "root-alias/pic.png"),
        "~/.ssh/key.png",
        "~/state/secret.png",
      ]
    ) {
      await assertRejects(
        () => files.resolveGrantFolder(work, blocked),
        OperationFailure,
        undefined,
        blocked,
      );
    }
  }));

Deno.test("scoped grants and container privateHome enforce identical roots across stat, imageFacts, imageBytes, fileBytes, and preview", async () => {
  const root = await Deno.makeTempDir();
  const home = join(root, "home");
  const work = join(home, "Projects/app");
  const privateHome = join(root, "container-data/p-1/home");
  const deny = join(home, "state");
  try {
    await Deno.mkdir(work, { recursive: true });
    await Deno.mkdir(deny, { recursive: true });
    const cacheDir = ".cache/agent/tmp/agent/images/ses_c1";
    await Deno.mkdir(join(privateHome, cacheDir), { recursive: true });
    await Deno.writeFile(join(privateHome, cacheDir, "shot.png"), testPng());
    await Deno.writeFile(join(privateHome, cacheDir, ".hidden.png"), testPng());
    await Deno.mkdir(join(privateHome, ".ssh"), { recursive: true });
    await Deno.writeFile(join(privateHome, ".ssh/key.png"), testPng());

    const grantedBySession = new Map<string, string[]>();
    const roots = new ImageRoots({
      home,
      templates: ["{checkouts}"],
      identity: {
        topology: () => undefined,
        topologies: () => [],
        availability: () => undefined,
      },
      grants: {
        rootsFor: ({ sessionID }) =>
          (sessionID && grantedBySession.get(sessionID)) || [],
      },
    });
    const files = new LocalFiles({
      home,
      deny: [deny],
      roots,
      containerHome: (id) =>
        id === "ses_c1" ? { privateHome, mounts: [work] } : undefined,
    });

    const logicalImage = join(home, cacheDir, "shot.png");
    const logicalHidden = join(home, cacheDir, ".hidden.png");

    // Blocked before grant
    const expectedGrantFolder = join(home, cacheDir);
    assertEquals(
      (await files.imageFacts(
        work,
        [logicalImage],
        imageLimits,
        undefined,
        "ses_c1",
      ))[0],
      {
        path: logicalImage,
        status: "unavailable",
        reason: "outside",
        grantFolder: expectedGrantFolder,
      },
    );
    assertEquals(
      (await files.stat(work, [logicalImage], undefined, "ses_c1"))[0],
      {
        path: logicalImage,
        status: "file",
        resolved: logicalImage,
        size: testPng().length,
        preview: "none",
        outside: true,
        grantFolder: expectedGrantFolder,
      },
    );
    assertEquals(
      await files.preview(work, logicalImage, undefined, "ses_c1"),
      { kind: "unavailable", reason: "outside" },
    );
    assertEquals(
      await files.fileBytes(
        work,
        logicalImage,
        imageLimits,
        undefined,
        false,
        "ses_c1",
      ),
      { reason: "outside" },
    );

    // Grant parent folder for ses_c1
    const folder = await files.resolveGrantFolder(work, logicalImage, "ses_c1");
    assertEquals(folder, expectedGrantFolder);
    grantedBySession.set("ses_c1", [folder]);

    // Allowed for ses_c1 across all 5 surfaces
    const [imgFact] = await files.imageFacts(
      work,
      [logicalImage],
      imageLimits,
      undefined,
      "ses_c1",
    );
    assertEquals(imgFact.status, "image");
    const imgBytes = await files.imageBytes(
      work,
      logicalImage,
      imageLimits,
      undefined,
      "ses_c1",
    );
    assert("bytes" in imgBytes);
    const fileRes = await files.fileBytes(
      work,
      logicalImage,
      imageLimits,
      undefined,
      false,
      "ses_c1",
    );
    assert("bytes" in fileRes);
    const previewRes = await files.preview(
      work,
      logicalImage,
      undefined,
      "ses_c1",
    );
    assertEquals(previewRes.kind, "image");
    const [statFact] = await files.stat(
      work,
      [logicalImage],
      undefined,
      "ses_c1",
    );
    assertEquals(statFact, {
      path: logicalImage,
      status: "file",
      resolved: logicalImage,
      size: testPng().length,
      preview: "image",
    });

    // Dotfile inside granted dot-segment folder is still denied
    assertEquals(
      (await files.imageFacts(
        work,
        [logicalHidden],
        imageLimits,
        undefined,
        "ses_c1",
      ))[0],
      { path: logicalHidden, status: "unavailable", reason: "denied" },
    );
    // Container privateHome credentials still rejected
    await assertRejects(
      () =>
        files.resolveGrantFolder(
          work,
          join(home, ".ssh/key.png"),
          "ses_c1",
        ),
      OperationFailure,
    );
    // Different session remains outside
    assertEquals(
      (await files.imageFacts(
        work,
        [logicalImage],
        imageLimits,
        undefined,
        "ses_other",
      ))[0],
      {
        path: logicalImage,
        status: "unavailable",
        reason: "outside",
        grantFolder: expectedGrantFolder,
      },
    );
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("resolveRoots rejects symlink-to-root TOCTOU escalation for a granted nonexistent folder", async () => {
  const root = await Deno.makeTempDir();
  const home = join(root, "home");
  const work = join(home, "Projects/app");
  const outsideDir = join(root, "outside");
  const outsidePng = join(outsideDir, "secret.png");
  const deferredFolder = join(root, "deferred-folder");
  try {
    await Deno.mkdir(work, { recursive: true });
    await Deno.mkdir(outsideDir, { recursive: true });
    await Deno.writeFile(outsidePng, testPng());

    const granted: string[] = [];
    const roots = new ImageRoots({
      home,
      templates: ["{checkouts}"],
      identity: {
        topology: () => undefined,
        topologies: () => [],
        availability: () => undefined,
      },
      grants: {
        rootsFor: () => granted,
      },
    });
    const files = new LocalFiles({
      home,
      deny: [],
      roots,
    });

    // Grant succeeds while deferredFolder does not exist yet
    const folder = await files.resolveGrantFolder(
      work,
      join(deferredFolder, "placeholder.png"),
      "ses_toctou",
    );
    assertEquals(folder, deferredFolder);
    granted.push(folder);

    // Later attacker replaces deferredFolder with a symlink pointing to "/"
    await Deno.symlink("/", deferredFolder);
    const escapedPath = join(deferredFolder, outsidePng.replace(/^\/+/, ""));

    assertEquals(
      (await files.imageFacts(
        work,
        [escapedPath],
        imageLimits,
        undefined,
        "ses_toctou",
      ))[0],
      { path: escapedPath, status: "unavailable", reason: "outside" },
    );
    assertEquals(
      await files.fileBytes(
        work,
        escapedPath,
        imageLimits,
        undefined,
        false,
        "ses_toctou",
      ),
      { reason: "outside" },
    );
    assertEquals(
      await files.preview(work, escapedPath, undefined, "ses_toctou"),
      { kind: "unavailable", reason: "outside" },
    );
    assertEquals(
      (await files.stat(work, [escapedPath], undefined, "ses_toctou"))[0],
      { path: escapedPath, status: "absent" },
    );
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("matchAllowedRoots requires containment at lexical, hostLexical, and canonical levels", () => {
  assertEquals(
    matchAllowedRoots(
      {
        lexical: "/home/u/work/sub/a.txt",
        hostPath: "/host/work/sub/a.txt",
        real: "/real/work/sub/a.txt",
      },
      {
        lexical: ["/home/u", "/home/u/work"],
        hostLexical: ["/host", "/host/work"],
        canonical: ["/real", "/real/work"],
      },
    ),
    {
      lexicalRoot: "/home/u/work",
      hostLexicalRoot: "/host/work",
      canonicalRoot: "/real/work",
    },
  );
  // Missing lexical root
  assertEquals(
    matchAllowedRoots(
      {
        lexical: "/outside/a.txt",
        hostPath: "/host/work/a.txt",
        real: "/real/work/a.txt",
      },
      {
        lexical: ["/home/u/work"],
        hostLexical: ["/host/work"],
        canonical: ["/real/work"],
      },
    ),
    undefined,
  );
  // Missing hostLexical root
  assertEquals(
    matchAllowedRoots(
      {
        lexical: "/home/u/work/a.txt",
        hostPath: "/home/u/work/a.txt",
        real: "/private/home/a.txt",
      },
      {
        lexical: ["/home/u"],
        hostLexical: ["/private/home"],
        canonical: ["/private/home"],
      },
    ),
    undefined,
  );
  // Missing canonical root
  assertEquals(
    matchAllowedRoots(
      {
        lexical: "/home/u/work/a.txt",
        hostPath: "/host/work/a.txt",
        real: "/elsewhere/a.txt",
      },
      {
        lexical: ["/home/u/work"],
        hostLexical: ["/host/work"],
        canonical: ["/real/work"],
      },
    ),
    undefined,
  );
});

Deno.test("unapproved imageFacts paths never call Deno.realPath while stat and resolveGrantFolder enforce canonical grant checks", () =>
  tree(async ({ root, home, work, files }) => {
    const downloads = join(home, "Downloads");
    const other = join(home, "Other");
    await Deno.mkdir(downloads, { recursive: true });
    await Deno.mkdir(other, { recursive: true });
    await Deno.mkdir(join(home, ".ssh"), { recursive: true });
    await Deno.writeTextFile(join(other, "target.md"), "secret");
    await Deno.writeFile(join(other, "target.png"), testPng());
    await Deno.symlink(join(other, "target.md"), join(downloads, "cross.md"));
    await Deno.symlink(join(other, "target.png"), join(downloads, "cross.png"));
    await Deno.symlink(join(other, "target.png"), join(work, "outbound.png"));
    await Deno.symlink("/", join(root, "root-alias"));

    const realPath = Deno.realPath;
    const touched: string[] = [];
    Deno.realPath = (path) => {
      touched.push(String(path));
      return realPath(path);
    };
    try {
      const unapproved = [
        "~/Downloads/missing.png",
        "/root.png",
        "~/.ssh/key.png",
        "~/Downloads/.hidden.png",
        "~/Downloads/cross.png",
      ];
      assertEquals(await files.imageFacts(work, unapproved, imageLimits), [
        {
          path: "~/Downloads/missing.png",
          status: "unavailable",
          reason: "outside",
          grantFolder: downloads,
        },
        { path: "/root.png", status: "unavailable", reason: "outside" },
        { path: "~/.ssh/key.png", status: "unavailable", reason: "outside" },
        {
          path: "~/Downloads/.hidden.png",
          status: "unavailable",
          reason: "outside",
        },
        {
          path: "~/Downloads/cross.png",
          status: "unavailable",
          reason: "outside",
          grantFolder: downloads,
        },
      ]);
      assertEquals(touched, []);
    } finally {
      Deno.realPath = realPath;
    }

    // Exit-2 outbound symlink inside allowed root omits grantFolder on both imageFacts and stat
    assertEquals(
      (await files.imageFacts(work, ["outbound.png"], imageLimits))[0],
      { path: "outbound.png", status: "unavailable", reason: "outside" },
    );
    assertEquals((await files.stat(work, ["outbound.png"]))[0], {
      path: "outbound.png",
      status: "file",
      resolved: join(work, "outbound.png"),
      size: testPng().length,
      preview: "none",
      outside: true,
    });

    // Cross-folder outside symlink: stat knows target resolves outside Downloads so omits grantFolder
    assertEquals((await files.stat(work, ["~/Downloads/cross.md"]))[0], {
      path: "~/Downloads/cross.md",
      status: "file",
      resolved: join(downloads, "cross.md"),
      size: 6,
      preview: "none",
      outside: true,
    });

    // Symlink-to-root parent: resolveGrantFolder rejects, stat returns absent (no grantFolder)
    const rootAliasFile = join(root, "root-alias/pic.png");
    await assertRejects(
      () => files.resolveGrantFolder(work, rootAliasFile),
      OperationFailure,
    );
    assertEquals((await files.stat(work, [rootAliasFile]))[0], {
      path: rootAliasFile,
      status: "absent",
    });
  }));

Deno.test("container bind-mount symlink into privateHome has 3-level parity across stat, preview, fileBytes, and imageFacts", async () => {
  const root = await Deno.makeTempDir();
  const home = join(root, "home");
  const work = join(home, "Projects/app");
  const privateHome = join(root, "container-data/p-1/home");
  const sharedDir = join(home, "shared");
  try {
    await Deno.mkdir(work, { recursive: true });
    await Deno.mkdir(privateHome, { recursive: true });
    await Deno.mkdir(sharedDir, { recursive: true });
    await Deno.writeTextFile(join(privateHome, "target.txt"), "hello");
    await Deno.writeFile(join(privateHome, "target.png"), testPng());
    await Deno.symlink(
      join(privateHome, "target.txt"),
      join(work, "link.txt"),
    );
    await Deno.symlink(
      join(privateHome, "target.png"),
      join(work, "link.png"),
    );
    const pinnedTxt = join(sharedDir, "pinned.txt");
    const pinnedPng = join(sharedDir, "pinned.png");
    await Deno.writeTextFile(pinnedTxt, "pinned");
    await Deno.writeFile(pinnedPng, testPng());

    const granted: string[] = [];
    const roots = new ImageRoots({
      home,
      templates: [home],
      identity: {
        topology: () => undefined,
        topologies: () => [],
        availability: () => undefined,
      },
      grants: {
        rootsFor: () => granted,
      },
    });
    const files = new LocalFiles({
      home,
      deny: [],
      roots,
      containerHome: (id) =>
        id === "ses_bind"
          ? { privateHome, mounts: [work, pinnedTxt, pinnedPng] }
          : undefined,
    });

    const linkTxt = join(work, "link.txt");
    const linkPng = join(work, "link.png");

    // Before granting work: lexical is under home and real is under privateHome,
    // but hostPath stays in mounted work while hostLexical roots only contain privateHome.
    assertEquals(
      (await files.stat(work, [linkTxt], undefined, "ses_bind"))[0],
      {
        path: linkTxt,
        status: "file",
        resolved: linkTxt,
        size: 5,
        preview: "none",
        outside: true,
        grantFolder: work,
      },
    );
    assertEquals(await files.preview(work, linkTxt, undefined, "ses_bind"), {
      kind: "unavailable",
      reason: "outside",
    });
    assertEquals(
      await files.fileBytes(
        work,
        linkTxt,
        imageLimits,
        undefined,
        false,
        "ses_bind",
      ),
      { reason: "outside" },
    );
    assertEquals(
      (await files.imageFacts(
        work,
        [linkPng],
        imageLimits,
        undefined,
        "ses_bind",
      ))[0],
      {
        path: linkPng,
        status: "unavailable",
        reason: "outside",
        grantFolder: work,
      },
    );

    // File-level bind-mount split: dirname(lexical) maps to privateHome/shared while
    // hostPath stays on host (home/shared/pinned.*), so granting dirname cannot contain hostPath.
    assertEquals(
      (await files.stat(work, [pinnedTxt], undefined, "ses_bind"))[0],
      {
        path: pinnedTxt,
        status: "file",
        resolved: pinnedTxt,
        size: 6,
        preview: "none",
        outside: true,
      },
    );
    assertEquals(
      (await files.imageFacts(
        work,
        [pinnedPng],
        imageLimits,
        undefined,
        "ses_bind",
      ))[0],
      {
        path: pinnedPng,
        status: "unavailable",
        reason: "outside",
      },
    );

    // Grant work: all 4 paths agree it is allowed and outside/grantFolder clear
    granted.push(work);
    assertEquals(
      (await files.stat(work, [linkTxt], undefined, "ses_bind"))[0],
      {
        path: linkTxt,
        status: "file",
        resolved: linkTxt,
        size: 5,
        preview: "text",
      },
    );
    assertEquals(
      (await files.preview(work, linkTxt, undefined, "ses_bind")).kind,
      "text",
    );
    assert(
      "bytes" in
        await files.fileBytes(
          work,
          linkTxt,
          imageLimits,
          undefined,
          false,
          "ses_bind",
        ),
    );
    assertEquals(
      (await files.imageFacts(
        work,
        [linkPng],
        imageLimits,
        undefined,
        "ses_bind",
      ))[0].status,
      "image",
    );
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("disabled images.roots and non-absolute directory omit grantFolder on both stat and imageFacts", async () => {
  const root = await Deno.makeTempDir();
  const home = join(root, "home");
  const work = join(home, "work");
  const downloads = join(home, "Downloads");
  try {
    await Deno.mkdir(work, { recursive: true });
    await Deno.mkdir(downloads, { recursive: true });
    const img = join(downloads, "pic.png");
    await Deno.writeFile(img, testPng());

    const disabledFiles = new LocalFiles({
      home,
      deny: [],
      roots: new ImageRoots({
        home,
        templates: [],
        identity: {
          topology: () => undefined,
          topologies: () => [],
          availability: () => undefined,
        },
      }),
    });
    assertEquals((await disabledFiles.stat(work, [img]))[0], {
      path: img,
      status: "file",
      resolved: img,
      size: testPng().length,
      preview: "none",
      outside: true,
    });
    assertEquals(
      (await disabledFiles.imageFacts(work, [img], imageLimits))[0],
      {
        path: img,
        status: "unavailable",
        reason: "outside",
      },
    );

    const enabledFiles = new LocalFiles({
      home,
      deny: [],
      roots: new ImageRoots({
        home,
        templates: ["{checkouts}"],
        identity: {
          topology: () => undefined,
          topologies: () => [],
          availability: () => undefined,
        },
      }),
    });
    assertEquals((await enabledFiles.stat("relative-dir", [img]))[0], {
      path: img,
      status: "file",
      resolved: img,
      size: testPng().length,
      preview: "none",
      outside: true,
    });
    assertEquals(
      (await enabledFiles.imageFacts("relative-dir", [img], imageLimits))[0],
      {
        path: img,
        status: "unavailable",
        reason: "outside",
      },
    );
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});
