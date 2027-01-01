// SPDX-License-Identifier: LGPL-3.0-only
import "./Blocks.css" with { type: "text" };
import ScrollRegion from "./ScrollRegion.tsx";
import {
  createContext,
  createEffect,
  createMemo,
  createSignal,
  createUniqueId,
  For,
  Match,
  onCleanup,
  Show,
  Switch,
  untrack,
  useContext,
} from "solid-js";
import { dynamic } from "@solidjs/web";
import type { Block, Inline, PendingMarkdown } from "@otk/protocol";
import {
  blockquoteCopyText,
  hrefPath,
  pathSegments,
  safeExternalHref,
  textRuns,
} from "@otk/client";
import CodeBlock from "./CodeBlock.tsx";
import InlineImage from "./InlineImage.tsx";
import Link from "./Link.tsx";
import TaskMarker from "./TaskMarker.tsx";
import ActionButton from "./ActionButton.tsx";
import { CheckIcon, CopyIcon } from "./ChromeIcons.tsx";
import { copyConfirmation } from "../clipboard.ts";
import { ownedCommand, useCommandPorts } from "../keyboard/context.tsx";
import { copyBlockquote, showBlockquoteCopy } from "./blockquote-copy.ts";
import { ContentWindow } from "./VirtualList.tsx";
import PathLink, { PathContext } from "./PathLink.tsx";
import { usePathSemantics } from "./PathProvider.tsx";
import { contextTarget } from "./context-target.ts";
import { TEXT_SNIPPET } from "../features/content-target.ts";
import { useContentIdentity } from "../features/transcript-context.tsx";
import { framePublication } from "../features/frame-publication.ts";
import {
  createLiveRevealController,
  type PendingReveal,
  pendingRevealLength,
  prefersReducedMotion,
  reconcilePendingAdvance,
  resolveLiveEdgeBlocks,
  snapLiveRevealBoundary,
} from "../features/live-reveal.ts";
import {
  proseContentKeys,
  type ProseRecord,
  retainProseRecords,
} from "./prose-records.ts";

function ProseRows<T>(props: {
  items: readonly T[];
  render(item: () => T, index: number): import("solid-js").Element;
}) {
  const records = createMemo((previous?: readonly ProseRecord<T>[]) =>
    retainProseRecords(props.items, previous)
  );
  return (
    <For each={records()} keyed={(item) => item.index}>
      {(item) => props.render(() => item().value, item().index)}
    </For>
  );
}
const blockOf = <K extends Block["b"]>(block: Block, kind: K) =>
  block.b === kind ? block as Block & { b: K } : undefined;
const inlineOf = <K extends Inline["i"]>(inline: Inline, kind: K) =>
  inline.i === kind ? inline as Inline & { i: K } : undefined;
