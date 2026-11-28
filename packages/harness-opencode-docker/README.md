# @otk/harness-opencode-docker

Owns one rootless Podman container around the stock OpenCode V2 harness. OTK
starts it, waits for authenticated readiness, supplies the stock adapter with a
private registration, restarts an unexpectedly exited container and stops it on
shutdown. Session identifiers are unchanged. The terminal panel stays on the
host. This is an x86-64 Linux home pilot, not an isolation boundary for
untrusted tools or templates.

The shipped `opencode-debian` template pins the Debian image, OpenCode 2.2.6 and
Claude Code 2.1.323. Additional templates live in
`$XDG_CONFIG_HOME/otk/templates/*.toml` (default `~/.config/otk/templates/`).
Keep the top-level settings above the release tables in TOML:

```toml
name = "home" # home.toml
label = "Home workspaces"
image = "docker.io/library/buildpack-deps@sha256:43871fe79d288129dd83926d17113fc25c44a1ef5aef1244cea470c2cf7457a7"
network = "host" # Or "pasta" to publish only to loopback.
mounts = ["~/Projects", "~/Documents", "~/Builds", "~/TemporaryFiles"]
shared = ["~/.config/opencode", "~/.local/share/opencode-v2-plugins", "~/.local/state/opencode-v2"]
readonly = []
opencode_config = "~/.local/state/opencode-v2/overlay.json"
env = []

[opencode]
version = "2.2.6"
url = "https://github.com/anomalyco/opencode/releases/download/v2.2.6/opencode-linux-x64.tar.gz"
sha256 = "08bb21d6326ce740d91cce7ebe88a6536933f6e1e30353b91a06b01f25da306c"

# Optional
[claude]
version = "2.1.323"
url = "https://downloads.claude.ai/claude-code-releases/2.1.323/linux-x64/claude"
sha256 = "604d29a6869409106b6a1110bdadcc8b72e8654a5a865d23258f938a696e348e"
```

`mounts`, `shared`, and `readonly` bind existing directories at the same paths.
The first workspace is the working directory. Both `mounts` and `shared` are
**read-write**; edits and rename-replacements to shared configuration appear on
both sides. `opencode_config`, if set, must name a file inside a mounted
directory. `env` accepts `KEY=VALUE` strings except reserved HOME, OpenCode
paths/password, and XDG keys. Use only trusted images and downloads.

OTK verifies the HTTPS downloads before caching read-only executables under
`$XDG_DATA_HOME/otk/releases/<opencode>-<claude>/` (`none` if Claude is
omitted). Private OpenCode data and logins stay in
`$XDG_DATA_HOME/otk/instances/<key>/home/`; only the read-only CLI wrapper is
mounted from the adjacent `otk/` control directory. The default XDG data root is
`~/.local/share`. Keep each database with its WAL and SHM. Start and login hints
name the instance, not the host service:

```sh
podman exec -it otk-oc-other opencode auth login
podman exec -it otk-oc-other opencode
podman exec -it otk-oc-other claude auth login --claudeai
```

The wrapper connects login and the TUI to OTK's running server without using or
changing the host service policy (`~/.config/opencode/service.json`). The file
remains visible if its directory is shared, just like other shared files. The
Claude login command is available on templates with Claude Code.
