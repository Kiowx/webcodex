import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const scriptDirectory = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(scriptDirectory, "..");
const scratchRoot = path.resolve(projectRoot, "scratch");
const preservedAsarRoot = path.resolve(scratchRoot, "asar");
const dryRun = process.argv.includes("--dry-run");

const disposableNames = new Set([
  ".prettierignore-empty",
  "ChatGPT.app",
  "tar-test",
  "test-app.asar",
]);

function isDisposableE2EArtifact(name) {
  return (
    /^e2e[\w-]*-(?:base-codex|web-data)$/i.test(name) ||
    /^e2e[\w.-]*\.(?:html|log|pid)$/i.test(name)
  );
}

function assertSafeScratchTarget(targetPath) {
  const resolvedTarget = path.resolve(targetPath);
  const relativeTarget = path.relative(scratchRoot, resolvedTarget);
  if (
    !relativeTarget ||
    relativeTarget.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relativeTarget) ||
    resolvedTarget === preservedAsarRoot
  ) {
    throw new Error(`Refusing to clean unsafe scratch target: ${targetPath}`);
  }
}

async function main() {
  let entries;
  try {
    entries = await fs.readdir(scratchRoot, { withFileTypes: true });
  } catch (error) {
    if (error?.code === "ENOENT") {
      process.stdout.write("[clean] scratch directory does not exist\n");
      return;
    }
    throw error;
  }

  const targets = entries
    .filter(
      (entry) =>
        disposableNames.has(entry.name) || isDisposableE2EArtifact(entry.name),
    )
    .map((entry) => path.resolve(scratchRoot, entry.name));

  for (const target of targets) {
    assertSafeScratchTarget(target);
  }

  if (targets.length === 0) {
    process.stdout.write(
      "[clean] no disposable scratch artifacts found; scratch/asar was preserved\n",
    );
    return;
  }

  for (const target of targets) {
    const relativeTarget = path.relative(projectRoot, target);
    if (dryRun) {
      process.stdout.write(`[clean] would remove ${relativeTarget}\n`);
      continue;
    }
    await fs.rm(target, { recursive: true, force: true });
    process.stdout.write(`[clean] removed ${relativeTarget}\n`);
  }

  process.stdout.write("[clean] scratch/asar was preserved\n");
}

await main();
