# upgrading

This is the release checklist for moving WebCodex to a newer Codex Desktop and
Codex CLI pair. The active workflow uses npm and `scripts/*.mjs`; do not use the
legacy shell scripts or Yarn commands.

## 1. capture the current patched tree

Start from a clean set of scratch directories and reproduce the currently pinned
version:

```bash
rm -rf scratch scratch-backup scratch-new-version-unmodified scratch-patched-inplace
nix develop --command npm ci
mv scratch scratch-backup
```

`scratch-backup` is the known-working old ASAR with all current patches applied.

## 2. update the Desktop version and fixed hash

Update these active version points:

1. `appVersion` and `codexZip.hash` in `default.nix`.
2. `APP_VERSION` and `APP_ARCHIVE_SHA256_BASE64` in
   `scripts/prepare.mjs`.
3. If the legacy `scripts/prepare` helper is retained, keep its version in sync
   even though npm does not call it.

Calculate the new Nix SRI hash from the exact pinned URL:

```bash
nix store prefetch-file --json \
  "https://persistent.oaistatic.com/codex-app-prod/ChatGPT-darwin-arm64-<APP_VERSION>.zip"
```

Copy the returned `hash` into `default.nix`, and copy the base64 payload after
`sha256-` into `APP_ARCHIVE_SHA256_BASE64`. Commit real fixed hashes, never
placeholders. Both `npm run prepare` and `nix build` must subsequently verify
the archive successfully.

## 3. capture the new unmodified patch base

Temporarily set the `patchNames` array in `scripts/prepare_asar.mjs` to `[]`.
Do not commit that temporary change. Then run:

```bash
nix develop --command npm run prepare:asar
cp -R scratch scratch-new-version-unmodified
```

The active extractor intentionally extracts `app.asar` plus its required
`app.asar.unpacked` companion, not the complete `.app` bundle. The temporary
`ChatGPT.app` tree is removed after ASAR extraction. The saved tree is the new
upstream ASAR after the same formatting step used by the patch workflow, but
before any WebCodex patches.

## 4. port and regenerate patches

Use these directories while porting:

- `scratch-backup`: old upstream version with the old patches applied.
- `scratch-new-version-unmodified`: formatted new upstream patch base.
- `scratch`: working copy of the new version.

Apply the intended changes directly to `scratch`, using the old patched tree for
context. Regenerate every affected file in `patches/` from a diff between
`scratch-new-version-unmodified/asar` and `scratch/asar`; do not hand-edit patch
hunks.

Restore the real `patchNames` array, save the in-place result and reproduce it
from the archive:

```bash
mv scratch scratch-patched-inplace
nix develop --command npm run prepare:asar
```

Diff `scratch-patched-inplace/asar` against the new `scratch/asar`. They should
match apart from explicitly understood generated metadata.

## 5. update the Codex CLI pin

`scripts/prepare_asar.mjs` does not create
`scratch/ChatGPT.app/Contents/Resources/codex`. On macOS ARM64, inspect the CLI
from the archive in a temporary directory instead:

```bash
nix develop
tmp_dir="$(mktemp -d)"
unzip -p "$HOSTED_CODEX_APP_ZIP" \
  ChatGPT.app/Contents/Resources/codex > "$tmp_dir/codex"
chmod +x "$tmp_dir/codex"
"$tmp_dir/codex" --version
rm -rf "$tmp_dir"
```

On another platform, obtain the matching CLI version from upstream release
metadata rather than attempting to execute the Darwin binary. Update `version`
and all four platform hashes in `nix/codex/default.nix`. Each npm artifact hash
can be obtained with:

```bash
nix store prefetch-file --json \
  "https://registry.npmjs.org/@openai/codex/-/codex-<VERSION>-<PLATFORM>.tgz"
```

Use `darwin-arm64`, `darwin-x64`, `linux-arm64` and `linux-x64` for
`<PLATFORM>`.

The npm package intentionally does not include this native CLI. Verify that an
unset `CODEX_CLI_PATH` resolves the new `codex` from `PATH`, and that the Nix
wrapper supplies the pinned store path. On Windows, test the native `codex.exe`;
a `.cmd` npm shim is not a supported stdio executable.

## 6. build and validate

Run a clean, hash-verified build and the server tests:

```bash
nix develop --command npm run build
nix develop --command npm test
nix build
```

On a Nix-capable release machine, also run the installed wrapper and inspect its
runtime closure to confirm that the pinned `codex` derivation is present.

Start the service with the required password and the newly pinned CLI:

```bash
CODEX_WEB_PASSWORD='upgrade-test-password' \
CODEX_WEB_VAULT_KEY='upgrade-test-vault-key' \
nix develop --command npm run server -- --host 127.0.0.1 --port 8214
```

Open <http://127.0.0.1:8214> and validate login, an existing thread, a new
workspace/thread, file preview/upload, and account/channel switching. Check both
the browser console and server log; a load stalled for more than a minute often
indicates an app-server protocol or patch mismatch.

Finally inspect the prepared runtime package without rerunning `prepare`:

```bash
nix develop --command npm pack --dry-run --json --ignore-scripts
```

The npm runtime tarball includes the prepared `scratch/asar` tree. Publicly
publishing it redistributes extracted Codex Desktop code and assets, so confirm
the applicable OpenAI terms and bundled third-party licenses before release.
