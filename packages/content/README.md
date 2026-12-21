# @otk/content

Harness-neutral conversion of markdown and unified patches into OTK protocol
shapes, incremental markdown reparsing and authoritative unfinished reply
buffers. No harness, sidecar, database, browser or UI is needed. OTK package
dependencies point only to `@otk/protocol`; parsing uses Marked 17.0.6 and diff
8.0.4.

The tokenizer treats EOF as a line ending when a fence interrupts a paragraph,
without inventing a newline in source coordinates. Complete and streaming parses
share that CommonMark boundary. Missing opening fences are never inferred from
intent; a genuinely empty fence pair remains empty.

## Public API

Import only `@otk/content`; `mod.ts` is the single public entry point. Output
types such as `Block`, `FileDiff`, `Message` and `ContentOp` belong to
`@otk/protocol`.

| API                                                     | Purpose                                                                                     |
| ------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| `markdown(text)`                                        | Convert GFM markdown into `Block[]`; HTML remains plain text                                |
| `splitSettled(text, streaming)`                         | Return immutable settled blocks and one raw, nonsemantic pending tail                       |
| `lex(text, links?)`, `blocks(tokens)`, `inline(tokens)` | Convert Marked tokens and retain reference definitions                                      |
| `parseDiff(patch)`                                      | Convert unified patches to `FileDiff[]` with status, counts and numbered hunk lines         |
| `StreamingMarkdown`                                     | Append or replace raw text and flush a `{ from, blocks }` suffix, retaining stable prefixes |
| `StreamBuffers`                                         | Own unfinished text and reply clocks across subscriptions, snapshots, replay and completion |

Apply a streaming flush by replacing the block array from `from`, not by
appending the returned blocks. `StreamBuffers` coalesces subscribed deltas at 50
ms, retains unobserved source and emits final authoritative content on
completion. Consumers supply `(sessionID, event)` callbacks; call `stop()` to
release buffers, clocks, subscriptions and pending timers.

Streaming parts carry a `StreamStamp`; block suffixes name their exact published
`baseVersion`. Observed source versions and published checkpoints are separate,
so multiple coalesced native deltas still append to the consumer's actual base.
`epoch(sessionID, epoch)` binds source authority to its transcript lifetime.
`checkpoint(sessionID, emit)` synchronously cancels pending flushes, advances
the parser checkpoint and publishes complete current replacements to all
existing viewers before a new page seals. A new viewer therefore cannot get
ahead of the next suffix's base while another viewer remains on an older
version.

`replacement(sessionID)` allocates replacement-only HTTP stamps from the same
generation clock without installing source in a stream buffer. A subsequent full
event seed therefore outranks the HTTP observation; only that event seed permits
future suffix appends. Recovery receipt never advances the output clock.

`StreamingMarkdown.snapshot()` and `finish()` borrow the same revisioned parsed
result used by `flush()`. Repeated reads at one source revision perform no
lexing or block conversion. Stable block objects survive appends; only the
unstable token suffix is reparsed, including reference-bearing prefixes until
late definitions can resolve them. CR/CRLF normalization processes each new raw
delta once and carries a split trailing CR. `text` is read-only; change source
through `append` or `replace`. A non-prefix replacement retires parser state.
Treat returned blocks as borrowed immutable values. Buffers, page overlays,
replay and completion consume that producer checkpoint rather than reparsing raw
source. Long unstable paragraphs or fences can still require reparsing their
growing suffix; the cache does not promise universal linear parsing.

`StreamingMarkdown.splitSettled(streaming)` borrows that incremental parse. A
streaming render can use only its settled top-level prefix; an unfinished table,
setext candidate, or other open container stays in a plain-text suffix. A
terminal render settles the full parse. Core publishes the suffix's source and
its first unsettled block slot alongside the existing exact block projection.
The display split does not rewrite native source, history, or copy data.

## Example

`StreamBuffers.finishPart(sessionID,messageID,shell,text)` accepts final native
source/metadata only for its matching active owner, returns the cached final
part without an appendable stamp, and retires its source/timer immediately. Both
native part-end and message-end completion use this same operation.

Within the OTK workspace, Deno resolves the package by its name:

```ts
import { markdown, parseDiff, StreamingMarkdown } from "@otk/content";

const heading = markdown("# Reusable content\n");
const files = parseDiff(
  "--- a/example.ts\n+++ b/example.ts\n@@ -1 +1 @@\n-old\n+new\n",
);
const stream = new StreamingMarkdown("# Reusable content\n\n");
stream.append("A streamed paragraph.");
const update = stream.flush();
console.log(heading, files[0].hunks, update);
```

Outside this workspace, map `@otk/content` and `@otk/protocol` to their local
checkout `mod.ts` files in your Deno imports, and preserve the parser dependency
mappings above. Packages are prepared for publication but have not been
published to JSR.

GFM task state is represented once by each list item's task/checked metadata.
Marked's checkbox token is not converted into an extra prose paragraph; literal
bracket text and code remain ordinary content. Complete and streaming conversion
share that mapping.

Run `deno task check` and `deno task test` in this directory. Workspace
`deno task test:unit` includes these package tests; `deno task test:reuse` also
exercises a standalone markdown/patch consumer through the public entry.

License: LGPL-3.0-only; see [LICENSE](./LICENSE). Source files retain their SPDX
headers.