export function Inlines(props: { items: Inline[] }) {
  const context = useContext(PathContext);
  return (
    <For
      each={context && !context.inLink ? textRuns(props.items) : props.items}
      keyed={false}
    >
      {(item) => <InlineView item={item()} />}
    </For>
  );
}
type InlineProps<K extends Inline["i"]> = { item: Inline & { i: K } };
const TableWrap = createContext(false);
function InlineText(props: { text: string; breakAtSlashes?: boolean }) {
  const table = useContext(TableWrap);
  // Give paths soft breaks without changing their text or waiting for file.stat.
  return (
    <Show when={table || props.breakAtSlashes} fallback={props.text}>
      <For each={props.text.split(/(?<=[/\\])(?=[^\s/\\])/u)} keyed={false}>
        {(chunk, index) => <>{index > 0 && <wbr />}{chunk()}</>}
      </For>
    </Show>
  );
}
function TextInline(props: InlineProps<"text">) {
  const context = useContext(PathContext);
  if (!context || context.inLink) return <InlineText text={props.item.text} />;
  return (
    <For
      each={pathSegments(
        props.item.text,
        context.prompt ? "prompt" : "prose",
        context.style,
      )}
      keyed={false}
    >
      {(segment) => (
        <Show
          when={segment().mention}
          fallback={<InlineText text={segment().text} />}
        >
          {(mention) => (
            <PathLink mention={mention()}>
              <InlineText
                text={segment().text}
                breakAtSlashes={"path" in mention()}
              />
            </PathLink>
          )}
        </Show>
      )}
    </For>
  );
}
function CodeInline(props: InlineProps<"code">) {
  const context = useContext(PathContext);
  const identity = useContentIdentity();
  const target = contextTarget(() => ({
    kind: TEXT_SNIPPET,
    data: { ...identity, snippet: props.item.text },
  }));
  const code = (breakAtSlashes = false) => (
    <code class="otk-prose-code" ref={target}>
      <InlineText text={props.item.text} breakAtSlashes={breakAtSlashes} />
    </code>
  );
  return (
    <Show
      when={context && !context.inLink &&
        pathSegments(props.item.text, "code", context.style)[0]?.mention}
      fallback={code()}
    >
      {(mention) => (
        <PathLink mention={mention()}>{code("path" in mention())}</PathLink>
      )}
    </Show>
  );
}
function StrongInline(props: InlineProps<"strong">) {
  return (
    <strong class="otk-prose-strong">
      <Inlines items={props.item.inline} />
    </strong>
  );
}
function EmInline(props: InlineProps<"em">) {
  return (
    <em class="otk-prose-em">
      <Inlines items={props.item.inline} />
    </em>
  );
}
function DelInline(props: InlineProps<"del">) {
  return (
    <del class="otk-prose-del">
      <Inlines items={props.item.inline} />
    </del>
  );
}
function LinkInline(props: InlineProps<"link">) {
  const context = useContext(PathContext);
  const label = () => (
    <PathContext
      value={{
        get streaming() {
          return !!context?.streaming;
        },
        inLink: true,
      }}
    >
      <Inlines items={props.item.inline} />
    </PathContext>
  );
  const path = () =>
    context && !context.inLink
      ? hrefPath(props.item.href, context.style)
      : undefined;
  const external = () => safeExternalHref(props.item.href);
  return (
    <Show
      when={path()}
      fallback={
        <Show when={external()} fallback={label()}>
          {(href) => (
            <Link
              description="Link - open this destination in a new tab."
              class="otk-prose-link"
              href={href()}
              newTab
            >
              {label()}
            </Link>
          )}
        </Show>
      }
    >
      {(mention) => <PathLink mention={mention()}>{label()}</PathLink>}
    </Show>
  );
}
function ImageInline(props: InlineProps<"image">) {
  return (
    <InlineImage
      src={props.item.src}
      alt={props.item.alt}
      picture={props.item.picture}
    />
  );
}
function BreakInline() {
  return <br />;
}
function InlineView(props: { item: Inline }) {
  return (
    <Switch>
      <Match when={inlineOf(props.item, "text")}>
        {(item) => <TextInline item={item()} />}
      </Match>
      <Match when={inlineOf(props.item, "code")}>
        {(item) => <CodeInline item={item()} />}
      </Match>
      <Match when={inlineOf(props.item, "strong")}>
        {(item) => <StrongInline item={item()} />}
      </Match>
      <Match when={inlineOf(props.item, "em")}>
        {(item) => <EmInline item={item()} />}
      </Match>
      <Match when={inlineOf(props.item, "del")}>
        {(item) => <DelInline item={item()} />}
      </Match>
      <Match when={inlineOf(props.item, "link")}>
        {(item) => <LinkInline item={item()} />}
      </Match>
      <Match when={inlineOf(props.item, "image")}>
        {(item) => <ImageInline item={item()} />}
      </Match>
      <Match when={inlineOf(props.item, "break")}>
        <BreakInline />
      </Match>
    </Switch>
  );
}
function Paragraph(
  props: { block: Block & { b: "paragraph" }; compact?: boolean },
) {
  const paragraph = () => (
    <p class="otk-prose-paragraph">
      <Inlines items={props.block.inline} />
    </p>
  );
  return (
    <Show when={props.compact} fallback={paragraph()}>
      <ScrollRegion axis="x" horizontalTrack="in-flow">
        {paragraph()}
      </ScrollRegion>
    </Show>
  );
}
function Heading(props: { block: Block & { b: "heading" } }) {
  const Tag = dynamic(() =>
    `h${props.block.level}` as "h1" | "h2" | "h3" | "h4" | "h5" | "h6"
  );
  return (
    <Tag class="otk-prose-heading">
      <Inlines items={props.block.inline} />
    </Tag>
  );
}
function Code(
  props: {
    block: Block & { b: "code" };
    streaming?: boolean;
    conceal?: boolean;
  },
) {
  return (
    <CodeBlock
      source={{
        kind: "fence",
        text: props.block.text,
        lang: props.block.lang,
        streaming: props.streaming,
      }}
      reveal={props.conceal === false}
    />
  );
}
function List(props: { block: Block & { b: "list" }; conceal?: boolean }) {
  const Tag = dynamic(() => props.block.ordered ? "ol" : "ul");
  return (
    <Tag
      class="otk-prose-list"
      start={props.block.ordered ? props.block.start : undefined}
    >
      <ProseRows
        items={props.block.items}
        render={(item) => (
          <li class={item().task ? "otk-prose-task-item" : undefined}>
            <Show when={item().task}>
              <TaskMarker
                class="otk-prose-task-marker"
                done={!!item().checked}
              />
            </Show>
            <BlockList blocks={item().blocks} conceal={props.conceal} />
          </li>
        )}
      />
    </Tag>
  );
}
const InQuote = createContext(false);
function QuoteCopy(props: { text: string }) {
  const ports = useCommandPorts();
  const [copied, setCopied] = createSignal("");
  const confirmation = copyConfirmation(setCopied);
  let active = true;
  onCleanup(() => {
    active = false;
    confirmation.stop();
  });
  function copyQuote() {
    const text = props.text;
    return copyBlockquote(text, () => {
      if (active) confirmation.copied(text);
    });
  }
  const instance = createUniqueId();
  const copy = ownedCommand(ports, {
    id: `blockquote.copy@${instance}`,
    name: "blockquote.copy",
    instance,
    title: "Copy quote",
    category: "Controls",
    scope: "control",
    run: copyQuote,
  });
  const control = ports.commands.control(
    copy.commandId,
    undefined,
    {
      target: { label: "Quoted passage" },
      shown: () => true,
      unshown: "The quoted passage was not copied.",
      recovery: "Select the quoted text and copy it manually.",
    },
  );
  return (
    <span class="otk-prose-quote-actions">
      <ActionButton
        class={`otk-icon-button otk-prose-quote-copy${
          copied() === props.text ? " is-done" : ""
        }`}
        action={control}
        label="Copy quote"
        tooltip="Copy quote"
      >
        <Show when={copied() === props.text} fallback={<CopyIcon />}>
          <CheckIcon />
        </Show>
      </ActionButton>
      <span class="otk-prose-quote-confirmation" role="status">
        {copied() === props.text ? "Copied" : ""}
      </span>
    </span>
  );
}
function Quote(props: { block: Block & { b: "quote" }; conceal?: boolean }) {
  const nested = useContext(InQuote);
  const paths = useContext(PathContext);
  const text = createMemo(() => blockquoteCopyText(props.block.blocks));
  const copyable = () => showBlockquoteCopy(text(), nested, !!paths?.prompt);
  return (
    <blockquote class="otk-prose-quote">
      <div class="otk-prose-quote-body">
        <InQuote value>
          <BlockList blocks={props.block.blocks} conceal={props.conceal} />
        </InQuote>
      </div>
      <Show when={copyable()}>
        <QuoteCopy text={text()} />
      </Show>
    </blockquote>
  );
}
function Table(props: { block: Block & { b: "table" } }) {
  return (
    <TableWrap value>
      <ScrollRegion axis="x" horizontalTrack="in-flow" class="otk-table-scroll">
        <table>
          <thead>
            <tr>
              <ProseRows
                items={props.block.header}
                render={(cell, index) => (
                  <th
                    style={{ "text-align": props.block.align[index] ?? "left" }}
                  >
                    <Inlines items={cell()} />
                  </th>
                )}
              />
            </tr>
          </thead>
          <tbody>
            <ProseRows
              items={props.block.rows}
              render={(row) => (
                <tr>
                  <ProseRows
                    items={row()}
                    render={(cell, index) => (
                      <td
                        style={{
                          "text-align": props.block.align[index] ?? "left",
                        }}
                      >
                        <Inlines items={cell()} />
                      </td>
                    )}
                  />
                </tr>
              )}
            />
          </tbody>
        </table>
      </ScrollRegion>
    </TableWrap>
  );
}
function Rule() {
  return <hr class="otk-prose-rule" />;
}
function BlockView(
  props: {
    block: Block;
    streaming?: boolean;
    conceal?: boolean;
    compact?: boolean;
  },
) {
  return (
    <Switch>
      <Match when={blockOf(props.block, "paragraph")}>
        {(block) => <Paragraph block={block()} compact={props.compact} />}
      </Match>
      <Match when={blockOf(props.block, "heading")}>
        {(block) => <Heading block={block()} />}
      </Match>
      <Match when={blockOf(props.block, "code")}>
        {(block) => (
          <Code
            block={block()}
            streaming={props.streaming}
            conceal={props.conceal}
          />
        )}
      </Match>
      <Match when={blockOf(props.block, "list")}>
        {(block) => <List block={block()} conceal={props.conceal} />}
      </Match>
      <Match when={blockOf(props.block, "quote")}>
        {(block) => <Quote block={block()} conceal={props.conceal} />}
      </Match>
      <Match when={blockOf(props.block, "table")}>
        {(block) => <Table block={block()} />}
      </Match>
      <Match when={blockOf(props.block, "rule")}>
        <Rule />
      </Match>
    </Switch>
  );
}
function BlockList(
  props: { blocks: Block[]; streaming?: boolean; conceal?: boolean },
): import("solid-js").Element {
  return (
    <ProseRows
      items={props.blocks}
      render={(block, index) => (
        <BlockView
          block={block()}
          streaming={props.streaming && index === props.blocks.length - 1}
          conceal={props.conceal}
        />
      )}
    />
  );
}

