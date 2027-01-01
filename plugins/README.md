# Built-in plugins

OTK embeds this directory in compiled binaries. Each plugin has its own folder,
a schema-v1 `manifest.json`, and plain ESM JavaScript exporting `activate(ctx)`.
User plugins live separately in the per-port state directory and need explicit
approval. Built-in and user installations never share consent or private data.

See the [Plugin Foundation v1 API reference](../docs/plugins.md) for manifests,
the worker context, supervision events, approval and protocol details.
