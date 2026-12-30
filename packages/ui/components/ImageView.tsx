// SPDX-License-Identifier: LGPL-3.0-only
import "./ImageView.css" with { type: "text" };
import { createEffect, createSignal, Show } from "solid-js";
import { solidState } from "../state/binding.ts";
import Link from "./Link.tsx";
import ImageAction, { ImageSegment } from "./ImageAction.tsx";
import ScrollRegion from "./ScrollRegion.tsx";
import { imageFactsLine, type ImageRead } from "@otk/client";
import ImageThumbnail from "./ImageThumbnail.tsx";
import {
  createImagePreview,
  useImagePreviewObservation,
} from "./image-preview.ts";
export default function ImageView(
  props: {
    src: string;
    name: string;
    credentialed?: boolean;
    read: ImageRead;
    openTab?: boolean;
    metadata?: { mime: string; size?: number };
  },
) {
  let viewport!: HTMLDivElement;
  const [image, setImage] = createSignal<HTMLImageElement>();
  const zoom = createImagePreview({
    image: () => image()!,
    viewport: () => viewport,
    name: () => props.name,
    factory: solidState,
  });
  createEffect(() => props.src, zoom.source);
  useImagePreviewObservation(() => viewport, image);
  createEffect(() => props.read, (read) => read.retain());
  return (
    <div class="otk-image-view">
      <Show when={props.metadata}>
        {(metadata) => (
          <p class="otk-image-facts">
            {imageFactsLine({
              ...metadata(),
              width: zoom.state.width,
              height: zoom.state.height,
            })}
          </p>
        )}
      </Show>
      <div class="otk-image-controls" role="group" aria-label="Image zoom">
        <ImageSegment
          class="otk-image-zoom-button"
          label="Fit"
          selected={zoom.state.scale === null}
          description="Fit - fit the image in the preview."
          run={() => zoom.size(null)}
        >
          Fit
        </ImageSegment>
        <ImageAction
          class="otk-image-zoom-button otk-icon-button"
          label="Zoom out"
          description="Zoom out - make the image smaller."
          enabled={zoom.ready}
          run={() => zoom.scaleBy(0.8)}
        >
          <svg viewBox="0 0 16 16" aria-hidden="true">
            <circle cx="6.5" cy="6.5" r="4" />
            <path d="M5 6.5h3m1.5 3 4 4" />
          </svg>
        </ImageAction>
        <ImageAction
          class="otk-image-zoom-button otk-icon-button"
          label="Zoom in"
          description="Zoom in - make the image larger."
          enabled={zoom.ready}
          run={() => zoom.scaleBy(1.25)}
        >
          <svg viewBox="0 0 16 16" aria-hidden="true">
            <circle cx="6.5" cy="6.5" r="4" />
            <path d="M5 6.5h3m-1.5-1.5v3m3 1.5 4 4" />
          </svg>
        </ImageAction>
        <ImageSegment
          class="otk-image-zoom-button"
          label="Actual size"
          selected={zoom.state.scale === 1}
          description="Actual size - show the image at 100%."
          enabled={zoom.ready}
          run={() => zoom.size(1)}
        >
          Actual size
        </ImageSegment>
        <Show when={props.openTab !== false}>
          <Show
            when={zoom.state.tabUrl}
            fallback={
              <ImageAction
                label="Open in new tab"
                class="otk-image-open-tab"
                description="Open in new tab - show this image in a browser tab."
                run={zoom.openTab}
              >
                Open in new tab
              </ImageAction>
            }
          >
            {(url) => (
              <Link
                class="otk-image-open-tab"
                href={url()}
                newTab
                description="Open in new tab - show this image in a browser tab."
              >
                Open in new tab
              </Link>
            )}
          </Show>
        </Show>
      </div>
      <ScrollRegion
        frameClass="otk-image-scroll"
        class="otk-image-viewport"
        data-zoomed={zoom.state.scale !== null || undefined}
        data-panning={!!zoom.state.drag || undefined}
        ref={viewport}
        onGeometry={zoom.geometry}
        control={zoom.control}
        onPointerDown={zoom.startPan}
        onPointerMove={zoom.pan}
        onLostPointerCapture={zoom.endPan}
      >
        <ImageThumbnail
          ref={setImage}
          state={props.read.state}
          alt={props.name}
          draggable={false}
          progress
          onDemand={props.read.start}
          onLoad={(attempt) => {
            props.read.loaded(attempt);
            zoom.loaded();
          }}
          onError={(attempt) => props.read.failed(attempt)}
          width={zoom.state.scale === null
            ? undefined
            : Math.round(zoom.state.width * zoom.state.scale)}
          height={zoom.state.scale === null
            ? undefined
            : Math.round(zoom.state.height * zoom.state.scale)}
        />
      </ScrollRegion>
    </div>
  );
}
