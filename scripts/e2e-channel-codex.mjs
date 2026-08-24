import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const { ChannelRouter } = require("../src/server/channel-router.js");
const { ProfileStore } = require("../src/server/profile-store.js");

const scriptDirectory = path.dirname(fileURLToPath(import.meta.url));
const workspace = path.resolve(scriptDirectory, "..");
const runsDirectory = path.join(workspace, ".e2e-channel", "cli-chain");
const codexPath = process.env.CODEX_CLI_PATH?.trim();
const upstreamBaseUrl = process.env.E2E_UPSTREAM_BASE_URL?.trim() ||
  "http://127.0.0.1:18315/v1";
const expectedReply = "本地渠道切换测试成功";

if (!codexPath) {
  throw new Error("CODEX_CLI_PATH is required");
}

await fs.mkdir(runsDirectory, { recursive: true });
const runDirectory = await fs.mkdtemp(path.join(runsDirectory, "run-"));
const baseCodexHome = path.join(runDirectory, "base-codex-home");
const baseCodexSqliteHome = path.join(runDirectory, "base-codex-state");
const dataDirectory = path.join(runDirectory, "webcodex-data");
await Promise.all([
  fs.mkdir(baseCodexHome, { recursive: true }),
  fs.mkdir(baseCodexSqliteHome, { recursive: true }),
]);

let router;
try {
  const store = await ProfileStore.create({
    baseCodexHome,
    baseCodexSqliteHome,
    dataDirectory,
    vaultSecret: "local-e2e-vault-secret-not-for-production",
  });
  const channel = await store.createChannel({
    apiFormat: "chat_completions",
    apiKey: "local-e2e-key",
    baseUrl: upstreamBaseUrl,
    enabled: true,
    model: "local-e2e-model",
    name: "Local E2E Channel",
    requestMaxRetries: 0,
  });
  await store.setRetryFailedChannelRequests(false);
  await store.activate("channel", channel.id);

  router = new ChannelRouter(store);
  await router.start(0);
  store.configureChannelRouter(router.baseUrl, router.internalApiKey);
  const runtime = await store.prepareActiveRuntime();

  const childEnvironment = { ...process.env };
  for (const [name, value] of Object.entries(runtime.environment)) {
    if (value === undefined) {
      delete childEnvironment[name];
    } else {
      childEnvironment[name] = value;
    }
  }

  const result = await runCodex(codexPath, childEnvironment, workspace);
  const combinedOutput = `${result.stdout}\n${result.stderr}`;
  if (result.exitCode !== 0) {
    throw new Error(
      `Codex exited with code ${result.exitCode}\n${tail(combinedOutput, 12000)}`,
    );
  }
  if (!combinedOutput.includes(expectedReply)) {
    throw new Error(
      `Codex did not return the expected reply\n${tail(combinedOutput, 12000)}`,
    );
  }

  const publicRouterState = router.publicState();
  console.log(JSON.stringify({
    codexExitCode: result.exitCode,
    expectedReply,
    recentRequestCount: publicRouterState.recentRequests.length,
    routerRunning: publicRouterState.running,
    runDirectory,
    status: "passed",
  }, null, 2));
} finally {
  await router?.close();
}

function runCodex(executable, environment, workingDirectory) {
  return new Promise((resolve, reject) => {
    const child = spawn(executable, [
      "exec",
      "--skip-git-repo-check",
      "--ephemeral",
      "--sandbox",
      "read-only",
      "--color",
      "never",
      "--json",
      "-C",
      workingDirectory,
      "不要调用任何工具，只回复：本地渠道切换测试成功",
    ], {
      cwd: workingDirectory,
      env: environment,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    const maximumOutputLength = 1024 * 1024;
    const append = (current, chunk) =>
      `${current}${chunk}`.slice(-maximumOutputLength);
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      stdout = append(stdout, chunk);
    });
    child.stderr.on("data", (chunk) => {
      stderr = append(stderr, chunk);
    });
    child.once("error", reject);
    const timeout = setTimeout(() => {
      child.kill();
      reject(new Error(`Codex timed out\n${tail(`${stdout}\n${stderr}`, 12000)}`));
    }, 60_000);
    child.once("close", (exitCode) => {
      clearTimeout(timeout);
      resolve({ exitCode, stderr, stdout });
    });
  });
}

function tail(value, maximumLength) {
  return value.length <= maximumLength ? value : value.slice(-maximumLength);
}
