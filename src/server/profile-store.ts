import {
  createCipheriv,
  createDecipheriv,
  randomBytes,
  randomUUID,
  scryptSync,
} from "node:crypto";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import { isIP } from "node:net";
import os from "node:os";
import path from "node:path";

const STATE_VERSION = 5;
const MANAGED_PROVIDER_ID = "codex_web_channel";
const CHANNEL_API_KEY_ENV = "CODEX_WEB_CHANNEL_API_KEY";

type EncryptedValue = {
  ciphertext: string;
  iv: string;
  tag: string;
};

type AccountProfileRecord = {
  auth: EncryptedValue;
  createdAt: string;
  email?: string;
  id: string;
  name: string;
  updatedAt: string;
};

type ChannelProfileRecord = {
  apiFormat: ChannelApiFormat;
  baseUrl: string;
  createdAt: string;
  enabled: boolean;
  failoverPriority: number | null;
  id: string;
  model: string;
  models: ChannelModel[];
  name: string;
  notes: string;
  order: number;
  requestMaxRetries: number;
  secret: EncryptedValue;
  streamIdleTimeoutMs: number;
  updatedAt: string;
};

export type ChannelApiFormat =
  | "responses"
  | "chat_completions"
  | "anthropic_messages";

export type ChannelModel = {
  contextWindow?: number;
  displayName?: string;
  id: string;
};

type ChannelSecret = {
  apiKey: string;
  headers: Record<string, string>;
  queryParams: Record<string, string>;
};

type ActiveProfile =
  | { mode: "account"; profileId: string }
  | { mode: "channel"; profileId: string };

type StoreData = {
  accounts: AccountProfileRecord[];
  active: ActiveProfile | null;
  channels: ChannelProfileRecord[];
  defaultAuth?: EncryptedValue | null;
  settings: {
    retryFailedChannelRequests: boolean;
    shareAccountTasks: boolean;
    sharedAccountStateId: string | null;
    systemPrompt: string;
  };
  version: 5;
};

export type PublicAccountProfile = {
  createdAt: string;
  email?: string;
  id: string;
  name: string;
  updatedAt: string;
};

export type PublicChannelProfile = {
  apiFormat: ChannelApiFormat;
  baseUrl: string;
  createdAt: string;
  enabled: boolean;
  failoverPriority: number | null;
  hasApiKey: boolean;
  hasCustomHeaders: boolean;
  id: string;
  model: string;
  models: ChannelModel[];
  name: string;
  notes: string;
  order: number;
  requestMaxRetries: number;
  streamIdleTimeoutMs: number;
  updatedAt: string;
};

export type RouterChannel = {
  apiFormat: ChannelApiFormat;
  apiKey: string;
  baseUrl: string;
  enabled: boolean;
  failoverPriority: number | null;
  headers: Record<string, string>;
  id: string;
  model: string;
  name: string;
  order: number;
  queryParams: Record<string, string>;
  requestMaxRetries: number;
  streamIdleTimeoutMs: number;
};

export type PublicProfileState = {
  accounts: PublicAccountProfile[];
  active: ActiveProfile | null;
  channels: PublicChannelProfile[];
  settings: {
    retryFailedChannelRequests: boolean;
    shareAccountTasks: boolean;
    sharedAccountStateId: string | null;
    systemPrompt: string;
  };
};

export type ChannelExport = {
  apiFormat: ChannelApiFormat;
  apiKey: string;
  baseUrl: string;
  enabled: boolean;
  failoverPriority: number | null;
  headers: Record<string, string>;
  model: string;
  models: ChannelModel[];
  name: string;
  notes: string;
  queryParams: Record<string, string>;
  requestMaxRetries: number;
  streamIdleTimeoutMs: number;
};

export type RuntimeSelection = {
  codexHome: string;
  environment: Record<string, string | undefined>;
};

type ProfileStoreOptions = {
  baseCodexHome?: string;
  baseCodexSqliteHome?: string;
  dataDirectory: string;
  sharedDirectoryNames?: string[];
  vaultSecret: string;
};

function defaultCodexHome(): string {
  return path.join(os.homedir(), ".codex");
}

async function canonicalizePath(candidatePath: string): Promise<string> {
  const resolvedPath = path.resolve(candidatePath);
  try {
    return await fs.realpath(resolvedPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw error;
    }
    const parentPath = path.dirname(resolvedPath);
    if (parentPath === resolvedPath) {
      return resolvedPath;
    }
    return path.join(
      await canonicalizePath(parentPath),
      path.basename(resolvedPath),
    );
  }
}

function isPathWithin(candidatePath: string, rootPath: string): boolean {
  const relative = path.relative(
    path.resolve(rootPath),
    path.resolve(candidatePath),
  );
  return (
    relative === "" ||
    (relative !== ".." &&
      !relative.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relative))
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizeName(value: unknown, field = "name"): string {
  if (typeof value !== "string") {
    throw new Error(`${field} must be a string`);
  }
  const normalized = value.trim();
  if (!normalized || normalized.length > 80) {
    throw new Error(`${field} must contain 1 to 80 characters`);
  }
  return normalized;
}

function normalizeModel(value: unknown): string {
  if (typeof value !== "string") {
    throw new Error("model must be a string");
  }
  const normalized = value.trim();
  if (!normalized || normalized.length > 160) {
    throw new Error("model must contain 1 to 160 characters");
  }
  return normalized;
}

function normalizeSystemPrompt(value: unknown): string {
  if (typeof value !== "string") {
    throw new Error("systemPrompt must be a string");
  }
  return value.replaceAll("\r\n", "\n").trim();
}

function isLoopbackHostname(hostname: string): boolean {
  const normalized = hostname.toLowerCase().replace(/^\[([^\]]+)\]$/, "$1");
  if (normalized === "localhost" || normalized === "::1") {
    return true;
  }
  return isIP(normalized) === 4 && normalized.startsWith("127.");
}

function normalizeBaseUrl(value: unknown): string {
  if (typeof value !== "string") {
    throw new Error("baseUrl must be a string");
  }
  const normalized = value.trim().replace(/\/+$/, "");
  if (!normalized || normalized.length > 2_048) {
    throw new Error("baseUrl must contain 1 to 2048 characters");
  }
  let parsed: URL;
  try {
    parsed = new URL(normalized);
  } catch {
    throw new Error("baseUrl must be a valid URL");
  }
  if (
    parsed.protocol !== "https:" &&
    !(parsed.protocol === "http:" && isLoopbackHostname(parsed.hostname))
  ) {
    throw new Error(
      "baseUrl must use https unless it targets localhost or a loopback IP",
    );
  }
  if (parsed.username || parsed.password) {
    throw new Error("baseUrl must not contain embedded credentials");
  }
  if (parsed.hash) {
    throw new Error("baseUrl must not contain a fragment");
  }
  if (parsed.search || parsed.href.includes("?")) {
    throw new Error("baseUrl must not contain a query");
  }
  return normalized;
}

function normalizeApiKey(value: unknown): string {
  if (value === undefined || value === null) {
    return "";
  }
  if (typeof value !== "string" || value.length > 16_384) {
    throw new Error("apiKey must be a string shorter than 16384 characters");
  }
  return value.trim();
}

function normalizeApiFormat(value: unknown): ChannelApiFormat {
  if (value === undefined || value === "responses") {
    return "responses";
  }
  if (value === "chat_completions") {
    return value;
  }
  if (value === "anthropic_messages") {
    return value;
  }
  throw new Error(
    "apiFormat must be responses, chat_completions, or anthropic_messages",
  );
}

