import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { ensureCodexCliPath, findCodexCliOnPath } from "./codex-cli";

test("Codex CLI resolution preserves explicit configuration", () => {
  const absoluteEnvironment: Record<string, string | undefined> = {
    CODEX_CLI_PATH: " C:\\tools\\codex.exe ",
    PATH: "C:\\ignored",
  };
  assert.deepEqual(
    ensureCodexCliPath({
      environment: absoluteEnvironment,
      platform: "win32",
      probe: (candidate) =>
        candidate === "C:\\tools\\codex.exe" ? candidate : null,
    }),
    {
      path: "C:\\tools\\codex.exe",
      source: "configured",
    },
  );
  assert.equal(absoluteEnvironment.CODEX_CLI_PATH, "C:\\tools\\codex.exe");

  const commandEnvironment: Record<string, string | undefined> = {
    CODEX_CLI_PATH: "codex",
    PATH: "/usr/local/bin:/usr/bin",
  };
  assert.deepEqual(
    ensureCodexCliPath({
      environment: commandEnvironment,
      platform: "linux",
      probe: (candidate) =>
        candidate === "/usr/local/bin/codex" ? candidate : null,
    }),
    {
      path: "/usr/local/bin/codex",
      source: "configured",
    },
  );
  assert.equal(commandEnvironment.CODEX_CLI_PATH, "/usr/local/bin/codex");
});

test("Codex CLI resolution rejects invalid explicit configuration", () => {
  const missingEnvironment: Record<string, string | undefined> = {
    CODEX_CLI_PATH: "C:\\tools\\missing.exe",
    PATH: "C:\\tools",
  };
  assert.equal(
    ensureCodexCliPath({
      environment: missingEnvironment,
      platform: "win32",
      probe: () => null,
    }),
    null,
  );

  const commandShimEnvironment: Record<string, string | undefined> = {
    CODEX_CLI_PATH: "C:\\tools\\codex.cmd",
    PATH: "C:\\tools",
  };
  let probed = false;
  assert.equal(
    ensureCodexCliPath({
      environment: commandShimEnvironment,
      platform: "win32",
      probe: () => {
        probed = true;
        return "C:\\tools\\codex.cmd";
      },
    }),
    null,
  );
  assert.equal(probed, false);
});

test("Codex CLI resolution follows PATH order and configures the result", () => {
  const environment: Record<string, string | undefined> = {
    CODEX_CLI_PATH: "  ",
    Path: '"C:\\first tools";C:\\second',
    PATHEXT: ".CMD;.EXE",
  };
  const probed: string[] = [];
  const result = ensureCodexCliPath({
    environment,
    platform: "win32",
    probe: (candidate) => {
      probed.push(candidate);
      return candidate === "C:\\second\\codex.exe" ? candidate : null;
    },
  });

  assert.deepEqual(result, {
    path: "C:\\second\\codex.exe",
    source: "path",
  });
  assert.equal(environment.CODEX_CLI_PATH, "C:\\second\\codex.exe");
  assert.equal(probed.includes("C:\\first tools\\codex.cmd"), false);
  assert.ok(
    probed.indexOf("C:\\first tools\\codex.exe") <
      probed.indexOf("C:\\second\\codex.exe"),
  );
});

test("Codex CLI resolution supports resources and reports a miss", () => {
  const resourceEnvironment: Record<string, string | undefined> = {
    PATH: "",
  };
  assert.deepEqual(
    ensureCodexCliPath({
      environment: resourceEnvironment,
      platform: "linux",
      resourcesPath: "/opt/codex/resources",
      probe: (candidate) =>
        candidate === "/opt/codex/resources/bin/codex" ? candidate : null,
    }),
    {
      path: "/opt/codex/resources/bin/codex",
      source: "resources",
    },
  );
  assert.equal(
    resourceEnvironment.CODEX_CLI_PATH,
    "/opt/codex/resources/bin/codex",
  );

  const missingEnvironment: Record<string, string | undefined> = {
    PATH: ":relative:/missing",
  };
  assert.equal(
    ensureCodexCliPath({
      environment: missingEnvironment,
      platform: "linux",
      probe: () => null,
    }),
    null,
  );
  assert.equal(missingEnvironment.CODEX_CLI_PATH, undefined);
});

test("Codex CLI resolution falls back to the VS Code extension directory", () => {
  const environment: Record<string, string | undefined> = {
    PATH: "C:\\Windows\\System32",
    USERPROFILE: "C:\\Users\\tester",
  };
  const expectedPath =
    "C:\\Users\\tester\\.vscode\\extensions\\" +
    "openai.chatgpt-current-win32-x64\\bin\\windows-x86_64\\codex.exe";
  const result = ensureCodexCliPath({
    architecture: "x64",
    environment,
    platform: "win32",
    probe: (candidate) => (candidate === expectedPath ? candidate : null),
    vscodeExtensionDirectories: [
      "C:\\Users\\tester\\.vscode\\extensions\\" +
        "openai.chatgpt-older-win32-x64",
      "C:\\Users\\tester\\.vscode\\extensions\\" +
        "openai.chatgpt-current-win32-x64",
    ],
  });

  assert.deepEqual(result, {
    path: expectedPath,
    source: "vscode-extension",
  });
  assert.equal(environment.CODEX_CLI_PATH, expectedPath);
});

test("Codex CLI resolution finds a real native executable", async (t) => {
  const temporaryDirectory = await fs.mkdtemp(
    path.join(os.tmpdir(), "codex-cli-resolution-"),
  );
  t.after(async () => {
    await fs.rm(temporaryDirectory, { recursive: true, force: true });
  });

  const executableName = process.platform === "win32" ? "codex.exe" : "codex";
  const executablePath = path.join(temporaryDirectory, executableName);
  await fs.writeFile(executablePath, "test");
  if (process.platform !== "win32") {
    await fs.chmod(executablePath, 0o755);
  }

  const resolved = findCodexCliOnPath({
    environment: {
      PATH: temporaryDirectory,
    },
  });
  assert.equal(resolved, await fs.realpath(executablePath));

  await fs.rm(executablePath);
  await fs.mkdir(executablePath);
  assert.equal(
    findCodexCliOnPath({
      environment: {
        PATH: temporaryDirectory,
      },
    }),
    null,
  );
});
