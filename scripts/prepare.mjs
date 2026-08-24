import { createHash } from "node:crypto";
import fs from "node:fs";
import fsPromises from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { finished } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { prepareAsar } from "./prepare_asar.mjs";

const APP_VERSION = "26.721.30844";
const APP_ARCHIVE_SHA256_BASE64 =
  "KV23v9Rvzj94xPvV3J3tYe82SPwt+GuqoTAVuyEne5s=";
const configDirectory = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(configDirectory, "..");

async function download(url, destination) {
  const response = await fetch(url, { redirect: "follow" });
  if (!response.ok || !response.body) {
    throw new Error(`Unable to download Codex Desktop (${response.status})`);
  }
  const total = Number(response.headers.get("content-length") ?? 0);
  let received = 0;
  let lastPercent = -1;
  const source = Readable.fromWeb(response.body);
  source.on("data", (chunk) => {
    received += chunk.length;
    if (total > 0) {
      const percent = Math.floor((received / total) * 100);
      if (percent >= lastPercent + 10) {
        lastPercent = percent;
        process.stdout.write(`[prepare] download ${percent}%\n`);
      }
    }
  });
  await finished(
    source.pipe(fs.createWriteStream(destination, { mode: 0o600 })),
  );
}

async function verifyArchive(archivePath) {
  const hash = createHash("sha256");
  for await (const chunk of fs.createReadStream(archivePath)) {
    hash.update(chunk);
  }
  const actualHash = hash.digest("base64");
  if (actualHash !== APP_ARCHIVE_SHA256_BASE64) {
    throw new Error(
      `Codex Desktop archive checksum mismatch (expected sha256-${APP_ARCHIVE_SHA256_BASE64}, received sha256-${actualHash})`,
    );
  }
}

const hostedArchive = process.env.HOSTED_CODEX_APP_ZIP?.trim();
if (hostedArchive) {
  const archivePath = path.resolve(hostedArchive);
  await verifyArchive(archivePath);
  await prepareAsar({ archivePath, projectRoot });
} else {
  const temporaryDirectory = await fsPromises.mkdtemp(
    path.join(os.tmpdir(), "webcodex-prepare-"),
  );
  try {
    const archivePath = path.join(temporaryDirectory, "codex-desktop.zip");
    const url = `https://persistent.oaistatic.com/codex-app-prod/ChatGPT-darwin-arm64-${APP_VERSION}.zip`;
    await download(url, archivePath);
    await verifyArchive(archivePath);
    await prepareAsar({ archivePath, projectRoot });
  } finally {
    await fsPromises.rm(temporaryDirectory, { recursive: true, force: true });
  }
}
