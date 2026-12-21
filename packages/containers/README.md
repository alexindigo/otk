# @otk/containers

Owns one rootless Podman container around the stock OpenCode V2 harness. OTK
starts it, waits for authenticated readiness, supplies the stock adapter with a
private registration, and restarts a confirmed exited container. Shutdown only
detaches. Other's explicit Stop persists across OTK restarts; Start reuses the
stopped container when it matches the private launch snapshot (`otk/launch.json`
under the profile). A running container with unverified ownership, bind or
registration is never stopped or replaced by OTK. Session identifiers are
unchanged. Terminals open on the host by default; **New terminal in container**
opens a shell named `otk-oc-<key>`. This is an x86-64 Linux home pilot, not an
isolation boundary for untrusted tools or templates.

When the same template's launch settings change, Settings > Programs shows the
difference on the container's row. **Apply template changes (restarts the
container)** validates the edited template and refuses while sessions are busy.
It recreates only that profile's container, retaining the profile key, private
home, OpenCode database and digest. When a mutable image tag points to a
different local image (after a rebuild or `podman pull`), the row shows **Image
updated**. Edits and image updates never restart a container by themselves.
**Start** still uses the recorded launch, not the new template.

From an authenticated OTK client, call
`rpc.call("programs.container.applyTemplate", { instance: profileKey })` with
the `key` from the `programs` frame's `profiles` list. Check the active work in
the target container with the native `/api/session/active` endpoint first, not
the Settings row's total history count. This read is advisory: Apply checks
again, including OTK work still being admitted, and rejects with
`container-busy` and `Busy: N active sessions` before stopping anything.

The shipped `opencode-debian` template pins the Debian image, OpenCode 2.5.1 and
Claude Code 2.1.323. Existing 2.2.6 launches keep their saved version until
their template is applied. Additional templates live in
`$XDG_CONFIG_HOME/otk/templates/*.toml` (default `~/.config/otk/templates/`).

Templates without release tables are **bundled**. The image must include an
executable OpenCode 2.x binary at `/usr/local/lib/otk/opencode`. Do not make
this path a symlink to `/usr/local/bin/opencode`, where OTK mounts its CLI
wrapper. The image can supply Claude Code or other tools on its own `PATH`. OTK
records the version the server reports on startup; update the image to change
versions.

Templates with `[opencode]` are **injected**: OTK downloads and verifies the
OpenCode release and the optional `[claude]` release, then mounts those binaries
read-only. An optional top-level `kind = "bundled"` or `kind = "injected"`
asserts the kind. Bundled templates cannot declare release pins, and `[claude]`
requires `[opencode]`. Keep the top-level settings above the release tables:

```toml
name = "home" # home.toml
label = "Home workspaces"
image = "docker.io/library/buildpack-deps@sha256:43871fe79d288129dd83926d17113fc25c44a1ef5aef1244cea470c2cf7457a7"
network = "pasta" # Shipped default. "host" still shares the host network.
mounts = ["~/Projects", "~/Documents", "~/Builds", "~/TemporaryFiles"]
shared = ["~/.config/opencode", "~/.local/share/opencode-v2-plugins", "~/.local/state/opencode-v2"]
readonly = []
opencode_config = "~/.local/state/opencode-v2/overlay.json"
env = []

[opencode]
version = "2.5.1"
url = "https://github.com/anomalyco/opencode/releases/download/v2.5.1/opencode-linux-x64.tar.gz"
sha256 = "44fb9fb3de611c98ea42a1f5b5fc016952044f69afafd392b86f867b64291def"

# Optional
[claude]
version = "2.1.323"
url = "https://downloads.claude.ai/claude-code-releases/2.1.323/linux-x64/claude"
sha256 = "604d29a6869409106b6a1110bdadcc8b72e8654a5a865d23258f938a696e348e"
```

`mounts` and `shared` bind existing directories at the same paths. `readonly`
can bind an existing file or directory without granting write access. The
shipped `pasta` network gives each container its own IPv4 address in its network
namespace and publishes only OpenCode's server port on host IPv4 loopback.
Podman owns this publication for the container's lifetime, including when OTK
detaches. OpenCode's pasta server is an IPv4 listener; adding an `::1`
publication to this pasta recipe also prevents startup on Podman 5.4.2. Host LAN
services are reachable by their normal DNS names and addresses; no name
overrides are installed. Services bound only to host loopback are not reachable
in this mode. Pasta can map them to its gateway with `--map-gw`, which OTK does
not turn on. Existing templates keep their network mode.

