import { spawn } from "node:child_process";
import fs from "node:fs";
import fsPromises from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { extractAll } from "@electron/asar";
import sharp from "sharp";

const scriptDirectory = path.dirname(fileURLToPath(import.meta.url));
const defaultProjectRoot = path.resolve(scriptDirectory, "..");
const APP_ASAR_ENTRY = "ChatGPT.app/Contents/Resources/app.asar";
const APP_ASAR_UNPACKED_ENTRY = `${APP_ASAR_ENTRY}.unpacked`;

function run(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      stdio: "inherit",
      windowsHide: true,
    });
    child.once("error", reject);
    child.once("exit", (code, signal) => {
      if (code === 0) {
        resolve();
        return;
      }
      reject(
        new Error(
          `${command} failed${signal ? ` with ${signal}` : ` with exit code ${code}`}`,
        ),
      );
    });
  });
}

async function extractAppAsar(archivePath, scratchRoot) {
  await fsPromises.mkdir(scratchRoot, { recursive: true });
  if (process.platform === "win32") {
    await run("tar", [
      "-xf",
      archivePath,
      "-C",
      scratchRoot,
      APP_ASAR_ENTRY,
      APP_ASAR_UNPACKED_ENTRY,
    ]);
    return;
  }
  try {
    await run("unzip", [
      "-o",
      archivePath,
      APP_ASAR_ENTRY,
      `${APP_ASAR_UNPACKED_ENTRY}/*`,
      "-d",
      scratchRoot,
    ]);
  } catch (unzipError) {
    try {
      await run("tar", [
        "-xf",
        archivePath,
        "-C",
        scratchRoot,
        APP_ASAR_ENTRY,
        APP_ASAR_UNPACKED_ENTRY,
      ]);
    } catch {
      throw unzipError;
    }
  }
}

function patchedFiles(projectRoot) {
  const patchDirectory = path.join(projectRoot, "patches");
  const values = new Set();
  for (const name of fs.readdirSync(patchDirectory)) {
    if (!name.endsWith(".patch")) continue;
    const content = fs.readFileSync(path.join(patchDirectory, name), "utf8");
    for (const match of content.matchAll(/^\+\+\+ b\/(.+)$/gm)) {
      if (match[1])
        values.add(path.join(projectRoot, "scratch", "asar", match[1]));
    }
  }
  return [...values].sort();
}

function prettierHeapSizeMb() {
  const configured = process.env.CODEX_WEB_PRETTIER_HEAP_MB?.trim();
  if (!configured) {
    // The 26.721.30844 app-initial bundle needs more than 1 GiB while
    // Prettier holds its parsed AST. This is only a ceiling; V8 does not
    // reserve the full amount up front.
    return 4096;
  }
  if (!/^\d+$/.test(configured)) {
    throw new Error("CODEX_WEB_PRETTIER_HEAP_MB must be an integer");
  }
  const parsed = Number(configured);
  if (!Number.isSafeInteger(parsed) || parsed < 512 || parsed > 8192) {
    throw new Error(
      "CODEX_WEB_PRETTIER_HEAP_MB must be between 512 and 8192",
    );
  }
  return parsed;
}

export async function prepareAsar({
  archivePath,
  projectRoot = defaultProjectRoot,
}) {
  const scratchRoot = path.join(projectRoot, "scratch");
  const extractedAppAsar = path.join(
    scratchRoot,
    "ChatGPT.app",
    "Contents",
    "Resources",
    "app.asar",
  );
  const asarRoot = path.join(scratchRoot, "asar");
  const expectedAsarRoot = path.resolve(projectRoot, "scratch", "asar");
  if (path.resolve(asarRoot) !== expectedAsarRoot) {
    throw new Error(`Unsafe ASAR output path: ${asarRoot}`);
  }

  const extractedAppRoot = path.join(scratchRoot, "ChatGPT.app");
  await fsPromises.rm(asarRoot, { recursive: true, force: true });
  await fsPromises.rm(extractedAppRoot, { recursive: true, force: true });
  await extractAppAsar(archivePath, scratchRoot);
  try {
    extractAll(extractedAppAsar, asarRoot);
  } catch (error) {
    await fsPromises.rm(asarRoot, { recursive: true, force: true });
    throw error;
  } finally {
    await fsPromises.rm(extractedAppRoot, {
      recursive: true,
      force: true,
    });
  }
  await fsPromises.cp(
    path.join(projectRoot, "assets"),
    path.join(asarRoot, "webview"),
    { recursive: true, force: true },
  );

  const sourceIcon = path.join(
    asarRoot,
    "webview",
    "assets",
    "app-D0g8sCle.png",
  );
  const targetIcon = path.join(
    asarRoot,
    "webview",
    "assets",
    "pwa-icon-512.png",
  );
  await sharp(sourceIcon)
    .resize(384, 384, { fit: "inside" })
    .flatten({ background: "white" })
    .extend({ top: 64, bottom: 64, left: 64, right: 64, background: "white" })
    .removeAlpha()
    .png()
    .toFile(targetIcon);

  const prettierBin = path.join(
    projectRoot,
    "node_modules",
    "prettier",
    "bin",
    "prettier.cjs",
  );
  const emptyPrettierIgnore = path.join(scratchRoot, ".prettierignore-empty");
  await fsPromises.writeFile(emptyPrettierIgnore, "", { mode: 0o600 });
  const prettierHeapMb = prettierHeapSizeMb();
  for (const patchedFile of patchedFiles(projectRoot)) {
    await run(
      process.execPath,
      [
        `--max-old-space-size=${prettierHeapMb}`,
        prettierBin,
        "--ignore-path",
        emptyPrettierIgnore,
        "--ignore-unknown",
        "--write",
        patchedFile,
      ],
      { cwd: projectRoot },
    );
  }

  const patchNames = [
    "webview-remove-csp",
    "webview-style",
    "webview-safe-header-left",
    "webview-preload",
    "webview-favicon",
    "webview-pwa",
    "webview-thread-title",
    "webview-initial-route",
    "webview-electron-shim-close-sidebar",
    "webview-prosemirror-inputmode",
    "webview-use-atfs-for-local-files",
    "webview-statsig-override-adapter",
    "webview-prompt-search-param",
    "webview-skip-onboarding-for-external-auth",
    "preload-disable-device-check",
    "sentry-disable-shell",
    "sentry-disable-webview",
  ];
  for (const name of patchNames) {
    await run(
      "git",
      [
        "apply",
        "--ignore-space-change",
        "--unsafe-paths",
        `--directory=${path.relative(projectRoot, asarRoot).replaceAll("\\", "/")}`,
        path.join("patches", `${name}.patch`).replaceAll("\\", "/"),
      ],
      { cwd: projectRoot },
    );
  }

  await fsPromises.rm(path.join(asarRoot, "node_modules", "better-sqlite3"), {
    recursive: true,
    force: true,
  });
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const archivePath =
    process.argv[2] || process.env.HOSTED_CODEX_APP_ZIP?.trim();
  if (archivePath) {
    await prepareAsar({ archivePath: path.resolve(archivePath) });
  } else {
    const existingAsarPackage = path.join(
      defaultProjectRoot,
      "scratch",
      "asar",
      "package.json",
    );
    try {
      await fsPromises.access(existingAsarPackage);
      process.stdout.write(
        "[prepare:asar] reusing the existing scratch/asar tree; run npm run prepare to extract a fresh archive\n",
      );
    } catch {
      throw new Error(
        "No prepared scratch/asar tree found. Run npm run prepare, pass a Codex Desktop ZIP, or set HOSTED_CODEX_APP_ZIP.",
      );
    }
  }
}
