import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { ProfileStore } from "./profile-store";

test("account and channel runtimes remain isolated and secrets stay encrypted", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "webcodex-profiles-"));
  const baseCodexHome = path.join(root, "base-codex");
  const baseCodexSqliteHome = path.join(root, "base-state");
  const dataDirectory = path.join(root, "web-data");
  await fs.mkdir(baseCodexHome, { recursive: true });
  await fs.mkdir(baseCodexSqliteHome, { recursive: true });
  await fs.writeFile(
    path.join(baseCodexHome, "config.toml"),
    [
      'model = "base-model"',
      'approval_policy = "on-request"',
      "",
      "[mcp_servers.demo]",
      'command = "demo-server"',
      "",
    ].join("\n"),
  );
  await fs.writeFile(
    path.join(baseCodexHome, "auth.json"),
    '{"auth_mode":"chatgpt","tokens":{"access_token":"base-secret"}}\n',
  );

  try {
    const store = await ProfileStore.create({
      baseCodexHome,
      baseCodexSqliteHome,
      dataDirectory,
      vaultSecret: "vault-password",
    });
    const defaultRuntime = await store.prepareActiveRuntime();
    assert.match(
      await fs.readFile(
        path.join(defaultRuntime.codexHome, "auth.json"),
        "utf8",
      ),
      /base-secret/,
    );
    await fs.writeFile(
      path.join(defaultRuntime.codexHome, "auth.json"),
      '{"auth_mode":"chatgpt","tokens":{"access_token":"refreshed-default-secret"}}\n',
    );
    await store.prepareActiveRuntime();
    const account = await store.createAccount({
      authJson:
        '{"auth_mode":"chatgpt","tokens":{"access_token":"account-secret"}}',
      name: "Account A",
    });
    const channel = await store.createChannel({
      apiKey: "channel-secret-key",
      baseUrl: "https://gateway.example.test/v1/",
      model: "gpt-test",
      name: "Gateway A",
    });
    await assert.rejects(
      store.createChannel({
        apiKey: "",
        baseUrl: "https://user:secret@gateway.example.test/v1",
        model: "gpt-test",
        name: "Unsafe credentials",
      }),
      /embedded credentials/,
    );
    await assert.rejects(
      store.createChannel({
        apiKey: "",
        baseUrl: "https://gateway.example.test/v1#secret",
        model: "gpt-test",
        name: "Unsafe fragment",
      }),
      /fragment/,
    );
    const browserSafeRuntimeRoots = store.browserSafeRuntimeRoots();
    assert.equal(browserSafeRuntimeRoots.length, 3);
    assert.ok(
      browserSafeRuntimeRoots.includes(
        path.join(
          dataDirectory,
          "runtime",
          "profiles",
          "account",
          account.id,
          "worktrees",
        ),
      ),
    );
    assert.ok(
      browserSafeRuntimeRoots.includes(
        path.join(
          dataDirectory,
          "runtime",
          "profiles",
          "channel",
          channel.id,
          "worktrees",
        ),
      ),
    );

    const stateFile = await fs.readFile(
      path.join(dataDirectory, "profiles.json"),
      "utf8",
    );
    assert.doesNotMatch(stateFile, /account-secret/);
    assert.doesNotMatch(stateFile, /channel-secret-key/);
    assert.doesNotMatch(stateFile, /refreshed-default-secret/);
    assert.equal(store.isProtectedFilesystemPath(dataDirectory), true);
    assert.equal(store.isProtectedFilesystemPath(baseCodexHome), true);
    assert.equal(store.isProtectedFilesystemPath(baseCodexSqliteHome), true);
    assert.equal(store.isProtectedFilesystemPath(root), false);

    await store.activate("account", account.id);
    const accountRuntime = await store.prepareActiveRuntime();
    const accountConfig = await fs.readFile(
      path.join(accountRuntime.codexHome, "config.toml"),
      "utf8",
    );
    const accountAuth = await fs.readFile(
      path.join(accountRuntime.codexHome, "auth.json"),
      "utf8",
    );
    assert.match(accountConfig, /model_provider = "openai"/);
    assert.match(accountConfig, /cli_auth_credentials_store = "file"/);
    assert.match(accountConfig, /\[mcp_servers\.demo\]/);
    assert.match(accountAuth, /account-secret/);
    assert.equal(
      accountRuntime.environment.CODEX_WEB_CHANNEL_API_KEY,
      undefined,
    );

    const channelAuthPath = path.join(
      dataDirectory,
      "runtime",
      "profiles",
      "channel",
      channel.id,
      "auth.json",
    );
    await fs.mkdir(path.dirname(channelAuthPath), { recursive: true });
    await fs.writeFile(channelAuthPath, "stale-channel-auth");
    await store.cleanupInactiveRuntimeCredentials();
    await assert.rejects(
      fs.readFile(path.join(defaultRuntime.codexHome, "auth.json")),
      /ENOENT/,
    );
    assert.match(
      await fs.readFile(
        path.join(accountRuntime.codexHome, "auth.json"),
        "utf8",
      ),
      /account-secret/,
    );
    await assert.rejects(fs.readFile(channelAuthPath), /ENOENT/);

    await fs.mkdir(channelAuthPath, { recursive: true });
    await fs.writeFile(path.join(channelAuthPath, "locked"), "not a file");
    await assert.rejects(store.cleanupInactiveRuntimeCredentials());
    await assert.rejects(store.activate("channel", channel.id));
    assert.equal(store.publicState().active?.mode, "account");
    await fs.rm(channelAuthPath, { recursive: true, force: true });

    await store.activate("channel", channel.id);
    const channelRuntime = await store.prepareActiveRuntime();
    await store.cleanupInactiveRuntimeCredentials();
    const channelConfig = await fs.readFile(
      path.join(channelRuntime.codexHome, "config.toml"),
      "utf8",
    );
    assert.notEqual(channelRuntime.codexHome, accountRuntime.codexHome);
    assert.notEqual(
      channelRuntime.environment.CODEX_SQLITE_HOME,
      accountRuntime.environment.CODEX_SQLITE_HOME,
    );
    assert.match(channelConfig, /model_provider = "codex_web_channel"/);
    assert.match(channelConfig, /model = "gpt-test"/);
    assert.match(
      channelConfig,
      /base_url = "https:\/\/gateway\.example\.test\/v1"/,
    );
    assert.match(channelConfig, /wire_api = "responses"/);
    assert.match(channelConfig, /env_key = "CODEX_WEB_CHANNEL_API_KEY"/);
    assert.equal(
      channelRuntime.environment.CODEX_WEB_CHANNEL_API_KEY,
      "channel-secret-key",
    );
    await assert.rejects(
      fs.readFile(path.join(channelRuntime.codexHome, "auth.json")),
      /ENOENT/,
    );
    await assert.rejects(
      fs.readFile(path.join(accountRuntime.codexHome, "auth.json")),
      /ENOENT/,
    );

    const baseAuth = await fs.readFile(
      path.join(baseCodexHome, "auth.json"),
      "utf8",
    );
    assert.match(baseAuth, /base-secret/);
    assert.doesNotMatch(baseAuth, /account-secret/);
    assert.equal(store.publicState().active?.mode, "channel");

    await store.disable();
    const restoredDefault = await store.prepareActiveRuntime();
    await store.cleanupInactiveRuntimeCredentials();
    assert.match(
      await fs.readFile(
        path.join(restoredDefault.codexHome, "auth.json"),
        "utf8",
      ),
      /refreshed-default-secret/,
    );
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("account task sharing uses one persistent state directory while credentials stay isolated", async () => {
  const root = await fs.mkdtemp(
    path.join(os.tmpdir(), "webcodex-shared-account-tasks-"),
  );
  const dataDirectory = path.join(root, "web-data");
  try {
    const store = await ProfileStore.create({
      dataDirectory,
      vaultSecret: "vault-password",
    });
    const first = await store.createAccount({
      authJson: '{"tokens":{"access_token":"first-secret"}}',
      name: "First account",
    });
    const second = await store.createAccount({
      authJson: '{"tokens":{"access_token":"second-secret"}}',
      name: "Second account",
    });

    await store.activate("account", first.id);
    const firstRuntime = await store.prepareActiveRuntime();
    const firstStateHome = firstRuntime.environment.CODEX_SQLITE_HOME;
    assert.equal(typeof firstStateHome, "string");
    await fs.writeFile(
      path.join(firstStateHome!, "shared-task-marker"),
      "task",
    );
    await fs.mkdir(path.join(firstRuntime.codexHome, "sessions"), {
      recursive: true,
    });
    await fs.writeFile(
      path.join(firstRuntime.codexHome, "sessions", "shared-rollout.jsonl"),
      "rollout",
    );
    const secondIsolatedAuth = path.join(
      dataDirectory,
      "runtime",
      "profiles",
      "account",
      second.id,
      "auth.json",
    );
    await fs.mkdir(path.dirname(secondIsolatedAuth), { recursive: true });
    await fs.writeFile(secondIsolatedAuth, "stale-isolated-auth");

    const enabled = await store.setAccountTaskSharing(true);
    assert.deepEqual(enabled, {
      retryFailedChannelRequests: true,
      shareAccountTasks: true,
      sharedAccountStateId: first.id,
      systemPrompt: "",
    });
    assert.deepEqual(store.publicState().settings, enabled);

    await store.activate("account", second.id);
    const secondRuntime = await store.prepareActiveRuntime();
    assert.equal(
      secondRuntime.environment.CODEX_SQLITE_HOME,
      firstRuntime.environment.CODEX_SQLITE_HOME,
    );
    assert.equal(secondRuntime.codexHome, firstRuntime.codexHome);
    assert.match(
      await fs.readFile(
        path.join(secondRuntime.codexHome, "auth.json"),
        "utf8",
      ),
      /second-secret/,
    );
    assert.equal(
      await fs.readFile(
        path.join(
          secondRuntime.environment.CODEX_SQLITE_HOME!,
          "shared-task-marker",
        ),
        "utf8",
      ),
      "task",
    );
    assert.equal(
      await fs.readFile(
        path.join(secondRuntime.codexHome, "sessions", "shared-rollout.jsonl"),
        "utf8",
      ),
      "rollout",
    );
    await store.cleanupInactiveRuntimeCredentials();
    assert.match(
      await fs.readFile(
        path.join(secondRuntime.codexHome, "auth.json"),
        "utf8",
      ),
      /second-secret/,
    );
    await assert.rejects(fs.readFile(secondIsolatedAuth), /ENOENT/);

    await store.activate("account", first.id);
    const restoredFirstRuntime = await store.prepareActiveRuntime();
    assert.equal(restoredFirstRuntime.codexHome, secondRuntime.codexHome);
    assert.match(
      await fs.readFile(
        path.join(restoredFirstRuntime.codexHome, "auth.json"),
        "utf8",
      ),
      /first-secret/,
    );
    await store.activate("account", second.id);
    await assert.rejects(
      store.deleteProfile("account", first.id),
      /Disable account task sharing/,
    );

    const disabled = await store.setAccountTaskSharing(false);
    assert.deepEqual(disabled, {
      retryFailedChannelRequests: true,
      shareAccountTasks: false,
      sharedAccountStateId: first.id,
      systemPrompt: "",
    });
    const isolatedSecondRuntime = await store.prepareActiveRuntime();
    assert.notEqual(
      isolatedSecondRuntime.environment.CODEX_SQLITE_HOME,
      firstRuntime.environment.CODEX_SQLITE_HOME,
    );
    assert.notEqual(isolatedSecondRuntime.codexHome, firstRuntime.codexHome);

    await store.deleteProfile("account", first.id);
    assert.equal(store.publicState().settings.sharedAccountStateId, null);
    const persisted = JSON.parse(
      await fs.readFile(path.join(dataDirectory, "profiles.json"), "utf8"),
    ) as {
      settings: {
        retryFailedChannelRequests: boolean;
        shareAccountTasks: boolean;
        sharedAccountStateId: string | null;
        systemPrompt: string;
      };
      version: number;
    };
    assert.equal(persisted.version, 5);
    assert.deepEqual(persisted.settings, {
      retryFailedChannelRequests: true,
      shareAccountTasks: false,
      sharedAccountStateId: null,
      systemPrompt: "",
    });
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("version 2 profile state migrates with current setting defaults", async () => {
  const root = await fs.mkdtemp(
    path.join(os.tmpdir(), "webcodex-profile-v3-migration-"),
  );
  const dataDirectory = path.join(root, "web-data");
  try {
    await fs.mkdir(dataDirectory, { recursive: true });
    await fs.writeFile(
      path.join(dataDirectory, "profiles.json"),
      JSON.stringify({
        accounts: [],
        active: null,
        channels: [],
        version: 2,
      }),
    );
    const store = await ProfileStore.create({
      dataDirectory,
      vaultSecret: "vault-password",
    });
    assert.deepEqual(store.publicState().settings, {
      retryFailedChannelRequests: true,
      shareAccountTasks: false,
      sharedAccountStateId: null,
      systemPrompt: "",
    });
    const persisted = JSON.parse(
      await fs.readFile(path.join(dataDirectory, "profiles.json"), "utf8"),
    ) as { settings: unknown; version: number };
    assert.equal(persisted.version, 5);
    assert.deepEqual(persisted.settings, {
      retryFailedChannelRequests: true,
      shareAccountTasks: false,
      sharedAccountStateId: null,
      systemPrompt: "",
    });
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("version 3 profile state preserves sharing and adds newer setting defaults", async () => {
  const root = await fs.mkdtemp(
    path.join(os.tmpdir(), "webcodex-profile-v4-migration-"),
  );
  const dataDirectory = path.join(root, "web-data");
  const sharedAccountStateId = "11111111-1111-4111-8111-111111111111";
  try {
    await fs.mkdir(dataDirectory, { recursive: true });
    await fs.writeFile(
      path.join(dataDirectory, "profiles.json"),
      JSON.stringify({
        accounts: [],
        active: null,
        channels: [],
        settings: {
          shareAccountTasks: true,
          sharedAccountStateId,
        },
        version: 3,
      }),
    );
    const store = await ProfileStore.create({
      dataDirectory,
      vaultSecret: "vault-password",
    });
    assert.deepEqual(store.publicState().settings, {
      retryFailedChannelRequests: true,
      shareAccountTasks: true,
      sharedAccountStateId,
      systemPrompt: "",
    });
    const persisted = JSON.parse(
      await fs.readFile(path.join(dataDirectory, "profiles.json"), "utf8"),
    ) as { settings: unknown; version: number };
    assert.equal(persisted.version, 5);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("version 4 profile state enables failed channel retry by default", async () => {
  const root = await fs.mkdtemp(
    path.join(os.tmpdir(), "webcodex-profile-v5-migration-"),
  );
  const dataDirectory = path.join(root, "web-data");
  try {
    await fs.mkdir(dataDirectory, { recursive: true });
    await fs.writeFile(
      path.join(dataDirectory, "profiles.json"),
      JSON.stringify({
        accounts: [],
        active: null,
        channels: [],
        settings: {
          shareAccountTasks: false,
          sharedAccountStateId: null,
          systemPrompt: "保留现有提示词",
        },
        version: 4,
      }),
    );
    const store = await ProfileStore.create({
      dataDirectory,
      vaultSecret: "vault-password",
    });
    assert.deepEqual(store.publicState().settings, {
      retryFailedChannelRequests: true,
      shareAccountTasks: false,
      sharedAccountStateId: null,
      systemPrompt: "保留现有提示词",
    });
    const disabled = await store.setRetryFailedChannelRequests(false);
    assert.equal(disabled.retryFailedChannelRequests, false);
    assert.equal(store.shouldRetryFailedChannelRequests(), false);
    const persisted = JSON.parse(
      await fs.readFile(path.join(dataDirectory, "profiles.json"), "utf8"),
    ) as { settings: Record<string, unknown>; version: number };
    assert.equal(persisted.version, 5);
    assert.equal(persisted.settings.retryFailedChannelRequests, false);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("system prompt is safely injected into default, account, and channel runtimes", async () => {
  const root = await fs.mkdtemp(
    path.join(os.tmpdir(), "webcodex-system-prompt-"),
  );
  const baseCodexHome = path.join(root, "base-codex");
  const dataDirectory = path.join(root, "web-data");
  try {
    await fs.mkdir(baseCodexHome, { recursive: true });
    await fs.writeFile(
      path.join(baseCodexHome, "config.toml"),
      [
        'developer_instructions = """',
        "base instruction",
        "on multiple lines",
        '"""',
        "",
        "[mcp_servers.demo]",
        'command = "demo-server"',
        "",
      ].join("\n"),
    );
    await fs.writeFile(
      path.join(baseCodexHome, "auth.json"),
      '{"tokens":{"access_token":"default-secret"}}',
    );
    const store = await ProfileStore.create({
      baseCodexHome,
      dataDirectory,
      vaultSecret: "vault-password",
    });
    const systemPrompt =
      'Always answer in Chinese.\nPreserve "quoted" values and backslashes: C:\\work.';
    const renderedPrompt = `developer_instructions = ${JSON.stringify(systemPrompt)}`;
    const settings = await store.setSystemPrompt(`\r\n${systemPrompt}\r\n`);
    assert.equal(settings.systemPrompt, systemPrompt);

    const defaultRuntime = await store.prepareActiveRuntime();
    const defaultConfig = await fs.readFile(
      path.join(defaultRuntime.codexHome, "config.toml"),
      "utf8",
    );
    assert.ok(defaultConfig.includes(renderedPrompt));
    assert.equal(
      defaultConfig.match(/^developer_instructions\s*=/gm)?.length,
      1,
    );
    assert.doesNotMatch(defaultConfig, /base instruction/);
    assert.match(defaultConfig, /\[mcp_servers\.demo\]/);

    const account = await store.createAccount({
      authJson: '{"tokens":{"access_token":"account-secret"}}',
      name: "Prompt account",
    });
    await store.activate("account", account.id);
    const accountRuntime = await store.prepareActiveRuntime();
    assert.ok(
      (
        await fs.readFile(
          path.join(accountRuntime.codexHome, "config.toml"),
          "utf8",
        )
      ).includes(renderedPrompt),
    );

    const channel = await store.createChannel({
      apiKey: "channel-secret",
      baseUrl: "https://gateway.example.test/v1",
      model: "prompt-model",
      name: "Prompt channel",
    });
    await store.activate("channel", channel.id);
    const channelRuntime = await store.prepareActiveRuntime();
    assert.ok(
      (
        await fs.readFile(
          path.join(channelRuntime.codexHome, "config.toml"),
          "utf8",
        )
      ).includes(renderedPrompt),
    );

    const longPrompt = "长".repeat(64_000);
    const longSettings = await store.setSystemPrompt(longPrompt);
    assert.equal(longSettings.systemPrompt.length, 64_000);
    const longPromptRuntime = await store.prepareActiveRuntime();
    assert.ok(
      (
        await fs.readFile(
          path.join(longPromptRuntime.codexHome, "config.toml"),
          "utf8",
        )
      ).includes(`developer_instructions = ${JSON.stringify(longPrompt)}`),
    );
    const cleared = await store.setSystemPrompt(" \r\n ");
    assert.equal(cleared.systemPrompt, "");
    const restoredChannelRuntime = await store.prepareActiveRuntime();
    const restoredChannelConfig = await fs.readFile(
      path.join(restoredChannelRuntime.codexHome, "config.toml"),
      "utf8",
    );
    assert.match(
      restoredChannelConfig,
      /developer_instructions = """\s*base instruction\s*on multiple lines\s*"""/,
    );
    assert.doesNotMatch(restoredChannelConfig, /Always answer in Chinese/);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("channel base URLs require transport security and contain no query", async () => {
  const root = await fs.mkdtemp(
    path.join(os.tmpdir(), "webcodex-channel-urls-"),
  );
  try {
    const store = await ProfileStore.create({
      dataDirectory: path.join(root, "web-data"),
      vaultSecret: "vault-password",
    });
    const secureChannel = await store.createChannel({
      apiKey: "secret",
      baseUrl: "https://gateway.example.test/v1/",
      model: "gpt-test",
      name: "Secure gateway",
    });
    assert.equal(secureChannel.baseUrl, "https://gateway.example.test/v1");

    for (const baseUrl of [
      "http://localhost:11434/v1/",
      "http://127.42.7.9:11434/v1/",
      "http://[::1]:11434/v1/",
    ]) {
      const channel = await store.createChannel({
        apiKey: "",
        baseUrl,
        model: "local-model",
        name: `Local gateway ${baseUrl}`,
      });
      assert.equal(channel.baseUrl, baseUrl.replace(/\/+$/, ""));
    }

    for (const baseUrl of [
      "http://gateway.example.test/v1",
      "http://localhost.example.test/v1",
    ]) {
      await assert.rejects(
        store.createChannel({
          apiKey: "",
          baseUrl,
          model: "gpt-test",
          name: "Insecure gateway",
        }),
        /must use https/,
      );
    }
    for (const baseUrl of [
      "https://gateway.example.test/v1?api_key=secret",
      "https://gateway.example.test/v1?",
    ]) {
      await assert.rejects(
        store.createChannel({
          apiKey: "",
          baseUrl,
          model: "gpt-test",
          name: "Query gateway",
        }),
        /must not contain a query/,
      );
    }

    const beforeRejectedUpdate = store
      .publicState()
      .channels.find((channel) => channel.id === secureChannel.id);
    await assert.rejects(
      store.updateChannel(secureChannel.id, {
        baseUrl: "https://gateway.example.test/v1?api_key=secret",
        model: "changed-model",
        name: "Changed name",
      }),
      /must not contain a query/,
    );
    assert.deepEqual(
      store
        .publicState()
        .channels.find((channel) => channel.id === secureChannel.id),
      beforeRejectedUpdate,
    );

    const internals = store as unknown as {
      load(): Promise<void>;
      save(): Promise<void>;
      state: {
        channels: Array<{ baseUrl: string; id: string }>;
      };
    };
    const storedChannel = internals.state.channels.find(
      (channel) => channel.id === secureChannel.id,
    );
    assert.ok(storedChannel);
    storedChannel.baseUrl =
      "https://gateway.example.test/v1?legacy_secret=value";
    await assert.rejects(
      store.activate("channel", secureChannel.id),
      /must not contain a query/,
    );
    assert.equal(store.publicState().active, null);

    storedChannel.baseUrl = "https://gateway.example.test/v1";
    await store.activate("channel", secureChannel.id);
    storedChannel.baseUrl = "http://gateway.example.test/v1";
    await internals.save();
    await internals.load();
    assert.equal(store.publicState().active, null);
    assert.equal(
      store
        .publicState()
        .channels.find((channel) => channel.id === secureChannel.id)?.baseUrl,
      "http://gateway.example.test/v1",
    );
    assert.equal(
      JSON.parse(
        await fs.readFile(path.join(root, "web-data", "profiles.json"), "utf8"),
      ).active,
      null,
    );
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("profile deletion preserves its record when cleanup or saving fails", async () => {
  const root = await fs.mkdtemp(
    path.join(os.tmpdir(), "webcodex-profile-delete-"),
  );
  try {
    const dataDirectory = path.join(root, "web-data");
    const store = await ProfileStore.create({
      dataDirectory,
      vaultSecret: "vault-password",
    });
    const account = await store.createAccount({
      authJson: '{"tokens":{"access_token":"delete-me"}}',
      name: "Delete me",
    });
    await store.activate("account", account.id);
    await store.disable();

    const accountRuntime = path.join(
      dataDirectory,
      "runtime",
      "profiles",
      "account",
      account.id,
    );
    const internals = store as unknown as {
      removeRuntimeDirectory(
        targetPath: string,
        expectedParentPath: string,
      ): Promise<void>;
      save(): Promise<void>;
    };
    const removeRuntimeDirectory = internals.removeRuntimeDirectory.bind(store);
    internals.removeRuntimeDirectory = async () => {
      throw new Error("simulated cleanup failure");
    };
    await assert.rejects(
      store.deleteProfile("account", account.id),
      /simulated cleanup failure/,
    );
    assert.ok(
      store.publicState().accounts.some((item) => item.id === account.id),
    );
    assert.match(
      await fs.readFile(path.join(accountRuntime, "auth.json"), "utf8"),
      /delete-me/,
    );

    internals.removeRuntimeDirectory = removeRuntimeDirectory;
    const save = internals.save.bind(store);
    internals.save = async () => {
      throw new Error("simulated save failure");
    };
    await assert.rejects(
      store.deleteProfile("account", account.id),
      /simulated save failure/,
    );
    assert.ok(
      store.publicState().accounts.some((item) => item.id === account.id),
    );
    await assert.rejects(fs.stat(accountRuntime), /ENOENT/);

    internals.save = save;
    await store.deleteProfile("account", account.id);
    assert.equal(
      store.publicState().accounts.some((item) => item.id === account.id),
      false,
    );
    assert.doesNotMatch(
      await fs.readFile(path.join(dataDirectory, "profiles.json"), "utf8"),
      new RegExp(account.id),
    );
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("profile protection canonicalizes a symlinked base Codex home", async (t) => {
  const root = await fs.mkdtemp(
    path.join(os.tmpdir(), "webcodex-profile-links-"),
  );
  const actualBaseCodexHome = path.join(root, "actual-codex");
  const linkedBaseCodexHome = path.join(root, "linked-codex");
  try {
    await fs.mkdir(actualBaseCodexHome, { recursive: true });
    try {
      await fs.symlink(
        actualBaseCodexHome,
        linkedBaseCodexHome,
        process.platform === "win32" ? "junction" : "dir",
      );
    } catch (error) {
      if (
        ["EPERM", "EACCES", "ENOTSUP"].includes(
          (error as NodeJS.ErrnoException).code ?? "",
        )
      ) {
        t.skip("filesystem links are unavailable in this environment");
        return;
      }
      throw error;
    }

    const store = await ProfileStore.create({
      baseCodexHome: linkedBaseCodexHome,
      dataDirectory: path.join(root, "web-data"),
      vaultSecret: "vault-password",
    });
    assert.equal(store.baseCodexHome, await fs.realpath(actualBaseCodexHome));
    assert.equal(
      store.isProtectedFilesystemPath(
        path.join(actualBaseCodexHome, "auth.json"),
      ),
      true,
    );
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("advanced channel settings can be routed, reordered, and exported", async () => {
  const root = await fs.mkdtemp(
    path.join(os.tmpdir(), "webcodex-advanced-channels-"),
  );
  const baseCodexHome = path.join(root, "base-codex");
  const baseCodexSqliteHome = path.join(root, "base-state");
  const dataDirectory = path.join(root, "web-data");
  await fs.mkdir(baseCodexHome, { recursive: true });
  await fs.mkdir(baseCodexSqliteHome, { recursive: true });

  try {
    const store = await ProfileStore.create({
      baseCodexHome,
      baseCodexSqliteHome,
      dataDirectory,
      vaultSecret: "vault-password",
    });
    const first = await store.createChannel({
      apiFormat: "chat_completions",
      apiKey: "secret-key",
      baseUrl: "https://gateway.example.test/v1",
      enabled: true,
      failoverPriority: 20,
      headers: { "X-Tenant": "tenant-a" },
      model: "chat-model",
      models: ["chat-model", { id: "chat-model-large" }],
      name: "Chat gateway",
      notes: "regional backup",
      queryParams: { "api-version": "2026-01-01" },
      requestMaxRetries: 2,
      streamIdleTimeoutMs: 45_000,
    });
    const second = await store.createChannel({
      apiKey: "",
      baseUrl: "http://127.0.0.1:11434/v1",
      model: "local-model",
      name: "Local gateway",
    });
    const anthropic = await store.createChannel({
      apiFormat: "anthropic_messages",
      apiKey: "anthropic-secret",
      baseUrl: "https://api.anthropic.com/v1",
      model: "claude-test",
      name: "Anthropic",
    });

    const routed = store.routerChannel(first.id);
    assert.equal(routed.apiFormat, "chat_completions");
    assert.equal(routed.apiKey, "secret-key");
    assert.deepEqual(routed.headers, { "X-Tenant": "tenant-a" });
    assert.deepEqual(routed.queryParams, { "api-version": "2026-01-01" });
    assert.equal(routed.requestMaxRetries, 2);

    const exported = store.exportChannels();
    assert.equal(exported.version, 1);
    assert.equal(exported.channels[0]?.apiKey, "secret-key");
    assert.equal(exported.channels[0]?.notes, "regional backup");
    assert.equal(
      exported.channels.find((channel) => channel.name === anthropic.name)
        ?.apiFormat,
      "anthropic_messages",
    );
    const imported = await store.importChannels(exported);
    assert.equal(imported.length, 3);
    assert.equal(store.publicState().channels.length, 6);
    assert.ok(
      imported.some((channel) => channel.apiFormat === "anthropic_messages"),
    );

    const ids = store
      .publicState()
      .channels.map((channel) => channel.id)
      .reverse();
    await store.reorderChannels(ids);
    assert.deepEqual(
      store.publicState().channels.map((channel) => channel.id),
      ids,
    );

    const duplicate = await store.duplicateChannel(first.id);
    assert.match(duplicate.name, /副本$/);
    await store.activate("channel", second.id);
    store.configureChannelRouter(
      "http://127.0.0.1:45678/v1",
      "router-internal-key",
    );
    const runtime = await store.prepareActiveRuntime();
    const config = await fs.readFile(
      path.join(runtime.codexHome, "config.toml"),
      "utf8",
    );
    assert.match(config, /base_url = "http:\/\/127\.0\.0\.1:45678\/v1"/);
    assert.match(config, /request_max_retries = 0/);
    assert.match(config, /stream_max_retries = 0/);
    assert.equal(
      runtime.environment.CODEX_WEB_CHANNEL_API_KEY,
      "router-internal-key",
    );

    const stateFile = await fs.readFile(
      path.join(dataDirectory, "profiles.json"),
      "utf8",
    );
    assert.doesNotMatch(stateFile, /secret-key/);
    assert.doesNotMatch(stateFile, /tenant-a/);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