function normalizeNotes(value: unknown): string {
  if (value === undefined || value === null) return "";
  if (typeof value !== "string" || value.length > 1_000) {
    throw new Error("notes must be a string shorter than 1000 characters");
  }
  return value.trim();
}

function normalizeBoolean(value: unknown, defaultValue: boolean): boolean {
  if (value === undefined) return defaultValue;
  if (typeof value !== "boolean") {
    throw new Error("enabled must be a boolean");
  }
  return value;
}

function normalizeInteger(
  value: unknown,
  field: string,
  minimum: number,
  maximum: number,
  defaultValue: number,
): number {
  if (value === undefined) return defaultValue;
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < minimum ||
    value > maximum
  ) {
    throw new Error(
      `${field} must be an integer from ${minimum} to ${maximum}`,
    );
  }
  return value;
}

function normalizeFailoverPriority(value: unknown): number | null {
  if (value === undefined || value === null || value === "") return null;
  return normalizeInteger(value, "failoverPriority", 1, 100, 1);
}

function normalizeStringMap(
  value: unknown,
  field: string,
): Record<string, string> {
  if (value === undefined || value === null || value === "") return {};
  let parsed: unknown = value;
  if (typeof value === "string") {
    try {
      parsed = JSON.parse(value) as unknown;
    } catch {
      throw new Error(`${field} must be a valid JSON object`);
    }
  }
  if (!isRecord(parsed)) {
    throw new Error(`${field} must be a JSON object`);
  }
  const entries = Object.entries(parsed);
  if (entries.length > 64) {
    throw new Error(`${field} must contain at most 64 entries`);
  }
  const normalized: Record<string, string> = {};
  for (const [key, entryValue] of entries) {
    const normalizedKey = key.trim();
    if (
      !normalizedKey ||
      normalizedKey.length > 128 ||
      typeof entryValue !== "string" ||
      entryValue.length > 8_192
    ) {
      throw new Error(`${field} contains an invalid key or value`);
    }
    normalized[normalizedKey] = entryValue;
  }
  return normalized;
}

function normalizeHeaders(value: unknown): Record<string, string> {
  const headers = normalizeStringMap(value, "headers");
  const forbidden = new Set([
    "connection",
    "content-length",
    "host",
    "proxy-authorization",
    "transfer-encoding",
    "upgrade",
  ]);
  for (const name of Object.keys(headers)) {
    if (
      !/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(name) ||
      forbidden.has(name.toLowerCase())
    ) {
      throw new Error(`headers contains forbidden header ${name}`);
    }
  }
  return headers;
}

function normalizeModels(
  value: unknown,
  fallbackModel: string,
): ChannelModel[] {
  if (value === undefined) {
    return [{ id: fallbackModel }];
  }
  if (!Array.isArray(value) || value.length > 256) {
    throw new Error("models must be an array with at most 256 entries");
  }
  const seen = new Set<string>();
  const models: ChannelModel[] = [];
  for (const item of value) {
    const record = typeof item === "string" ? { id: item } : item;
    if (!isRecord(record)) throw new Error("models contains an invalid item");
    const id = normalizeModel(record.id);
    if (seen.has(id)) continue;
    seen.add(id);
    const displayName =
      record.displayName === undefined
        ? undefined
        : normalizeName(record.displayName, "model displayName");
    const contextWindow =
      record.contextWindow === undefined
        ? undefined
        : normalizeInteger(
            record.contextWindow,
            "contextWindow",
            1,
            10_000_000,
            1,
          );
    models.push({
      id,
      ...(displayName ? { displayName } : {}),
      ...(contextWindow ? { contextWindow } : {}),
    });
  }
  if (!seen.has(fallbackModel)) models.unshift({ id: fallbackModel });
  return models;
}

function parseAuthJson(rawValue: unknown): {
  email?: string;
  normalized: string;
} {
  if (typeof rawValue !== "string" || !rawValue.trim()) {
    throw new Error("authJson must be a non-empty JSON string");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawValue);
  } catch {
    throw new Error("authJson is not valid JSON");
  }
  if (!isRecord(parsed)) {
    throw new Error("authJson must contain a JSON object");
  }
  return {
    email: extractEmailFromAuth(parsed),
    normalized: `${JSON.stringify(parsed, null, 2)}\n`,
  };
}

function decodeJwtPayload(token: unknown): Record<string, unknown> | null {
  if (typeof token !== "string") {
    return null;
  }
  const parts = token.split(".");
  if (parts.length < 2 || !parts[1]) {
    return null;
  }
  try {
    const value = JSON.parse(
      Buffer.from(parts[1], "base64url").toString("utf8"),
    ) as unknown;
    return isRecord(value) ? value : null;
  } catch {
    return null;
  }
}

function extractEmailFromAuth(
  auth: Record<string, unknown>,
): string | undefined {
  const directEmail = auth.email;
  if (typeof directEmail === "string" && directEmail.includes("@")) {
    return directEmail.slice(0, 254);
  }
  const tokens = isRecord(auth.tokens) ? auth.tokens : null;
  const jwtPayload = decodeJwtPayload(tokens?.id_token);
  const email = jwtPayload?.email;
  return typeof email === "string" && email.includes("@")
    ? email.slice(0, 254)
    : undefined;
}

function escapeTomlString(value: string): string {
  return JSON.stringify(value);
}

