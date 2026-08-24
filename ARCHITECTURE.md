# architecture

WebCodex downloads a pinned Codex Desktop archive, extracts its Electron ASAR,
applies a small patch set and runs the resulting renderer in a normal browser.

## preparation and build

The active preparation path is the npm `prepare` lifecycle in
[package.json](./package.json):

1. [scripts/prepare.mjs](./scripts/prepare.mjs) uses
   `HOSTED_CODEX_APP_ZIP`, when set, or downloads the pinned `APP_VERSION`.
2. [scripts/prepare_asar.mjs](./scripts/prepare_asar.mjs) extracts
   `ChatGPT.app/Contents/Resources/app.asar` and its companion
   `app.asar.unpacked` tree into `scratch/asar`, then removes the temporary
   `ChatGPT.app` tree, copies the project assets, formats the files touched by
   patches and applies [patches](./patches) with `git apply`.
3. Vite builds the browser preload/shim and TypeScript builds the server.

`npm ci` and `npm install` run `prepare` automatically for a source checkout.
The extensionless shell scripts under `scripts/` are legacy helpers and are not
the npm build path.

The Nix development shell and package use the `codexZip` fetch in
[default.nix](./default.nix), whose URL and SRI hash are pinned together.
`scripts/prepare.mjs` verifies both downloaded and `HOSTED_CODEX_APP_ZIP`
archives against the same pinned SHA-256 before extraction. A version upgrade
must update both hash constants from the exact same archive.

The Codex CLI is a separate, platform-native runtime dependency and is not
copied from the Darwin Desktop archive into the npm package. Before listening,
[codex-cli.ts](./src/server/codex-cli.ts) validates `CODEX_CLI_PATH` or resolves
the native executable from Electron resources and `PATH`. The Nix package wraps
`webcodex` with its pinned, platform-specific Codex CLI as the default while
still allowing an explicit environment override.

## renderer and IPC

An Electron app normally has a Node-based main process and a renderer process
connected through a privileged [preload script]. WebCodex provides
[shim.ts](./src/browser/shim.ts) as the renderer-side Electron stand-in and
bundles it through [vite.browser.config.ts](./vite.browser.config.ts).
[webview-preload.patch](./patches/webview-preload.patch) connects that shim to
the upstream renderer entrypoint.

Most renderer-to-main IPC is transported over an authenticated WebSocket. A
small set of browser-specific operations, such as file upload and workspace
selection, is handled directly by [main.ts](./src/server/main.ts).

The server installs a module alias before loading the upstream Electron main
bundle. The stubs in [src/server/electron](./src/server/electron) implement only
the Electron surface needed by the web runtime; desktop-only native integrations
are not equivalent to running the original Electron application.

## profiles and runtime switching

The server owns one active runtime selection for the whole instance. Account and
channel profiles are stored by [profile-store.ts](./src/server/profile-store.ts),
projected into managed `CODEX_HOME` directories. Channel profiles always receive
separate `CODEX_SQLITE_HOME` directories. Account profiles are separate by
default, but the persisted account-task-sharing setting can project every
account into one selected task runtime and state directory. The selected
account credential is still read from its own encrypted profile and written
only to the active projection. Activating a profile updates the process
environment and asks the local stdio Codex app-server to restart.

The server-level system prompt is persisted as non-secret profile settings and
projected into every managed runtime as the Codex `developer_instructions`
configuration key. It augments rather than replaces Codex's built-in
instructions. Updating or clearing it regenerates the active `config.toml` and
restarts the local app-server.

Channel runtimes point the Codex Responses provider at a keyed loopback router
implemented by [channel-router.ts](./src/server/channel-router.ts). The router
keeps upstream credentials out of the app-server, applies per-channel retry and
timeout settings, selects ordered failover channels, tracks a small circuit
breaker and records bounded request summaries. A persisted, default-on setting
keeps retrying complete rounds after every candidate fails with a transport
error, HTTP 408, 429 or 5xx. The retry wait and active upstream fetch share the
client cancellation signal, so stopping a conversation or disconnecting ends
the loop; non-retryable authentication, validation and configuration failures
return immediately. For Chat Completions upstreams,
[channel-protocol.ts](./src/server/channel-protocol.ts) converts request,
non-streaming response and SSE tool-call shapes to the Responses protocol.
For Anthropic Messages upstreams,
[channel-anthropic.ts](./src/server/channel-anthropic.ts) additionally maps
Messages authentication, content/tool blocks, usage and SSE lifecycle events.
Conversion history for `previous_response_id` is bounded and process-local.

## distribution boundary

The downloaded ASAR is ignored by Git and is not stored in this source
repository. However, the npm runtime package intentionally includes the prepared
`scratch/asar` tree so that `npx` and global installs can start without running
the build scripts. Publishing that tarball therefore redistributes extracted
Codex Desktop code and assets. Anyone publishing it publicly must first confirm
that the applicable OpenAI terms and all bundled third-party licenses permit
that distribution; the source-time download model alone does not grant that
permission.

[preload script]: https://www.electronjs.org/docs/latest/tutorial/tutorial-preload