/** Own prose paint and presentation; recursive blocks share this single boundary. */
export default function Blocks(props: {
  blocks: Block[];
  /** Text parts publish one exact block array and its open display edge. */
  pending?: PendingMarkdown;
  settledMarkdown?: boolean;
  streaming?: boolean;
  conceal?: boolean;
  prompt?: boolean;
}): import("solid-js").Element {
  const paths = usePathSemantics();
  const body = createMemo(() => ({
    blocks: props.blocks,
    pending: props.pending,
  }));
  const [live, setLive] = createSignal(body());
  const publication = framePublication<ReturnType<typeof body>>(
    setLive,
    (callback) => requestAnimationFrame(callback),
    (handle) => cancelAnimationFrame(handle),
  );
  createEffect(
    () => [body(), !!props.streaming] as const,
    ([value, streaming]) => {
      publication.update(value, streaming && !props.settledMarkdown);
    },
  );
  onCleanup(publication.clear);
  const shown = () =>
    props.streaming && !props.settledMarkdown ? live() : body();
  const targetChars = createMemo(() => {
    const { blocks, pending } = shown();
    return pendingRevealLength({ allBlocks: blocks, pending });
  });
  const [revealedChars, setRevealedChars] = createSignal(targetChars());
  const [animateEdge, setAnimateEdge] = createSignal(false);
  const reveal = createLiveRevealController({
    publish(chars, animate) {
      setRevealedChars(chars);
      setAnimateEdge(animate);
    },
    request: (callback) => requestAnimationFrame(callback),
    cancel: (handle) => cancelAnimationFrame(handle),
    now: () => performance.now(),
    reducedMotion: prefersReducedMotion,
    snap: (chars) =>
      snapLiveRevealBoundary({
        allBlocks: shown().blocks,
        pending: shown().pending,
      }, chars),
  });
  let previousPending: PendingReveal | undefined;
  createEffect(
    () => [shown(), targetChars(), !!props.streaming] as const,
    ([value, chars, streaming]) => {
      const next = { allBlocks: value.blocks, pending: value.pending };
      const baseline = previousPending?.pending?.from !== value.pending?.from ||
          previousPending?.pending && value.pending &&
            !value.pending.text.startsWith(previousPending.pending.text)
        ? reconcilePendingAdvance(previousPending, next, revealedChars())
        : undefined;
      previousPending = next;
      reveal.update(chars, streaming, baseline);
    },
  );
  onCleanup(reveal.clear);
  const edge = createMemo(() =>
    resolveLiveEdgeBlocks({
      allBlocks: shown().blocks,
      pending: shown().pending,
      revealedChars: revealedChars(),
      streaming: !!props.streaming,
    })
  );
  const blocks = () => edge().settled;
  const contentKey = proseContentKeys<Block>();
  const records = createMemo((previous?: readonly ProseRecord<Block>[]) =>
    retainProseRecords(blocks(), previous)
  );
  return (
    <div
      class={["otk-text", {
        "otk-prose-unconcealed": props.conceal === false,
        "otk-prose-compact": props.prompt,
      }]}
    >
      <ContentWindow
        items={records()}
        key={(row) =>
          props.settledMarkdown ? contentKey(row) : String(row.index)}
        label="Source blocks"
        render={(row) => {
          const streaming = createMemo(() =>
            !props.settledMarkdown && !!props.streaming &&
            row().index === blocks().length - 1
          );
          return (
            <div
              class={["otk-prose-block", {
                "is-compact-start": row().index === 0,
                "is-compact-end": row().index === blocks().length - 1 &&
                  !edge().hasLiveEdge,
              }]}
            >
              <PathContext
                value={{
                  get streaming() {
                    return streaming();
                  },
                  get style() {
                    return paths()?.style;
                  },
                  get prompt() {
                    return props.prompt;
                  },
                }}
              >
                <BlockView
                  block={row().value}
                  streaming={streaming()}
                  conceal={props.conceal}
                  compact={props.prompt}
                />
              </PathContext>
            </div>
          );
        }}
      />
      <Show when={props.settledMarkdown}>
        <div
          data-markdown-pending=""
          hidden={!edge().hasLiveEdge}
          class={["otk-prose-pending otk-prose-live-edge", {
            "is-revealing": !!props.streaming,
          }]}
        >
          <PathContext
            value={{
              get streaming() {
                return !!props.streaming;
              },
              get style() {
                return paths()?.style;
              },
              get prompt() {
                return props.prompt;
              },
            }}
          >
            <ProseRows
              items={edge().liveEdge}
              render={(block, index) => {
                const ink = untrack(animateEdge);
                return (
                  <div
                    class={["otk-prose-block", {
                      "is-live-ink": ink,
                      "is-compact-start": blocks().length === 0 && index === 0,
                      "is-compact-end": index === edge().liveEdge.length - 1,
                    }]}
                  >
                    <BlockView
                      block={block()}
                      streaming={!!props.streaming}
                      conceal={props.conceal}
                      compact={props.prompt}
                    />
                  </div>
                );
              }}
            />
          </PathContext>
        </div>
      </Show>
    </div>
  );
}
