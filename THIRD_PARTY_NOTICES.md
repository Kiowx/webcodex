# Third-party notices

This project contains an MIT-licensed Electron-to-browser bridge, patch
workflow and Codex Desktop integration. The corresponding copyright and
permission notice is preserved in `LICENSE`.

The channel-switching behavior was informed by the public behavior and data
flow of `farion1231/cc-switch` (MIT) and by OpenAI's public Codex configuration
documentation. No source files from CC Switch were copied.

The account-switching requirements were researched against
`jlcodes99/cockpit-tools` (CC BY-NC-SA 4.0). The implementation in this
repository is an independent clean-room TypeScript design. It does not copy
Cockpit's Rust/Tauri implementation, browser DTOs, localStorage behavior or
credential export code.

Codex Desktop assets are downloaded from OpenAI during the prepare step and are
not committed to this source repository. The self-contained npm/Nix runtime
artifacts produced by the current packaging flow do include the extracted,
patched ASAR tree. Before distributing those artifacts, independently confirm
that the applicable OpenAI terms and bundled third-party licenses permit that
distribution. The MIT license in this repository covers this project's own
source; it does not relicense upstream Codex Desktop assets.