function setRootTomlValue(
  source: string,
  key: string,
  renderedValue: string | null,
): string {
  const lines = source.replaceAll("\r\n", "\n").split("\n");
  const escapedKey = key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const keyPattern = new RegExp(`^\\s*${escapedKey}\\s*=`);
  const output: string[] = [];
  let inRoot = true;
  let found = false;
  let skippedMultilineDelimiter: `"""` | `'''` | null = null;

  for (const line of lines) {
    if (skippedMultilineDelimiter) {
      if (line.includes(skippedMultilineDelimiter)) {
        skippedMultilineDelimiter = null;
      }
      continue;
    }
    if (/^\s*\[/.test(line)) {
      inRoot = false;
    }
    if (inRoot && keyPattern.test(line)) {
      if (!found && renderedValue !== null) {
        output.push(`${key} = ${renderedValue}`);
      }
      found = true;
      const assignedValue = line.slice(line.indexOf("=") + 1).trimStart();
      for (const delimiter of [`"""`, `'''`] as const) {
        if (
          assignedValue.startsWith(delimiter) &&
          !assignedValue.slice(delimiter.length).includes(delimiter)
        ) {
          skippedMultilineDelimiter = delimiter;
          break;
        }
      }
      continue;
    }
    output.push(line);
  }

  if (renderedValue !== null && !found) {
    let insertionIndex = output.findIndex((line) => /^\s*\[/.test(line));
    if (insertionIndex < 0) {
      insertionIndex = output.length;
    }
    output.splice(insertionIndex, 0, `${key} = ${renderedValue}`);
  }
  return output.join("\n").replace(/^\n+/, "");
}

function removeTomlTable(source: string, tableName: string): string {
  const lines = source.replaceAll("\r\n", "\n").split("\n");
  const output: string[] = [];
  let skipping = false;
  for (const line of lines) {
    const header = line.match(/^\s*\[\[?([^\]]+)\]\]?\s*(?:#.*)?$/);
    if (header) {
      const name = header[1]?.trim() ?? "";
      if (name === tableName || name.startsWith(`${tableName}.`)) {
        skipping = true;
        continue;
      }
      skipping = false;
    }
    if (!skipping) {
      output.push(line);
    }
  }
  return output
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trimEnd();
}

function applySystemPrompt(baseConfig: string, systemPrompt: string): string {
  return systemPrompt
    ? setRootTomlValue(
        baseConfig,
        "developer_instructions",
        escapeTomlString(systemPrompt),
      )
    : baseConfig;
}

function buildAccountConfig(baseConfig: string, systemPrompt = ""): string {
  let config = removeTomlTable(
    baseConfig,
    `model_providers.${MANAGED_PROVIDER_ID}`,
  );
  config = applySystemPrompt(config, systemPrompt);
  config = setRootTomlValue(
    config,
    "model_provider",
    escapeTomlString("openai"),
  );
  config = setRootTomlValue(
    config,
    "cli_auth_credentials_store",
    escapeTomlString("file"),
  );
  return `${config.trim()}\n`;
}

function buildChannelConfig(
  baseConfig: string,
  channel: ChannelProfileRecord,
  hasApiKey: boolean,
  routerBaseUrl?: string,
  systemPrompt = "",
): string {
  let config = removeTomlTable(
    baseConfig,
    `model_providers.${MANAGED_PROVIDER_ID}`,
  );
  config = applySystemPrompt(config, systemPrompt);
  config = setRootTomlValue(
    config,
    "model_provider",
    escapeTomlString(MANAGED_PROVIDER_ID),
  );
  config = setRootTomlValue(config, "model", escapeTomlString(channel.model));
  const providerLines = [
    `[model_providers.${MANAGED_PROVIDER_ID}]`,
    `name = ${escapeTomlString(channel.name)}`,
    `base_url = ${escapeTomlString(routerBaseUrl ?? channel.baseUrl)}`,
    `wire_api = "responses"`,
    `request_max_retries = ${routerBaseUrl ? 0 : channel.requestMaxRetries}`,
    `stream_max_retries = ${routerBaseUrl ? 0 : channel.requestMaxRetries}`,
    `stream_idle_timeout_ms = ${channel.streamIdleTimeoutMs}`,
  ];
  if (hasApiKey || routerBaseUrl) {
    providerLines.push(`env_key = "${CHANNEL_API_KEY_ENV}"`);
  }
  return `${config.trim()}\n\n${providerLines.join("\n")}\n`;
}

async function readTextIfPresent(filePath: string): Promise<string> {
  try {
    return await fs.readFile(filePath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return "";
    }
    throw error;
  }
}

async function writePrivateFile(
  filePath: string,
  value: string,
): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const temporaryPath = `${filePath}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  const handle = await fs.open(temporaryPath, "wx", 0o600);
  try {
    await handle.writeFile(value, "utf8");
    await handle.sync();
  } finally {
    await handle.close();
  }
  try {
    await fs.rename(temporaryPath, filePath);
  } catch (error) {
    if (
      process.platform !== "win32" ||
      !["EEXIST", "EPERM"].includes((error as NodeJS.ErrnoException).code ?? "")
    ) {
      throw error;
    }
    await fs.copyFile(temporaryPath, filePath);
    await fs.rm(temporaryPath, { force: true });
  }
  await fs.chmod(filePath, 0o600).catch(() => undefined);
}

async function readOrCreateSalt(filePath: string): Promise<Buffer> {
  try {
    return await fs.readFile(filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw error;
    }
  }
  const value = randomBytes(16);
  await fs.mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
  try {
    await fs.writeFile(filePath, value, { flag: "wx", mode: 0o600 });
    return value;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
      throw error;
    }
    return await fs.readFile(filePath);
  }
}

function processIsRunning(processId: number): boolean {
  if (!Number.isInteger(processId) || processId <= 0) {
    return false;
  }
  try {
    process.kill(processId, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function acquireInstanceLock(dataDirectory: string): Promise<void> {
  const lockPath = path.join(dataDirectory, "instance.lock");
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      await fs.writeFile(lockPath, `${process.pid}\n`, {
        encoding: "utf8",
        flag: "wx",
        mode: 0o600,
      });
      process.once("exit", () => {
        try {
          const owner = Number(fsSync.readFileSync(lockPath, "utf8").trim());
          if (owner === process.pid) {
            fsSync.unlinkSync(lockPath);
          }
        } catch {
          // Best-effort cleanup; stale locks are reclaimed on next startup.
        }
      });
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
        throw error;
      }
      const owner = Number(
        await fs.readFile(lockPath, "utf8").catch(() => "0"),
      );
      if (processIsRunning(owner)) {
        throw new Error(
          `Profile data directory is already in use by process ${owner}`,
        );
      }
      await fs.rm(lockPath, { force: true });
    }
  }
  throw new Error("Unable to acquire profile data directory lock");
}

function emptyState(): StoreData {
  return {
    accounts: [],
    active: null,
    channels: [],
    settings: {
      retryFailedChannelRequests: true,
      shareAccountTasks: false,
      sharedAccountStateId: null,
      systemPrompt: "",
    },
    version: STATE_VERSION,
  };
}

function validateLoadedState(value: unknown): {
  migrated: boolean;
  state: StoreData;
} {
  if (
    !isRecord(value) ||
    !Array.isArray(value.accounts) ||
    !Array.isArray(value.channels) ||
    ![1, 2, 3, 4, STATE_VERSION].includes(Number(value.version))
  ) {
    throw new Error("Unsupported or invalid profile store format");
  }
  if (value.version === STATE_VERSION) {
    if (
      !isRecord(value.settings) ||
      typeof value.settings.retryFailedChannelRequests !== "boolean" ||
      typeof value.settings.shareAccountTasks !== "boolean" ||
      typeof value.settings.systemPrompt !== "string" ||
      (value.settings.shareAccountTasks &&
        value.settings.sharedAccountStateId === null) ||
      (value.settings.sharedAccountStateId !== null &&
        (typeof value.settings.sharedAccountStateId !== "string" ||
          !/^[0-9a-f-]{36}$/i.test(value.settings.sharedAccountStateId)))
    ) {
      throw new Error("Unsupported or invalid profile settings");
    }
    return { migrated: false, state: value as StoreData };
  }
  if (value.version === 4) {
    if (
      !isRecord(value.settings) ||
      typeof value.settings.shareAccountTasks !== "boolean" ||
      typeof value.settings.systemPrompt !== "string" ||
      (value.settings.shareAccountTasks &&
        value.settings.sharedAccountStateId === null) ||
      (value.settings.sharedAccountStateId !== null &&
        (typeof value.settings.sharedAccountStateId !== "string" ||
          !/^[0-9a-f-]{36}$/i.test(value.settings.sharedAccountStateId)))
    ) {
      throw new Error("Unsupported or invalid profile settings");
    }
    return {
      migrated: true,
      state: {
        ...(value as unknown as Omit<StoreData, "settings" | "version">),
        settings: {
          retryFailedChannelRequests: true,
          shareAccountTasks: value.settings.shareAccountTasks,
          sharedAccountStateId: value.settings.sharedAccountStateId,
          systemPrompt: value.settings.systemPrompt,
        },
        version: STATE_VERSION,
      },
    };
  }
  if (value.version === 3) {
    if (
      !isRecord(value.settings) ||
      typeof value.settings.shareAccountTasks !== "boolean" ||
      (value.settings.shareAccountTasks &&
        value.settings.sharedAccountStateId === null) ||
      (value.settings.sharedAccountStateId !== null &&
        (typeof value.settings.sharedAccountStateId !== "string" ||
          !/^[0-9a-f-]{36}$/i.test(value.settings.sharedAccountStateId)))
    ) {
      throw new Error("Unsupported or invalid profile settings");
    }
    return {
      migrated: true,
      state: {
        ...(value as unknown as Omit<StoreData, "settings" | "version">),
        settings: {
          retryFailedChannelRequests: true,
          shareAccountTasks: value.settings.shareAccountTasks,
          sharedAccountStateId: value.settings.sharedAccountStateId,
          systemPrompt: "",
        },
        version: STATE_VERSION,
      },
    };
  }
  const settings: StoreData["settings"] = {
    retryFailedChannelRequests: true,
    shareAccountTasks: false,
    sharedAccountStateId: null,
    systemPrompt: "",
  };
  if (value.version === 2) {
    return {
      migrated: true,
      state: {
        ...(value as Omit<StoreData, "settings" | "version">),
        settings,
        version: STATE_VERSION,
      },
    };
  }
  const channels = value.channels.map((legacy, index) => {
    if (!isRecord(legacy)) {
      throw new Error("Unsupported or invalid channel profile");
    }
    const model = normalizeModel(legacy.model);
    return {
      ...legacy,
      apiFormat: "responses" as const,
      enabled: true,
      failoverPriority: null,
      models: [{ id: model }],
      notes: "",
      order: index,
      requestMaxRetries: 0,
      streamIdleTimeoutMs: 300_000,
    } as ChannelProfileRecord;
  });
  return {
    migrated: true,
    state: {
      ...(value as Omit<StoreData, "channels" | "settings" | "version">),
      channels,
      settings,
      version: STATE_VERSION,
    },
  };
}

export class ProfileStore {
  readonly baseCodexHome: string;
  readonly baseCodexSqliteHome: string;
  readonly dataDirectory: string;
  private readonly defaultRuntimeCodexHome: string;
  private readonly profileRuntimeRoot: string;
  private readonly runtimeStateRoot: string;
  private readonly sharedDirectoryNames: string[];
  private state: StoreData = emptyState();
  private readonly statePath: string;
  private readonly vaultKey: Buffer;
  private channelRouter:
    | { baseUrl: string; internalApiKey: string }
    | undefined;

  private constructor({
    baseCodexHome,
    baseCodexSqliteHome,
    dataDirectory,
    sharedDirectoryNames,
    vaultKey,
  }: {
    baseCodexHome: string;
    baseCodexSqliteHome: string;
    dataDirectory: string;
    sharedDirectoryNames: string[];
    vaultKey: Buffer;
  }) {
    this.baseCodexHome = baseCodexHome;
    this.baseCodexSqliteHome = baseCodexSqliteHome;
    this.dataDirectory = dataDirectory;
    this.defaultRuntimeCodexHome = path.join(
      dataDirectory,
      "runtime",
      "default-codex-home",
    );
    this.profileRuntimeRoot = path.join(dataDirectory, "runtime", "profiles");
    this.runtimeStateRoot = path.join(dataDirectory, "runtime", "state");
    this.sharedDirectoryNames = sharedDirectoryNames;
    this.statePath = path.join(dataDirectory, "profiles.json");
    this.vaultKey = vaultKey;
  }

  static async create(options: ProfileStoreOptions): Promise<ProfileStore> {
    const requestedDataDirectory = path.resolve(options.dataDirectory);
    await fs.mkdir(requestedDataDirectory, { recursive: true, mode: 0o700 });
    const dataDirectory = await canonicalizePath(requestedDataDirectory);
    const baseCodexHome = await canonicalizePath(
      options.baseCodexHome?.trim() || defaultCodexHome(),
    );
    const baseCodexSqliteHome = await canonicalizePath(
      options.baseCodexSqliteHome?.trim() || baseCodexHome,
    );
    await acquireInstanceLock(dataDirectory);
    const salt = await readOrCreateSalt(path.join(dataDirectory, "vault.salt"));
    const vaultKey = scryptSync(options.vaultSecret, salt, 32);
    const sharedDirectoryNames = (
      options.sharedDirectoryNames ?? ["skills", "plugins", "rules"]
    ).filter((name) => /^[a-zA-Z0-9._-]+$/.test(name));
    const store = new ProfileStore({
      baseCodexHome,
      baseCodexSqliteHome,
      dataDirectory,
      sharedDirectoryNames,
      vaultKey,
    });
    await store.load();
    return store;
  }

  private async load(): Promise<void> {
    try {
      const loaded = validateLoadedState(
        JSON.parse(await fs.readFile(this.statePath, "utf8")) as unknown,
      );
      this.state = loaded.state;
      if (loaded.migrated) {
        await this.save();
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        this.state = emptyState();
        await this.save();
        return;
      }
      throw error;
    }
    const active = this.state.active;
    if (active?.mode === "channel") {
      const channel = this.state.channels.find(
        (candidate) => candidate.id === active.profileId,
      );
      if (channel) {
        try {
          normalizeBaseUrl(channel.baseUrl);
        } catch (error) {
          console.warn(
            `[profiles] disabled an active channel with an unsafe baseUrl: ${
              error instanceof Error ? error.message : "invalid baseUrl"
            }`,
          );
          this.state.active = null;
          await this.save();
        }
      }
    }
  }

  private async save(): Promise<void> {
    await writePrivateFile(
      this.statePath,
      `${JSON.stringify(this.state, null, 2)}\n`,
    );
  }

  private encrypt(value: string, aad: string): EncryptedValue {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.vaultKey, iv);
    cipher.setAAD(Buffer.from(aad, "utf8"));
    const ciphertext = Buffer.concat([
      cipher.update(value, "utf8"),
      cipher.final(),
    ]);
    return {
      ciphertext: ciphertext.toString("base64"),
      iv: iv.toString("base64"),
      tag: cipher.getAuthTag().toString("base64"),
    };
  }

  private decrypt(value: EncryptedValue, aad: string): string {
    const decipher = createDecipheriv(
      "aes-256-gcm",
      this.vaultKey,
      Buffer.from(value.iv, "base64"),
    );
    decipher.setAAD(Buffer.from(aad, "utf8"));
    decipher.setAuthTag(Buffer.from(value.tag, "base64"));
    return Buffer.concat([
      decipher.update(Buffer.from(value.ciphertext, "base64")),
      decipher.final(),
    ]).toString("utf8");
  }

  private channelSecret(channel: ChannelProfileRecord): ChannelSecret {
    const parsed = JSON.parse(
      this.decrypt(channel.secret, `channel:${channel.id}:v1`),
    ) as unknown;
    if (!isRecord(parsed)) {
      throw new Error("Invalid encrypted channel secret");
    }
    return {
      apiKey: typeof parsed.apiKey === "string" ? parsed.apiKey : "",
      headers: normalizeHeaders(parsed.headers),
      queryParams: normalizeStringMap(parsed.queryParams, "queryParams"),
    };
  }

  configureChannelRouter(baseUrl: string, internalApiKey: string): void {
    this.channelRouter = {
      baseUrl: normalizeBaseUrl(baseUrl),
      internalApiKey: normalizeApiKey(internalApiKey),
    };
  }

  private runtimeStateHome(mode: ActiveProfile["mode"], id: string): string {
    if (!/^[0-9a-f-]{36}$/i.test(id)) {
      throw new Error("Invalid profile id");
    }
    return path.join(this.runtimeStateRoot, mode, id);
  }

  private accountStateHome(id: string): string {
    const sharedStateId = this.state.settings.shareAccountTasks
      ? this.state.settings.sharedAccountStateId
      : null;
    return this.runtimeStateHome("account", sharedStateId ?? id);
  }

  private accountRuntimeHome(id: string): string {
    const sharedStateId = this.state.settings.shareAccountTasks
      ? this.state.settings.sharedAccountStateId
      : null;
    return this.profileRuntimeHome("account", sharedStateId ?? id);
  }

  private profileRuntimeHome(mode: ActiveProfile["mode"], id: string): string {
    if (!/^[0-9a-f-]{36}$/i.test(id)) {
      throw new Error("Invalid profile id");
    }
    return path.join(this.profileRuntimeRoot, mode, id);
  }

  private async removeRuntimeAuth(runtimeHome: string): Promise<void> {
    const resolvedRuntimeHome = path.resolve(runtimeHome);
    const authPath = path.resolve(resolvedRuntimeHome, "auth.json");
    if (path.dirname(authPath) !== resolvedRuntimeHome) {
      throw new Error("Invalid runtime auth path");
    }
    await fs.rm(authPath, { force: true });
  }

  private async removeRuntimeDirectory(
    targetPath: string,
    expectedParentPath: string,
  ): Promise<void> {
    const target = path.resolve(targetPath);
    const expectedParent = path.resolve(expectedParentPath);
    if (path.dirname(target) !== expectedParent) {
      throw new Error("Invalid runtime directory path");
    }
    await fs.rm(target, {
      force: true,
      maxRetries: 3,
      recursive: true,
      retryDelay: 100,
    });
  }

  private async linkSharedDirectories(runtimeHome: string): Promise<void> {
    for (const name of this.sharedDirectoryNames) {
      const source = path.join(this.baseCodexHome, name);
      const target = path.join(runtimeHome, name);
      try {
        const sourceStat = await fs.stat(source);
        if (!sourceStat.isDirectory()) {
          continue;
        }
      } catch {
        continue;
      }
      try {
        await fs.lstat(target);
        continue;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
          continue;
        }
      }
      await fs
        .symlink(
          source,
          target,
          process.platform === "win32" ? "junction" : "dir",
        )
        .catch(() => undefined);
    }

    for (const name of [
      "AGENTS.md",
      "AGENTS.override.md",
      "requirements.toml",
    ]) {
      const source = path.join(this.baseCodexHome, name);
      const target = path.join(runtimeHome, name);
      try {
        await fs.copyFile(source, target);
        await fs.chmod(target, 0o600).catch(() => undefined);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
          console.warn(`[profiles] unable to copy shared file ${name}`, error);
        }
      }
    }
  }

  private async materializeAccount(
    account: AccountProfileRecord,
  ): Promise<string> {
    const runtimeHome = this.accountRuntimeHome(account.id);
    await fs.mkdir(runtimeHome, { recursive: true, mode: 0o700 });
    await fs.mkdir(this.accountStateHome(account.id), {
      recursive: true,
      mode: 0o700,
    });
    const baseConfig = await readTextIfPresent(
      path.join(this.baseCodexHome, "config.toml"),
    );
    await writePrivateFile(
      path.join(runtimeHome, "config.toml"),
      buildAccountConfig(baseConfig, this.state.settings.systemPrompt),
    );
    await writePrivateFile(
      path.join(runtimeHome, "auth.json"),
      this.decrypt(account.auth, `account:${account.id}:v1`),
    );
    await this.linkSharedDirectories(runtimeHome);
    return runtimeHome;
  }

  private async materializeChannel(channel: ChannelProfileRecord): Promise<{
    apiKey: string;
    runtimeHome: string;
  }> {
    const runtimeHome = this.profileRuntimeHome("channel", channel.id);
    await fs.mkdir(runtimeHome, { recursive: true, mode: 0o700 });
    await fs.mkdir(this.runtimeStateHome("channel", channel.id), {
      recursive: true,
      mode: 0o700,
    });
    const secret = this.channelSecret(channel);
    const apiKey = secret.apiKey;
    const validatedChannel = {
      ...channel,
      baseUrl: normalizeBaseUrl(channel.baseUrl),
    };
    const baseConfig = await readTextIfPresent(
      path.join(this.baseCodexHome, "config.toml"),
    );
    await writePrivateFile(
      path.join(runtimeHome, "config.toml"),
      buildChannelConfig(
        baseConfig,
        validatedChannel,
        Boolean(apiKey),
        this.channelRouter?.baseUrl,
        this.state.settings.systemPrompt,
      ),
    );
    await this.removeRuntimeAuth(runtimeHome);
    await this.linkSharedDirectories(runtimeHome);
    return {
      apiKey: this.channelRouter?.internalApiKey ?? apiKey,
      runtimeHome,
    };
  }

  private async materializeDefault(): Promise<string> {
    const runtimeHome = this.defaultRuntimeCodexHome;
    await fs.mkdir(runtimeHome, { recursive: true, mode: 0o700 });
    const baseConfig = await readTextIfPresent(
      path.join(this.baseCodexHome, "config.toml"),
    );
    await writePrivateFile(
      path.join(runtimeHome, "config.toml"),
      `${applySystemPrompt(
        baseConfig,
        this.state.settings.systemPrompt,
      ).trim()}\n`,
    );
    if (this.state.defaultAuth === undefined) {
      try {
        const { normalized } = parseAuthJson(
          await fs.readFile(path.join(this.baseCodexHome, "auth.json"), "utf8"),
        );
        this.state.defaultAuth = this.encrypt(normalized, "default-auth:v1");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
          throw error;
        }
        this.state.defaultAuth = null;
      }
      await this.save();
    }
    if (this.state.defaultAuth) {
      await writePrivateFile(
        path.join(runtimeHome, "auth.json"),
        this.decrypt(this.state.defaultAuth, "default-auth:v1"),
      );
    } else {
      await this.removeRuntimeAuth(runtimeHome);
    }
    await this.linkSharedDirectories(runtimeHome);
    return runtimeHome;
  }

  private async syncActiveAccountCredentials(): Promise<void> {
    const active = this.state.active;
    if (active?.mode !== "account") {
      return;
    }
    const account = this.state.accounts.find(
      (candidate) => candidate.id === active.profileId,
    );
    if (!account) {
      return;
    }
    let projectedAuth: string;
    try {
      projectedAuth = await fs.readFile(
        path.join(this.accountRuntimeHome(account.id), "auth.json"),
        "utf8",
      );
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return;
      }
      throw error;
    }
    const { email, normalized } = parseAuthJson(projectedAuth);
    if (normalized === this.decrypt(account.auth, `account:${account.id}:v1`)) {
      return;
    }
    account.auth = this.encrypt(normalized, `account:${account.id}:v1`);
    account.email = email;
    account.updatedAt = new Date().toISOString();
    await this.save();
  }

  private async syncDefaultCredentials(): Promise<void> {
    if (this.state.active !== null) {
      return;
    }
    let normalized: string | null = null;
    try {
      normalized = parseAuthJson(
        await fs.readFile(
          path.join(this.defaultRuntimeCodexHome, "auth.json"),
          "utf8",
        ),
      ).normalized;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        throw error;
      }
      if (this.state.defaultAuth === undefined) {
        return;
      }
    }
    const previous = this.state.defaultAuth
      ? this.decrypt(this.state.defaultAuth, "default-auth:v1")
      : null;
    if (normalized === previous && this.state.defaultAuth !== undefined) {
      return;
    }
    this.state.defaultAuth = normalized
      ? this.encrypt(normalized, "default-auth:v1")
      : null;
    await this.save();
  }

  private async syncCurrentCredentials(): Promise<void> {
    if (this.state.active?.mode === "account") {
      await this.syncActiveAccountCredentials();
      return;
    }
    if (this.state.active === null) {
      await this.syncDefaultCredentials();
    }
  }

  async prepareActiveRuntime(): Promise<RuntimeSelection> {
    await this.syncCurrentCredentials();
    const active = this.state.active;
    if (!active) {
      const runtimeHome = await this.materializeDefault();
      return {
        codexHome: runtimeHome,
        environment: {
          CODEX_HOME: runtimeHome,
          CODEX_SQLITE_HOME: this.baseCodexSqliteHome,
          CODEX_WEB_CHANNEL_API_KEY: undefined,
        },
      };
    }

    if (active.mode === "account") {
      const account = this.state.accounts.find(
        (candidate) => candidate.id === active.profileId,
      );
      if (!account) {
        throw new Error(
          `Active account profile not found: ${active.profileId}`,
        );
      }
      const runtimeHome = await this.materializeAccount(account);
      return {
        codexHome: runtimeHome,
        environment: {
          CODEX_HOME: runtimeHome,
          CODEX_SQLITE_HOME: this.accountStateHome(account.id),
          CODEX_WEB_CHANNEL_API_KEY: undefined,
        },
      };
    }

    const channel = this.state.channels.find(
      (candidate) => candidate.id === active.profileId,
    );
    if (!channel) {
      throw new Error(`Active channel profile not found: ${active.profileId}`);
    }
    const { apiKey, runtimeHome } = await this.materializeChannel(channel);
    return {
      codexHome: runtimeHome,
      environment: {
        CODEX_HOME: runtimeHome,
        CODEX_SQLITE_HOME: this.runtimeStateHome("channel", channel.id),
        CODEX_WEB_CHANNEL_API_KEY: apiKey || undefined,
      },
    };
  }

  publicState(): PublicProfileState {
    return {
      accounts: this.state.accounts.map(
        ({ auth: _auth, ...account }) => account,
      ),
      active: this.state.active,
      channels: this.state.channels.map((channel) => {
        const { secret: _secret, ...visible } = channel;
        let hasApiKey = true;
        let hasCustomHeaders = true;
        try {
          const secret = this.channelSecret(channel);
          hasApiKey = Boolean(secret.apiKey);
          hasCustomHeaders =
            Object.keys(secret.headers).length > 0 ||
            Object.keys(secret.queryParams).length > 0;
        } catch {
          hasApiKey = true;
          hasCustomHeaders = true;
        }
        return { ...visible, hasApiKey, hasCustomHeaders };
      }),
      settings: { ...this.state.settings },
    };
  }

  async setAccountTaskSharing(
    enabledValue: unknown,
  ): Promise<PublicProfileState["settings"]> {
    if (typeof enabledValue !== "boolean") {
      throw new Error("enabled must be a boolean");
    }

    await this.syncCurrentCredentials();
    const previousSettings = { ...this.state.settings };
    let sharedAccountStateId = previousSettings.sharedAccountStateId;
    if (enabledValue && !sharedAccountStateId) {
      sharedAccountStateId =
        (this.state.active?.mode === "account"
          ? this.state.active.profileId
          : this.state.accounts[0]?.id) ?? randomUUID();
    }
    const nextSettings: StoreData["settings"] = {
      retryFailedChannelRequests: previousSettings.retryFailedChannelRequests,
      shareAccountTasks: enabledValue,
      sharedAccountStateId,
      systemPrompt: previousSettings.systemPrompt,
    };
    if (
      nextSettings.shareAccountTasks === previousSettings.shareAccountTasks &&
      nextSettings.sharedAccountStateId ===
        previousSettings.sharedAccountStateId
    ) {
      return previousSettings;
    }

    this.state.settings = nextSettings;
    try {
      if (nextSettings.shareAccountTasks && sharedAccountStateId) {
        await fs.mkdir(this.runtimeStateHome("account", sharedAccountStateId), {
          recursive: true,
          mode: 0o700,
        });
      }
      const activeAccount =
        this.state.active?.mode === "account"
          ? this.state.accounts.find(
              (account) => account.id === this.state.active?.profileId,
            )
          : undefined;
      if (activeAccount) {
        await this.materializeAccount(activeAccount);
      }
      await this.save();
    } catch (error) {
      this.state.settings = previousSettings;
      throw error;
    }
    return { ...this.state.settings };
  }

  shouldRetryFailedChannelRequests(): boolean {
    return this.state.settings.retryFailedChannelRequests;
  }

  async setRetryFailedChannelRequests(
    enabledValue: unknown,
  ): Promise<PublicProfileState["settings"]> {
    if (typeof enabledValue !== "boolean") {
      throw new Error("enabled must be a boolean");
    }
    if (enabledValue === this.state.settings.retryFailedChannelRequests) {
      return { ...this.state.settings };
    }
    const previousSettings = { ...this.state.settings };
    this.state.settings = {
      ...this.state.settings,
      retryFailedChannelRequests: enabledValue,
    };
    try {
      await this.save();
    } catch (error) {
      this.state.settings = previousSettings;
      throw error;
    }
    return { ...this.state.settings };
  }

  async setSystemPrompt(
    value: unknown,
  ): Promise<PublicProfileState["settings"]> {
    const systemPrompt = normalizeSystemPrompt(value);
    if (systemPrompt === this.state.settings.systemPrompt) {
      return { ...this.state.settings };
    }
    const previousSettings = { ...this.state.settings };
    this.state.settings = {
      ...this.state.settings,
      systemPrompt,
    };
    try {
      await this.save();
    } catch (error) {
      this.state.settings = previousSettings;
      throw error;
    }
    return { ...this.state.settings };
  }

  routerChannel(id: string): RouterChannel {
    const channel = this.state.channels.find(
      (candidate) => candidate.id === id,
    );
    if (!channel) throw new Error("Channel profile not found");
    const secret = this.channelSecret(channel);
    return {
      apiFormat: channel.apiFormat,
      apiKey: secret.apiKey,
      baseUrl: normalizeBaseUrl(channel.baseUrl),
      enabled: channel.enabled,
      failoverPriority: channel.failoverPriority,
      headers: secret.headers,
      id: channel.id,
      model: channel.model,
      name: channel.name,
      order: channel.order,
      queryParams: secret.queryParams,
      requestMaxRetries: channel.requestMaxRetries,
      streamIdleTimeoutMs: channel.streamIdleTimeoutMs,
    };
  }

  routerCandidates(): RouterChannel[] {
    if (this.state.active?.mode !== "channel") return [];
    const activeId = this.state.active.profileId;
    const active = this.routerChannel(activeId);
    const failovers = this.state.channels
      .filter(
        (channel) =>
          channel.id !== activeId &&
          channel.enabled &&
          channel.failoverPriority !== null,
      )
      .sort(
        (left, right) =>
          (left.failoverPriority ?? 101) - (right.failoverPriority ?? 101) ||
          left.order - right.order,
      )
      .map((channel) => this.routerChannel(channel.id));
    return [active, ...failovers];
  }

  isProtectedFilesystemPath(candidatePath: string): boolean {
    return [
      this.dataDirectory,
      this.baseCodexHome,
      this.baseCodexSqliteHome,
    ].some((rootPath) => isPathWithin(candidatePath, rootPath));
  }

  browserSafeRuntimeRoots(): string[] {
    return [
      path.join(this.defaultRuntimeCodexHome, "worktrees"),
      ...this.state.accounts.map((account) =>
        path.join(this.accountRuntimeHome(account.id), "worktrees"),
      ),
      ...this.state.channels.map((channel) =>
        path.join(this.profileRuntimeHome("channel", channel.id), "worktrees"),
      ),
    ];
  }

  isActive(mode: ActiveProfile["mode"], id: string): boolean {
    return (
      this.state.active?.mode === mode && this.state.active.profileId === id
    );
  }

  async cleanupInactiveRuntimeCredentials(): Promise<void> {
    const activeAccountRuntimeHome =
      this.state.active?.mode === "account"
        ? this.accountRuntimeHome(this.state.active.profileId)
        : null;
    const runtimeHomes = [
      ...this.state.channels.map((channel) =>
        this.profileRuntimeHome("channel", channel.id),
      ),
      ...this.state.accounts
        .flatMap((account) => [
          this.accountRuntimeHome(account.id),
          this.profileRuntimeHome("account", account.id),
        ])
        .filter((runtimeHome) => runtimeHome !== activeAccountRuntimeHome),
    ];
    if (this.state.active !== null) {
      runtimeHomes.push(this.defaultRuntimeCodexHome);
    }
    await Promise.all(
      [...new Set(runtimeHomes)].map((runtimeHome) =>
        this.removeRuntimeAuth(runtimeHome),
      ),
    );
  }

  async createAccount(input: {
    authJson: unknown;
    name: unknown;
  }): Promise<PublicAccountProfile> {
    const name = normalizeName(input.name);
    const { email, normalized } = parseAuthJson(input.authJson);
    const now = new Date().toISOString();
    const accountId = randomUUID();
    const account: AccountProfileRecord = {
      auth: this.encrypt(normalized, `account:${accountId}:v1`),
      createdAt: now,
      email,
      id: accountId,
      name,
      updatedAt: now,
    };
    this.state.accounts.push(account);
    await this.save();
    const { auth: _auth, ...visible } = account;
    return visible;
  }

  async importCurrentAccount(
    nameValue: unknown,
  ): Promise<PublicAccountProfile> {
    const authJson = await fs.readFile(
      path.join(this.baseCodexHome, "auth.json"),
      "utf8",
    );
    return await this.createAccount({ authJson, name: nameValue });
  }

  async createChannel(input: {
    apiFormat?: unknown;
    apiKey?: unknown;
    baseUrl: unknown;
    enabled?: unknown;
    failoverPriority?: unknown;
    headers?: unknown;
    model: unknown;
    models?: unknown;
    name: unknown;
    notes?: unknown;
    queryParams?: unknown;
    requestMaxRetries?: unknown;
    streamIdleTimeoutMs?: unknown;
  }): Promise<PublicChannelProfile> {
    const apiKey = normalizeApiKey(input.apiKey);
    const model = normalizeModel(input.model);
    const now = new Date().toISOString();
    const channelId = randomUUID();
    const channel: ChannelProfileRecord = {
      apiFormat: normalizeApiFormat(input.apiFormat),
      baseUrl: normalizeBaseUrl(input.baseUrl),
      createdAt: now,
      enabled: normalizeBoolean(input.enabled, true),
      failoverPriority: normalizeFailoverPriority(input.failoverPriority),
      id: channelId,
      model,
      models: normalizeModels(input.models, model),
      name: normalizeName(input.name),
      notes: normalizeNotes(input.notes),
      order:
        this.state.channels.reduce(
          (maximum, candidate) => Math.max(maximum, candidate.order),
          -1,
        ) + 1,
      requestMaxRetries: normalizeInteger(
        input.requestMaxRetries,
        "requestMaxRetries",
        0,
        10,
        0,
      ),
      secret: this.encrypt(
        JSON.stringify({
          apiKey,
          headers: normalizeHeaders(input.headers),
          queryParams: normalizeStringMap(input.queryParams, "queryParams"),
        }),
        `channel:${channelId}:v1`,
      ),
      streamIdleTimeoutMs: normalizeInteger(
        input.streamIdleTimeoutMs,
        "streamIdleTimeoutMs",
        5_000,
        3_600_000,
        300_000,
      ),
      updatedAt: now,
    };
    this.state.channels.push(channel);
    await this.save();
    const { secret: _secret, ...visible } = channel;
    return {
      ...visible,
      hasApiKey: Boolean(apiKey),
      hasCustomHeaders:
        Object.keys(normalizeHeaders(input.headers)).length > 0 ||
        Object.keys(normalizeStringMap(input.queryParams, "queryParams"))
          .length > 0,
    };
  }

  async updateChannel(
    id: string,
    input: {
      apiFormat?: unknown;
      apiKey?: unknown;
      baseUrl: unknown;
      enabled?: unknown;
      failoverPriority?: unknown;
      headers?: unknown;
      model: unknown;
      models?: unknown;
      name: unknown;
      notes?: unknown;
      queryParams?: unknown;
      requestMaxRetries?: unknown;
      streamIdleTimeoutMs?: unknown;
    },
  ): Promise<PublicChannelProfile> {
    const channel = this.state.channels.find(
      (candidate) => candidate.id === id,
    );
    if (!channel) {
      throw new Error("Channel profile not found");
    }
    const previousSecret = this.channelSecret(channel);
    const apiKey =
      input.apiKey === undefined
        ? previousSecret.apiKey
        : normalizeApiKey(input.apiKey);
    const name = normalizeName(input.name);
    const baseUrl = normalizeBaseUrl(input.baseUrl);
    const model = normalizeModel(input.model);
    const headers =
      input.headers === undefined
        ? previousSecret.headers
        : normalizeHeaders(input.headers);
    const queryParams =
      input.queryParams === undefined
        ? previousSecret.queryParams
        : normalizeStringMap(input.queryParams, "queryParams");
    channel.name = name;
    channel.baseUrl = baseUrl;
    channel.model = model;
    channel.apiFormat = normalizeApiFormat(
      input.apiFormat ?? channel.apiFormat,
    );
    const enabled = normalizeBoolean(input.enabled, channel.enabled);
    if (!enabled && this.isActive("channel", channel.id)) {
      throw new Error("Active channel cannot be disabled");
    }
    channel.enabled = enabled;
    channel.failoverPriority = normalizeFailoverPriority(
      input.failoverPriority === undefined
        ? channel.failoverPriority
        : input.failoverPriority,
    );
    channel.models = normalizeModels(input.models ?? channel.models, model);
    channel.notes = normalizeNotes(input.notes ?? channel.notes);
    channel.requestMaxRetries = normalizeInteger(
      input.requestMaxRetries,
      "requestMaxRetries",
      0,
      10,
      channel.requestMaxRetries,
    );
    channel.streamIdleTimeoutMs = normalizeInteger(
      input.streamIdleTimeoutMs,
      "streamIdleTimeoutMs",
      5_000,
      3_600_000,
      channel.streamIdleTimeoutMs,
    );
    channel.secret = this.encrypt(
      JSON.stringify({ apiKey, headers, queryParams }),
      `channel:${channel.id}:v1`,
    );
    channel.updatedAt = new Date().toISOString();
    await this.save();
    const { secret: _secret, ...visible } = channel;
    return {
      ...visible,
      hasApiKey: Boolean(apiKey),
      hasCustomHeaders:
        Object.keys(headers).length > 0 || Object.keys(queryParams).length > 0,
    };
  }

  async duplicateChannel(id: string): Promise<PublicChannelProfile> {
    const source = this.routerChannel(id);
    const sourceRecord = this.state.channels.find(
      (candidate) => candidate.id === id,
    )!;
    return await this.createChannel({
      apiFormat: source.apiFormat,
      apiKey: source.apiKey,
      baseUrl: source.baseUrl,
      enabled: source.enabled,
      failoverPriority: source.failoverPriority,
      headers: source.headers,
      model: source.model,
      models: sourceRecord.models,
      name: `${source.name.slice(0, 77)} 副本`,
      notes: sourceRecord.notes,
      queryParams: source.queryParams,
      requestMaxRetries: source.requestMaxRetries,
      streamIdleTimeoutMs: source.streamIdleTimeoutMs,
    });
  }

  async reorderChannels(ids: unknown): Promise<void> {
    if (
      !Array.isArray(ids) ||
      ids.length !== this.state.channels.length ||
      !ids.every((id) => typeof id === "string")
    ) {
      throw new Error("ids must contain every channel id exactly once");
    }
    const unique = new Set(ids as string[]);
    if (
      unique.size !== this.state.channels.length ||
      this.state.channels.some((channel) => !unique.has(channel.id))
    ) {
      throw new Error("ids must contain every channel id exactly once");
    }
    const order = new Map((ids as string[]).map((id, index) => [id, index]));
    for (const channel of this.state.channels) {
      channel.order = order.get(channel.id)!;
    }
    this.state.channels.sort((left, right) => left.order - right.order);
    await this.save();
  }

  async updateChannelModels(
    id: string,
    models: unknown,
  ): Promise<PublicChannelProfile> {
    const channel = this.state.channels.find(
      (candidate) => candidate.id === id,
    );
    if (!channel) throw new Error("Channel profile not found");
    channel.models = normalizeModels(models, channel.model);
    channel.updatedAt = new Date().toISOString();
    await this.save();
    return this.publicState().channels.find((item) => item.id === id)!;
  }

  exportChannels(): {
    channels: ChannelExport[];
    exportedAt: string;
    version: 1;
  } {
    const channels = [...this.state.channels]
      .sort((left, right) => left.order - right.order)
      .map((channel): ChannelExport => {
        const secret = this.channelSecret(channel);
        return {
          apiFormat: channel.apiFormat,
          apiKey: secret.apiKey,
          baseUrl: channel.baseUrl,
          enabled: channel.enabled,
          failoverPriority: channel.failoverPriority,
          headers: secret.headers,
          model: channel.model,
          models: channel.models,
          name: channel.name,
          notes: channel.notes,
          queryParams: secret.queryParams,
          requestMaxRetries: channel.requestMaxRetries,
          streamIdleTimeoutMs: channel.streamIdleTimeoutMs,
        };
      });
    return {
      channels,
      exportedAt: new Date().toISOString(),
      version: 1,
    };
  }

  async importChannels(input: unknown): Promise<PublicChannelProfile[]> {
    const value = Array.isArray(input)
      ? input
      : isRecord(input) && Array.isArray(input.channels)
        ? input.channels
        : null;
    if (!value || value.length === 0 || value.length > 256) {
      throw new Error("import must contain 1 to 256 channels");
    }
    const prepared = value.map((item) => {
      if (!isRecord(item)) {
        throw new Error("import contains an invalid channel");
      }
      const model = normalizeModel(item.model);
      return {
        apiFormat: normalizeApiFormat(item.apiFormat),
        apiKey: normalizeApiKey(item.apiKey),
        baseUrl: normalizeBaseUrl(item.baseUrl),
        enabled: normalizeBoolean(item.enabled, true),
        failoverPriority: normalizeFailoverPriority(item.failoverPriority),
        headers: normalizeHeaders(item.headers),
        model,
        models: normalizeModels(item.models, model),
        name: normalizeName(item.name),
        notes: normalizeNotes(item.notes),
        queryParams: normalizeStringMap(item.queryParams, "queryParams"),
        requestMaxRetries: normalizeInteger(
          item.requestMaxRetries,
          "requestMaxRetries",
          0,
          10,
          0,
        ),
        streamIdleTimeoutMs: normalizeInteger(
          item.streamIdleTimeoutMs,
          "streamIdleTimeoutMs",
          5_000,
          3_600_000,
          300_000,
        ),
      };
    });
    const imported: PublicChannelProfile[] = [];
    for (const channel of prepared) {
      imported.push(await this.createChannel(channel));
    }
    return imported;
  }

  async activate(mode: ActiveProfile["mode"], id: string): Promise<void> {
    await this.syncCurrentCredentials();
    if (mode === "account") {
      const account = this.state.accounts.find(
        (candidate) => candidate.id === id,
      );
      if (!account) {
        throw new Error("Account profile not found");
      }
      await this.materializeAccount(account);
    } else {
      const channel = this.state.channels.find(
        (candidate) => candidate.id === id,
      );
      if (!channel) {
        throw new Error("Channel profile not found");
      }
      if (!channel.enabled) {
        throw new Error("Disabled channel cannot be activated");
      }
      await this.materializeChannel(channel);
    }
    this.state.active = { mode, profileId: id } as ActiveProfile;
    await this.save();
  }

  async disable(): Promise<void> {
    await this.syncCurrentCredentials();
    await this.materializeDefault();
    this.state.active = null;
    await this.save();
  }

  async deleteProfile(mode: ActiveProfile["mode"], id: string): Promise<void> {
    if (
      this.state.active?.mode === mode &&
      this.state.active.profileId === id
    ) {
      throw new Error("Disable the active profile before deleting it");
    }
    if (
      mode === "account" &&
      this.state.settings.shareAccountTasks &&
      this.state.settings.sharedAccountStateId === id
    ) {
      throw new Error(
        "Disable account task sharing before deleting its shared-state account",
      );
    }
    const collection =
      mode === "account" ? this.state.accounts : this.state.channels;
    const index = collection.findIndex((candidate) => candidate.id === id);
    if (index < 0) {
      throw new Error("Profile not found");
    }
    await this.removeRuntimeDirectory(
      this.profileRuntimeHome(mode, id),
      path.join(this.profileRuntimeRoot, mode),
    );
    await this.removeRuntimeDirectory(
      this.runtimeStateHome(mode, id),
      path.join(this.runtimeStateRoot, mode),
    );
    const [removed] = collection.splice(index, 1);
    const previousSharedAccountStateId =
      this.state.settings.sharedAccountStateId;
    if (mode === "account" && this.state.settings.sharedAccountStateId === id) {
      this.state.settings.sharedAccountStateId = null;
    }
    try {
      await this.save();
    } catch (error) {
      collection.splice(index, 0, removed as never);
      this.state.settings.sharedAccountStateId = previousSharedAccountStateId;
      throw error;
    }
  }
}