The first workspace is the working directory. Both `mounts` and `shared` are
**read-write**; edits and rename-replacements to shared configuration appear on
both sides. `opencode_config`, if set, must name a file inside a mounted
directory. `env` accepts `KEY=VALUE` strings except reserved HOME, OpenCode
paths/password, and XDG keys. Use only trusted images and downloads.

### Edit paths in Settings

In **Settings > Programs > Templates**, add or remove paths for a user template.
Choose Read-write for workspaces, Shared (read-write) for live shared
configuration, or Read-only. Paths are absolute or start with `~/` on the
machine that runs OTK. OTK rewrites just that path list in the template file.
The shipped template is read-only.

For an exception, open **Paths** on a program or Other container row, or in
**Project settings > Execution** for a project's own container. Add a path for
just that instance, or remove and restore template paths for that instance.
Edits before the first start are saved for that row. A replacement instance
copies the previous instance's overrides once; later edits to a retained
instance do not affect its replacement. These changes do not edit a template.

Running containers are unchanged until you select **Apply template changes**.
Apply keeps the private home and refuses while the container is busy.

### Git configuration

Use `[git_config]` to set Git configuration for a container. Quote each full Git
key (the dots are part of the key) and use single-line strings for values:

```toml
[git_config]
"gpg.ssh.program" = "/usr/bin/ssh-keygen"
"gpg.ssh.defaultKeyCommand" = ""
"fetch.prune" = "true"
```

New launches default to `gpg.format = ssh`,
`gpg.ssh.program =
<HOME>/.local/bin/git-ssh-sign`, and that wrapper's
`--default-key` command to look up the current OTK pool key. OTK never enables
commit or tag signing by default; the repository or Git command decides whether
to sign. A request through the OTK wrapper fails if the checkout has no
effective OTK signing key.

An empty string removes that entry from OTK's configuration so Git can use its
normal config files. For example, set `"gpg.ssh.program" = ""` to let a repo use
its own signer path. Git receives the merged settings in `GIT_CONFIG_*`
variables, which take precedence over repo and user config without editing
either file. Use `git_config`, not `env`, for these variables. Changed settings
appear under **Apply template changes**; existing containers keep the old
settings until recreated. Keep credentials out of `git_config`.

For injected templates, OTK verifies HTTPS downloads before caching executables
under `$XDG_DATA_HOME/otk/releases/<opencode>-<claude>/` (`none` if Claude is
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
Claude login command is shown for injected templates with a `[claude]` pin.

For browser sign-in, use **Settings > Providers** from a browser on the same
machine as OTK. In `pasta` mode OTK briefly listens on both host loopback
addresses (`127.0.0.1` and `::1`) and forwards the callback to the redirect's
address inside the selected container. For `localhost` it tries IPv6 and IPv4 in
the container's resolution order, within one connect attempt. If another sign-in
holds that port, finish or cancel it first. `host` mode needs no relay. A
browser on another machine cannot deliver this loopback callback; use a
provider's device code or paste option when offered.

## Adapter execution inside a container

The runtime exposes the profile's container home and an epoch-scoped process
view. A new container start advances the in-memory epoch and retires the old
view. Attached commands use private stdin framing for arguments and environment;
they do not store per-exec secrets in Podman metadata. Detached spawn and
process adoption are not supported by this interim view.

OpenCode remains the default instance for new sessions. Antigravity is checked
in each running profile and can be selected from New session when both adapters
are connected. Sign in from Settings > Providers for the selected container.

The intended visual change is limited to the open New session menu attached to
the breadcrumb `+` button in a running multi-adapter profile. The single-adapter
button and the canonical visual scenes are unchanged.

## Bind the legacy Other profile to its OTK installation

Existing `instances/other` data is not adopted on startup. Confirm which OTK
installation owns it, then run this once as the same OS user and with the same
`HOME` and `XDG_DATA_HOME` as that installation:

```sh
otk bind-legacy-other /absolute/path/to/the/owning/otk/state
```

The argument is the existing OTK state directory, not the container data
directory. Repeating the same binding is safe; a different binding is refused.
The command does not start OTK, run Podman, or change the live container. Until
it is bound, the profile reports **Needs recovery** and is not attached or
modified. Restart the owning OTK to discover the binding; a running container is
reattached, and a stopped one waits for explicit use.

### Signing socket pilot

OTK checks each component of the private signing directory without following
symlinks and checks its ownership marker before creating each randomly named
Unix socket. A concurrent rename between those checks and creation can still
redirect creation to another location writable by the OTK user. Race-free socket
creation is a follow-up after authentication lands.
