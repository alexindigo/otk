// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { createRoot, createSignal, flush } from "solid-js";
import {
  createImagePreview,
  observeImagePreview,
  useImagePreviewObservation,
} from "../components/image-preview.ts";

function verifyImageObservationLifetime(): void {
  const viewport = {} as HTMLDivElement;
  const first = {} as HTMLImageElement;
  const second = {} as HTMLImageElement;
  const calls: unknown[] = [];
  let observations = 0, leases = 0;
  const mounted = createRoot((dispose) => {
    const [image, setImage] = createSignal<HTMLImageElement>();
    useImagePreviewObservation(
      () => viewport,
      image,
      (element, node) =>
        observeImagePreview(element, node, (target) => {
          assertEquals(target, viewport);
          leases++;
          return {
            owner: {
              observe(content) {
                observations++;
                calls.push(content);
                return () => {
                  observations--;
                  calls.push(["unobserve", content]);
                };
              },
            },
            release() {
              leases--;
              calls.push("release viewport");
            },
          };
        }),
    );
    return { dispose, setImage };
  });
  try {
    flush();
    assertEquals([observations, leases], [0, 0]);
    // Like a DOM ref, the signal setter runs without a reactive owner.
    mounted.setImage(first);
    flush();
    assertEquals([observations, leases], [1, 1]);
    mounted.setImage(second);
    flush();
    assertEquals([observations, leases], [1, 1]);
    assertEquals(calls, [
      first,
      ["unobserve", first],
      "release viewport",
      second,
    ]);
    mounted.setImage(undefined);
    flush();
    assertEquals([observations, leases], [0, 0]);
    mounted.setImage(first);
    flush();
    assertEquals([observations, leases], [1, 1]);
  } finally {
    mounted.dispose();
  }
  assertEquals([observations, leases], [0, 0]);
  assertEquals(calls, [
    first,
    ["unobserve", first],
    "release viewport",
    second,
    ["unobserve", second],
    "release viewport",
    first,
    ["unobserve", first],
    "release viewport",
  ]);
}

if (import.meta.main) {
  verifyImageObservationLifetime();
} else {
  Deno.test("image preview replacement and unmount release observations and viewport leases", async () => {
    // Select Solid's reactive runtime without a browser, DOM shim or JSX renderer.
    const result = await new Deno.Command(Deno.execPath(), {
      args: [
        "run",
        "--allow-env=COMPANION_CENSUS",
        "--conditions=browser",
        import.meta.filename!,
      ],
    }).output();
    assertEquals(result.code, 0, new TextDecoder().decode(result.stderr));
  });
}

Deno.test("image preview observes zoomed image extents through the existing viewport owner and releases both leases", () => {
  const viewport = {} as HTMLDivElement;
  const image = {} as HTMLImageElement;
  const calls: unknown[] = [];
  const release = observeImagePreview(viewport, image, (element) => {
    calls.push(element);
    return {
      owner: {
        observe(content) {
          calls.push(content);
          return () => calls.push("content released");
        },
      },
      release() {
        calls.push("viewport released");
      },
    };
  });
  assertEquals(calls, [viewport, image]);
  release();
  assertEquals(calls, [
    viewport,
    image,
    "content released",
    "viewport released",
  ]);
});

Deno.test("image preview owns fit, actual size, zoom, panning and source retirement", () => {
  const image = {
    naturalWidth: 1280,
    naturalHeight: 800,
    clientWidth: 400,
  } as HTMLImageElement;
  const captured: number[] = [];
  const viewport = {
    clientWidth: 400,
    clientHeight: 250,
    scrollWidth: 1280,
    scrollHeight: 800,
    scrollLeft: 20,
    scrollTop: 10,
    setPointerCapture(id: number) {
      captured.push(id);
    },
    scrollTo(left: number, top: number) {
      this.scrollLeft = left;
      this.scrollTop = top;
    },
  } as HTMLDivElement;
  const owner = createImagePreview({
    image: () => image,
    viewport: () => viewport,
    name: () => "test.png",
  });
  owner.source("https://example.test/test.png");
  owner.loaded();
  owner.geometry({
    width: 400,
    height: 250,
    wide: 1280,
    content: 800,
    left: 20,
    top: 10,
  });
  owner.control({
    scrollTo(left, top) {
      viewport.scrollTo(left, top);
    },
  });
  assertEquals([owner.state.width, owner.state.height, owner.state.scale], [
    1280,
    800,
    null,
  ]);
  owner.scaleBy(1.25);
  assertEquals(owner.state.scale, 500 / 1280);
  owner.size(1);
  assertEquals(owner.state.scale, 1);
  const pointer = (x: number, y: number) =>
    ({ pointerId: 7, button: 0, clientX: x, clientY: y }) as PointerEvent;
  owner.startPan(pointer(100, 100));
  owner.pan(pointer(50, 75));
  assertEquals(captured, [7]);
  assertEquals([viewport.scrollLeft, viewport.scrollTop], [70, 35]);
  owner.endPan();
  assertEquals(owner.state.drag, undefined);
  owner.size(null);
  assertEquals(owner.state.scale, null);
  owner.source("data:image/png;base64,AAAA");
  assertEquals([owner.state.width, owner.state.height, owner.state.tabUrl], [
    0,
    0,
    undefined,
  ]);
});

Deno.test("image preview tabUrl admits canonical web and blob URLs and rejects malformed ones", () => {
  const image = {
    naturalWidth: 10,
    naturalHeight: 10,
    clientWidth: 10,
  } as HTMLImageElement;
  const viewport = {} as HTMLDivElement;
  const owner = createImagePreview({
    image: () => image,
    viewport: () => viewport,
    name: () => "shot.png",
  });
  owner.source("https://example.test/shot.png");
  assertEquals(owner.state.tabUrl, "https://example.test/shot.png");
  owner.source("blob:https://otk.test/id");
  assertEquals(owner.state.tabUrl, "blob:https://otk.test/id");
  owner.source("blob:HTTPS://OTK.TEST:443/id");
  assertEquals(owner.state.tabUrl, "blob:https://otk.test/id");
  for (
    const invalid of [
      "https:///foo",
      "http://\\foo",
      "http:foo",
      "blob:invalid",
      "blob:   https://otk.test/id",
      "blob:https:///foo",
      "blob:https://user:pass@otk.test/id",
      "blob:https://otk.test/id?q=1",
    ]
  ) {
    owner.source(invalid);
    assertEquals(owner.state.tabUrl, undefined, invalid);
  }
});
