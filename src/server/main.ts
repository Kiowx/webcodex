#!/usr/bin/env node

declare global {
  var __CODEX_SHIM_VALUES__: {
    version: string;
  };
}

import { randomUUID } from "node:crypto";
import {
  constants as fsConstants,
  createWriteStream,
  type BigIntStats,
} from "node:fs";
import fs from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { parseArgs as parseCliArgs } from "node:util";
import { WebSocket, WebSocketServer } from "ws";
import fastifySend from "@fastify/send";
import Fastify from "fastify";
import fastifyMultipart from "@fastify/multipart";
import fastifyStatic from "@fastify/static";
import { installModuleAliasHook } from "./module";
import { glob } from "glob";
import { WebAuth, type AuthSession } from "./auth";
import { ensureCodexCliPath } from "./codex-cli";
import { CodexDeviceOAuth } from "./codex-device-oauth";
import { ChannelRouter } from "./channel-router";
import { registerControlRoutes, requireMutationAccess } from "./control-routes";
import { renderLoginPage } from "./login-page";
import { ensureBetterSqlite3Native } from "./native-dependency";
import { ProfileStore, type RuntimeSelection } from "./profile-store";

type ServerOptions = {
  host: string;
  port: number;
};

type RuntimeEnvironment = Record<string, string | undefined>;

type ByteRange = {
  end: number;
  start: number;
};

type ValidatedAtFsFile = {
  fileHandle: FileHandle;
  filePath: string;
  stats: BigIntStats;
};

const MAX_UPLOAD_FILE_BYTES = 100 * 1024 * 1024;
const MAX_UPLOAD_FILES = 20;
const MAX_UPLOAD_TOTAL_BYTES = 1024 * 1024 * 1024;
const MAX_WEBSOCKET_PAYLOAD_BYTES = 16 * 1024 * 1024;
const UNSATISFIABLE_RANGE = Symbol("unsatisfiable-range");

class UploadRejectedError extends Error {
  constructor(
    message: string,
    readonly statusCode: number,
  ) {
    super(message);
  }
}

type RendererToMainMessage =
  | {
      type: "ipc-renderer-invoke";
      requestId: string;
      channel: string;
      args: unknown[];
      sourceUrl?: string;
    }
  | {
      type: "ipc-renderer-send";
      channel: string;
      args: unknown[];
      sourceUrl?: string;
    }
  | {
      type: "ipc-renderer-post-message";
      channel: string;
      message: unknown;
      portIds: string[];
      sourceUrl?: string;
    }
  | {
      type: "message-port-message";
      portId: string;
      data: unknown;
    }
  | {
      type: "message-port-close";
      portId: string;
    }
  | {
      type: "workspace-directory-entries-request";
      requestId: string;
      directoryPath: string | null;
      directoriesOnly: boolean;
    };

type MainToRendererMessage =
  | {
      type: "ipc-main-event";
      channel: string;
      args: unknown[];
    }
  | {
      type: "ipc-renderer-invoke-result";
      requestId: string;
      ok: true;
      result: unknown;
    }
  | {
      type: "ipc-renderer-invoke-result";
      requestId: string;
      ok: false;
      errorMessage: string;
    }
  | {
      type: "workspace-directory-entries-result";
      requestId: string;
      ok: true;
      result: WorkspaceDirectoryEntries;
    }
  | {
      type: "workspace-directory-entries-result";
      requestId: string;
      ok: false;
      errorMessage: string;
    }
  | {
      type: "message-port-message";
      portId: string;
      data: unknown;
    }
  | {
      type: "message-port-close";
      portId: string;
    };

type WorkspaceDirectoryEntry = {
  name: string;
  path: string;
  type: "directory" | "file";
};

type WorkspaceDirectoryEntries = {
  directoryPath: string;
  parentPath: string | null;
  entries: WorkspaceDirectoryEntry[];
};

type MessagePortListener = (...args: unknown[]) => void;

type BridgedMessagePort = {
  close: () => void;
  on: (event: string, listener: MessagePortListener) => unknown;
  postMessage: (message: unknown) => void;
  start: () => void;
};

class WebSocketMessagePort implements BridgedMessagePort {
  private closed = false;
  private readonly listeners = new Map<string, Set<MessagePortListener>>();

  constructor(
    private readonly portId: string,
    private readonly sendToRenderer: (message: MainToRendererMessage) => void,
    private readonly onClosed: () => void,
  ) {}

  on(event: string, listener: MessagePortListener): this {
    const listeners = this.listeners.get(event) ?? new Set();
    listeners.add(listener);
    this.listeners.set(event, listeners);
    return this;
  }

  postMessage(data: unknown): void {
    if (this.closed) {
      return;
    }
    this.sendToRenderer({
      type: "message-port-message",
      portId: this.portId,
      data,
    });
  }

  start(): void {}

  close(): void {
    if (!this.markClosed()) {
      return;
    }
    this.sendToRenderer({
      type: "message-port-close",
      portId: this.portId,
    });
  }

  receiveMessage(data: unknown): void {
    if (this.closed) {
      return;
    }
    const listeners = this.listeners.get("message");
    if (!listeners || listeners.size === 0) {
      return;
    }
    for (const listener of listeners) {
      listener({ data });
    }
  }

  disconnect(): void {
    if (!this.markClosed()) {
      return;
    }
    this.emit("close");
  }

  private emit(event: string, ...args: unknown[]): void {
    for (const listener of this.listeners.get(event) ?? []) {
      listener(...args);
    }
  }

  private markClosed(): boolean {
    if (this.closed) {
      return false;
    }
    this.closed = true;
    this.onClosed();
    return true;
  }
}

function workspaceDirectoryEntryTypeRank(
  entry: WorkspaceDirectoryEntry,
): number {
  return entry.type === "directory" ? 0 : 1;
}

function workspaceDirectoryEntryHiddenRank(
  entry: WorkspaceDirectoryEntry,
): number {
  return entry.name.startsWith(".") ? 1 : 0;
}

function compareWorkspaceDirectoryEntries(
  left: WorkspaceDirectoryEntry,
  right: WorkspaceDirectoryEntry,
): number {
  return (
    workspaceDirectoryEntryTypeRank(left) -
      workspaceDirectoryEntryTypeRank(right) ||
    workspaceDirectoryEntryHiddenRank(left) -
      workspaceDirectoryEntryHiddenRank(right) ||
    left.name.localeCompare(right.name)
  );
}

type IpcMainBridgeState = {
  broadcastToRenderer?: (message: MainToRendererMessage) => void;
  handleRendererInvoke?: (
    channel: string,
    args: unknown[],
    sourceUrl?: string,
  ) => Promise<unknown>;
  handleRendererPostMessage?: (
    channel: string,
    message: unknown,
    ports: BridgedMessagePort[],
    sourceUrl?: string,
  ) => void;
  handleRendererSend?: (
    channel: string,
    args: unknown[],
    sourceUrl?: string,
  ) => void;
};

function printUsage(): void {
  console.log(
    [
      "Usage:",
      "  webcodex [--host <host>] [--port <port>]",
      "",
      "Defaults:",
      "  --host 127.0.0.1",
      "  --port 8214",
      "",
      "Examples:",
      "  webcodex",
      "  webcodex --port 9000",
      "  npm run server -- --port 9000",
    ].join("\n"),
  );
}

function parsePort(raw: string): number {
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed <= 0 || parsed > 65535) {
    throw new Error(`Invalid port: ${raw}`);
  }
  return parsed;
}

function parseServerArgs(args: string[]): ServerOptions {
  const parsed = parseCliArgs({
    args,
    allowPositionals: false,
    options: {
      help: {
        short: "h",
        type: "boolean",
      },
      host: {
        type: "string",
      },
      port: {
        type: "string",
      },
    },
    strict: true,
  });

  if (parsed.values.help) {
    printUsage();
    process.exit(0);
  }

  return {
    host: parsed.values.host ?? "127.0.0.1",
    port: parsed.values.port ? parsePort(parsed.values.port) : 8214,
  };
}

function getIpcMainBridgeState(): IpcMainBridgeState {
  const globals = globalThis as typeof globalThis & {
    __codexElectronIpcBridge?: IpcMainBridgeState;
  };
  if (!globals.__codexElectronIpcBridge) {
    globals.__codexElectronIpcBridge = {};
  }
  return globals.__codexElectronIpcBridge;
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.stack ?? error.message;
  }
  return String(error);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isBoundedString(
  value: unknown,
  maximumLength: number,
): value is string {
  return typeof value === "string" && value.length <= maximumLength;
}

function isRendererToMainMessage(
  value: unknown,
): value is RendererToMainMessage {
  if (!isRecord(value) || typeof value.type !== "string") {
    return false;
  }
  if (
    value.type === "ipc-renderer-invoke" ||
    value.type === "ipc-renderer-send"
  ) {
    return (
      isBoundedString(value.channel, 512) &&
      Array.isArray(value.args) &&
      value.args.length <= 128 &&
      (value.sourceUrl === undefined ||
        isBoundedString(value.sourceUrl, 8_192)) &&
      (value.type === "ipc-renderer-send" ||
        isBoundedString(value.requestId, 256))
    );
  }
  if (value.type === "ipc-renderer-post-message") {
    return (
      isBoundedString(value.channel, 512) &&
      Array.isArray(value.portIds) &&
      value.portIds.length <= 32 &&
      value.portIds.every(
        (portId) =>
          isBoundedString(portId, 256) && portId.length > 0,
      ) &&
      (value.sourceUrl === undefined ||
        isBoundedString(value.sourceUrl, 8_192))
    );
  }
  if (
    value.type === "message-port-message" ||
    value.type === "message-port-close"
  ) {
    return (
      isBoundedString(value.portId, 256) && value.portId.length > 0
    );
  }
  if (value.type === "workspace-directory-entries-request") {
    return (
      isBoundedString(value.requestId, 256) &&
      (value.directoryPath === null ||
        isBoundedString(value.directoryPath, 32_768)) &&
      typeof value.directoriesOnly === "boolean"
    );
  }
  return false;
}

async function getWorkspaceDirectoryEntries({
  directoryPath,
  directoriesOnly,
}: {
  directoryPath: string | null;
  directoriesOnly: boolean;
}): Promise<WorkspaceDirectoryEntries> {
  const requestedPath = directoryPath?.trim() || os.homedir();
  const resolvedPath = path.resolve(requestedPath);
  const stat = await fs.stat(resolvedPath);
  if (!stat.isDirectory()) {
    throw new Error(`Directory not found: ${requestedPath}`);
  }

  const entries = (await fs.readdir(resolvedPath, { withFileTypes: true }))
    .flatMap((entry): WorkspaceDirectoryEntry[] => {
      const type = entry.isDirectory() ? "directory" : "file";
      if (directoriesOnly && type !== "directory") {
        return [];
      }

      return [
        {
          name: entry.name,
          path: path.join(resolvedPath, entry.name),
          type,
        },
      ];
    })
    .sort(compareWorkspaceDirectoryEntries);

  const rootPath = path.parse(resolvedPath).root;
  const parentPath =
    resolvedPath === rootPath ? null : path.dirname(resolvedPath);

  return {
    directoryPath: resolvedPath,
    parentPath,
    entries,
  };
}

function ensureElectronLikeProcessContext(): void {
  process.env.BUILD_FLAVOR = "prod";

  const versions = process.versions as NodeJS.ProcessVersions & {
    electron?: string;
  };
  if (!versions.electron) {
    Object.defineProperty(versions, "electron", {
      value: "41.2.0",
      configurable: true,
      enumerable: true,
      writable: false,
    });
  }

  const processWithElectronFields = process as NodeJS.Process & {
    resourcesPath?: string;
    type?: string;
  };
  processWithElectronFields.resourcesPath ??= path.resolve(
    __dirname,
    "../../scratch/asar",
  );
  processWithElectronFields.type ??= "browser";
}

function applyRuntimeEnvironment(
  baseEnvironment: RuntimeEnvironment,
  selection: RuntimeSelection,
): void {
  const environment: RuntimeEnvironment = {
    ...baseEnvironment,
    ...selection.environment,
  };
  for (const name of [
    "CODEX_APP_SERVER_FORCE_CLI",
    "CODEX_HOME",
    "CODEX_SQLITE_HOME",
    "CODEX_WEB_CHANNEL_API_KEY",
  ]) {
    const value = environment[name];
    if (value === undefined) {
      delete process.env[name];
    } else {
      process.env[name] = value;
    }
  }
}

function isPublicAuthPath(requestUrl: string): boolean {
  const pathname = requestUrl.split("?", 1)[0];
  return pathname === "/__auth/login" || pathname === "/__auth/status";
}

function requestedAtFsPath(requestUrl: string): string | null {
  const pathname = new URL(requestUrl, "http://localhost").pathname;
  if (!pathname.startsWith("/@fs/")) {
    return null;
  }
  const decoded = decodeURIComponent(pathname.slice("/@fs/".length));
  return path.resolve("/", decoded.replace(/^[/\\]+/, ""));
}

function sameFileIdentity(left: BigIntStats, right: BigIntStats): boolean {
  return (
    left.dev !== 0n &&
    left.dev === right.dev &&
    left.ino !== 0n &&
    left.ino === right.ino
  );
}

function parseSingleByteRange(
  value: string | undefined,
  size: number,
): ByteRange | null | typeof UNSATISFIABLE_RANGE {
  if (!value) {
    return null;
  }
  const match = /^bytes=(\d*)-(\d*)$/.exec(value.trim());
  if (!match || size === 0 || (!match[1] && !match[2])) {
    return UNSATISFIABLE_RANGE;
  }

  if (!match[1]) {
    const suffixLength = Number(match[2]);
    if (!Number.isSafeInteger(suffixLength) || suffixLength <= 0) {
      return UNSATISFIABLE_RANGE;
    }
    return {
      end: size - 1,
      start: Math.max(0, size - suffixLength),
    };
  }

  const start = Number(match[1]);
  const requestedEnd = match[2] ? Number(match[2]) : size - 1;
  if (
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(requestedEnd) ||
    start < 0 ||
    requestedEnd < start ||
    start >= size
  ) {
    return UNSATISFIABLE_RANGE;
  }
  return {
    end: Math.min(requestedEnd, size - 1),
    start,
  };
}

function contentTypeForFile(filePath: string): string {
  const contentType =
    fastifySend.mime.getType(filePath) ?? "application/octet-stream";
  return fastifySend.isUtf8MimeType(contentType)
    ? `${contentType}; charset=utf-8`
    : contentType;
}

function shouldDownloadAtFsFile(filePath: string): boolean {
  return [".htm", ".html", ".js", ".mjs", ".svg", ".xhtml", ".xml"].includes(
    path.extname(filePath).toLowerCase(),
  );
}

function booleanEnvironmentValue(value: string | undefined): boolean {
  return /^(1|true|yes|on)$/i.test(value ?? "");
}

function configuredTrustProxy(value: string | undefined): boolean | string {
  const normalized = value?.trim();
  if (!normalized) {
    return false;
  }
  if (/^(0|false|no|off)$/i.test(normalized)) {
    return false;
  }
  return booleanEnvironmentValue(normalized) ? true : normalized;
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

async function configuredAllowedFilesystemRoots(
  value: string | undefined,
): Promise<string[]> {
  const configured = value
    ?.split(path.delimiter)
    .map((entry) => entry.trim())
    .filter(Boolean);
  const roots = await Promise.all(
    (configured?.length ? configured : [process.cwd()]).map((entry) =>
      canonicalizePath(entry),
    ),
  );
  return [...new Set(roots)];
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

async function startIpcBridgeServer(
  options: ServerOptions,
  {
    auth,
    allowedFilesystemRoots,
    baseEnvironment,
    channelRouter,
    profileStore,
  }: {
    auth: WebAuth;
    allowedFilesystemRoots: string[];
    baseEnvironment: RuntimeEnvironment;
    channelRouter: ChannelRouter;
    profileStore: ProfileStore;
  },
): Promise<void> {
  const bridgeState = getIpcMainBridgeState();
  const app = Fastify({
    logger: false,
    bodyLimit: 2 * 1024 * 1024,
    trustProxy: configuredTrustProxy(process.env.CODEX_WEB_TRUST_PROXY),
  });
  const oauth = new CodexDeviceOAuth();
  const websocketServer = new WebSocketServer({
    noServer: true,
    maxPayload: MAX_WEBSOCKET_PAYLOAD_BYTES,
  });
  const sockets = new Set<WebSocket>();
  const socketSessions = new Map<WebSocket, AuthSession>();
  const validatedAtFsFiles = new WeakMap<object, ValidatedAtFsFile>();
  const uploadRoot = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), "webcodex-uploads-")),
  );
  let uploadedBytes = 0;
  let runtimeSwitchTail: Promise<void> = Promise.resolve();
  let shutdownPromise: Promise<void> | null = null;

  const shutdown = (signal: string): Promise<void> => {
    if (shutdownPromise) {
      return shutdownPromise;
    }
    shutdownPromise = (async () => {
      console.log(`[server] received ${signal}; shutting down`);
      for (const socket of sockets) {
        socket.terminate();
      }
      websocketServer.close();
      await app.close();
    })();
    return shutdownPromise;
  };
  const shutdownFromSignal = (signal: string): void => {
    void shutdown(signal).then(
      () => process.exit(0),
      (error) => {
        console.error("[server] graceful shutdown failed", error);
        process.exit(1);
      },
    );
  };
  const handleSigint = (): void => shutdownFromSignal("SIGINT");
  const handleSigterm = (): void => shutdownFromSignal("SIGTERM");
  process.once("SIGINT", handleSigint);
  process.once("SIGTERM", handleSigterm);

  app.addHook("onClose", async () => {
    oauth.dispose();
    process.removeListener("SIGINT", handleSigint);
    process.removeListener("SIGTERM", handleSigterm);
    await channelRouter.close();
    await fs.rm(uploadRoot, { recursive: true, force: true });
  });

  const enqueueRuntimeSwitch = <T>(operation: () => Promise<T>): Promise<T> => {
    const result = runtimeSwitchTail.then(operation);
    runtimeSwitchTail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  };

  const reloadRuntime = async (): Promise<boolean> => {
    const selection = await profileStore.prepareActiveRuntime();
    applyRuntimeEnvironment(baseEnvironment, selection);
    const handler = bridgeState.handleRendererInvoke;
    if (!handler) {
      return false;
    }
    try {
      await handler("codex_desktop:message-from-view", [
        {
          hostId: "local",
          killCodexProcess: false,
          type: "codex-app-server-restart",
        },
      ]);
    } catch (error) {
      console.error("[profiles] unable to restart Codex app-server", error);
      return false;
    }
    await profileStore.cleanupInactiveRuntimeCredentials();
    return true;
  };

  const isAllowedBrowserFile = (
    requestedFile: string,
    realFile: string,
  ): boolean => {
    const browserSafeRuntimeRoots = profileStore.browserSafeRuntimeRoots();
    const browserFilesystemRoots = [
      ...allowedFilesystemRoots,
      ...browserSafeRuntimeRoots,
      uploadRoot,
    ];
    const isSafeRuntimeFile = browserSafeRuntimeRoots.some((root) =>
      isPathWithin(realFile, root),
    );
    const isAllowedFile = browserFilesystemRoots.some((root) =>
      isPathWithin(realFile, root),
    );
    return (
      isAllowedFile &&
      (!profileStore.isProtectedFilesystemPath(requestedFile) ||
        isSafeRuntimeFile) &&
      (!profileStore.isProtectedFilesystemPath(realFile) || isSafeRuntimeFile)
    );
  };

  app.addHook("onSend", async (request, reply, payload) => {
    reply.header("x-content-type-options", "nosniff");
    reply.header("referrer-policy", "no-referrer");
    reply.header("x-frame-options", "DENY");
    const requestPath = request.url.split("?", 1)[0];
    if (
      requestPath === "/" ||
      requestPath === "/index.html" ||
      requestPath === "/assets/preload.js"
    ) {
      reply.header("cache-control", "no-store");
    }
    if (request.url.startsWith("/@fs/")) {
      reply.header("cache-control", "private, no-store");
      reply.header("cross-origin-resource-policy", "same-origin");
      reply.header(
        "content-security-policy",
        "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data: blob:; media-src blob:",
      );
      let extension = "";
      try {
        extension = path
          .extname(requestedAtFsPath(request.url) ?? "")
          .toLowerCase();
      } catch {
        // The request hook returns 400 for malformed filesystem paths.
      }
      if (
        [".htm", ".html", ".js", ".mjs", ".svg", ".xhtml", ".xml"].includes(
          extension,
        )
      ) {
        reply.header("content-disposition", "attachment");
      }
    }
    return payload;
  });

  app.addHook("onRequest", async (request, reply) => {
    if (isPublicAuthPath(request.url)) {
      return;
    }
    if (auth.authenticate(request.headers.cookie)) {
      let requestedFile: string | null;
      try {
        requestedFile = requestedAtFsPath(request.url);
      } catch {
        return reply.code(400).send({ error: "Invalid filesystem path" });
      }
      if (
        requestedFile &&
        (request.method === "GET" || request.method === "HEAD")
      ) {
        let fileHandle: FileHandle | null = null;
        try {
          const preOpenRealFile = await fs.realpath(requestedFile);
          const preOpenStats = await fs.stat(preOpenRealFile, {
            bigint: true,
          });
          if (
            !preOpenStats.isFile() ||
            preOpenStats.nlink > 1n ||
            !isAllowedBrowserFile(requestedFile, preOpenRealFile)
          ) {
            return reply
              .code(403)
              .send({ error: "Filesystem path is not allowed" });
          }

          fileHandle = await fs.open(
            preOpenRealFile,
            fsConstants.O_RDONLY | fsConstants.O_NONBLOCK,
          );
          const openedStats = await fileHandle.stat({ bigint: true });
          const postOpenRealFile = await fs.realpath(preOpenRealFile);
          const postOpenStats = await fs.stat(postOpenRealFile, {
            bigint: true,
          });
          if (
            !openedStats.isFile() ||
            openedStats.nlink > 1n ||
            postOpenStats.nlink > 1n ||
            path.resolve(preOpenRealFile) !== path.resolve(postOpenRealFile) ||
            !sameFileIdentity(openedStats, postOpenStats) ||
            !isAllowedBrowserFile(requestedFile, postOpenRealFile)
          ) {
            await fileHandle.close();
            fileHandle = null;
            return reply
              .code(403)
              .send({ error: "Filesystem path changed during validation" });
          }

          validatedAtFsFiles.set(request.raw, {
            fileHandle,
            filePath: postOpenRealFile,
            stats: openedStats,
          });
          fileHandle = null;
        } catch (error) {
          await fileHandle?.close().catch(() => undefined);
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
            return reply
              .code(403)
              .send({ error: "Unable to validate filesystem path" });
          }
        }
      }
      return;
    }

    if (
      request.url.startsWith("/__backend/") ||
      request.url.startsWith("/__auth/")
    ) {
      return reply
        .code(401)
        .header("cache-control", "no-store")
        .send({ error: "Authentication required" });
    }
    if (request.method === "GET" || request.method === "HEAD") {
      const page = renderLoginPage();
      return reply
        .code(200)
        .type("text/html; charset=utf-8")
        .header("cache-control", "no-store")
        .header("content-security-policy", page.contentSecurityPolicy)
        .send(page.html);
    }
    return reply.code(401).send({ error: "Authentication required" });
  });

  app.get("/__auth/status", async (request, reply) => {
    const session = auth.authenticate(request.headers.cookie);
    return reply.header("cache-control", "no-store").send({
      authenticated: Boolean(session),
      ...(session ? { csrfToken: session.csrfToken } : {}),
    });
  });

  app.post("/__auth/login", async (request, reply) => {
    const contentType = request.headers["content-type"] ?? "";
    if (!contentType.toLowerCase().startsWith("application/json")) {
      return reply
        .code(415)
        .header("cache-control", "no-store")
        .send({ error: "Expected an application/json request" });
    }
    const origin = request.headers.origin;
    const host = request.headers.host;
    if (origin) {
      try {
        if (!host || new URL(origin).host !== host) {
          throw new Error("origin mismatch");
        }
      } catch {
        return reply
          .code(403)
          .header("cache-control", "no-store")
          .send({ error: "Cross-origin login rejected" });
      }
    }
    const body = request.body as { password?: unknown } | null;
    const password = typeof body?.password === "string" ? body.password : "";
    const result = auth.login(request.ip, password);
    if (!result.ok) {
      if (result.retryAfterSeconds > 0) {
        reply.header("retry-after", String(result.retryAfterSeconds));
      }
      return reply
        .code(401)
        .header("cache-control", "no-store")
        .send({
          error:
            result.retryAfterSeconds > 0
              ? `尝试次数过多，请在 ${result.retryAfterSeconds} 秒后重试`
              : "密码错误",
        });
    }
    return reply
      .header("set-cookie", result.cookie)
      .header("cache-control", "no-store")
      .send({ ok: true });
  });

  app.post("/__auth/logout", async (request, reply) => {
    let session: AuthSession;
    try {
      session = requireMutationAccess(request, auth);
    } catch {
      return reply.code(403).send({ error: "Invalid CSRF token or origin" });
    }
    for (const [socket, socketSession] of socketSessions) {
      if (socketSession.sessionId === session.sessionId) {
        socket.close(1008, "logged out");
      }
    }
    await auth.revoke(session);
    return reply
      .header("set-cookie", auth.logoutCookie())
      .header("cache-control", "no-store")
      .send({ ok: true });
  });

  registerControlRoutes(app, {
    activateProfile: (mode, id) =>
      enqueueRuntimeSwitch(async () => {
        await profileStore.activate(mode, id);
        return await reloadRuntime();
      }),
    auth,
    channelRouter,
    disableProfile: () =>
      enqueueRuntimeSwitch(async () => {
        await profileStore.disable();
        return await reloadRuntime();
      }),
    oauth,
    profileStore,
    runExclusive: enqueueRuntimeSwitch,
    updateRetryFailedChannelRequests: (enabled) =>
      enqueueRuntimeSwitch(async () => {
        const previous =
          profileStore.publicState().settings.retryFailedChannelRequests;
        const settings =
          await profileStore.setRetryFailedChannelRequests(enabled);
        return {
          applied: previous !== settings.retryFailedChannelRequests,
          settings,
        };
      }),
    updateAccountTaskSharing: (enabled) =>
      enqueueRuntimeSwitch(async () => {
        const previous = profileStore.publicState().settings.shareAccountTasks;
        const settings = await profileStore.setAccountTaskSharing(enabled);
        const applied =
          previous !== settings.shareAccountTasks &&
          profileStore.publicState().active?.mode === "account";
        const restarting = applied ? await reloadRuntime() : false;
        return { applied, restarting, settings };
      }),
    updateSystemPrompt: (systemPrompt) =>
      enqueueRuntimeSwitch(async () => {
        const previous = profileStore.publicState().settings.systemPrompt;
        const settings = await profileStore.setSystemPrompt(systemPrompt);
        const applied = previous !== settings.systemPrompt;
        const restarting = applied ? await reloadRuntime() : false;
        return { applied, restarting, settings };
      }),
    updateChannelProfile: (id, input) =>
      enqueueRuntimeSwitch(async () => {
        const channel = await profileStore.updateChannel(id, input);
        const applied = profileStore.isActive("channel", id);
        const restarting = applied ? await reloadRuntime() : false;
        return { applied, channel, restarting };
      }),
  });

  await app.register(fastifyMultipart, {
    limits: {
      fileSize: MAX_UPLOAD_FILE_BYTES,
      files: MAX_UPLOAD_FILES,
      parts: MAX_UPLOAD_FILES,
    },
  });

  app.post("/__backend/upload", async (request, reply) => {
    try {
      requireMutationAccess(request, auth);
    } catch {
      return reply.code(403).send({ error: "Invalid CSRF token or origin" });
    }
    if (!request.isMultipart()) {
      return reply.code(400).send({ error: "expected multipart upload body" });
    }

    const accountedBytesByPath = new Map<string, number>();
    const files: Array<{
      fsPath: string;
      label: string;
      path: string;
      size: number;
    }> = [];
    try {
      for await (const part of request.files()) {
        const label = part.filename?.trim() || "upload";
        const uploadedPath = path.join(uploadRoot, randomUUID());
        if (uploadedBytes + MAX_UPLOAD_FILE_BYTES > MAX_UPLOAD_TOTAL_BYTES) {
          throw new UploadRejectedError(
            "The server upload capacity has been reached",
            507,
          );
        }
        uploadedBytes += MAX_UPLOAD_FILE_BYTES;
        accountedBytesByPath.set(uploadedPath, MAX_UPLOAD_FILE_BYTES);
        await pipeline(
          part.file,
          createWriteStream(uploadedPath, {
            flags: "wx",
            mode: 0o600,
          }),
        );
        if (part.file.truncated) {
          throw new UploadRejectedError(
            `Each upload must be at most ${MAX_UPLOAD_FILE_BYTES} bytes`,
            413,
          );
        }
        const size = (await fs.stat(uploadedPath)).size;
        uploadedBytes -= MAX_UPLOAD_FILE_BYTES - size;
        accountedBytesByPath.set(uploadedPath, size);
        files.push({
          label,
          path: uploadedPath,
          fsPath: uploadedPath,
          size,
        });
      }
    } catch (error) {
      const releasedBytes = (
        await Promise.all(
          [...accountedBytesByPath].map(async ([filePath, accountedBytes]) => {
            try {
              await fs.rm(filePath, { force: true });
              return accountedBytes;
            } catch (cleanupError) {
              console.error(
                `[upload] unable to remove rejected file ${filePath}`,
                cleanupError,
              );
              return 0;
            }
          }),
        )
      ).reduce((total, value) => total + value, 0);
      uploadedBytes = Math.max(0, uploadedBytes - releasedBytes);
      const statusCode =
        error instanceof UploadRejectedError
          ? error.statusCode
          : (error as { statusCode?: unknown }).statusCode === 413
            ? 413
            : 400;
      const message =
        error instanceof UploadRejectedError
          ? error.message
          : statusCode === 413
            ? "Upload exceeds the configured limit"
            : "Unable to process multipart upload";
      return reply.code(statusCode).send({ error: message });
    }

    return reply.send({
      files: files.map(({ size: _size, ...file }) => file),
    });
  });

  app.route({
    method: ["GET", "HEAD"],
    url: "/@fs/*",
    async handler(request, reply) {
      const validatedFile = validatedAtFsFiles.get(request.raw);
      validatedAtFsFiles.delete(request.raw);
      if (!validatedFile) {
        return reply.code(404).send({ error: "Not Found" });
      }

      const { fileHandle, filePath, stats } = validatedFile;
      if (stats.size > BigInt(Number.MAX_SAFE_INTEGER)) {
        await fileHandle.close();
        return reply
          .code(413)
          .send({ error: "File is too large to serve safely" });
      }

      const size = Number(stats.size);
      const range = parseSingleByteRange(request.headers.range, size);
      reply
        .header("accept-ranges", "bytes")
        .header("content-type", contentTypeForFile(filePath))
        .header("last-modified", stats.mtime.toUTCString());
      if (shouldDownloadAtFsFile(filePath)) {
        reply.header("content-disposition", "attachment");
      }

      if (range === UNSATISFIABLE_RANGE) {
        await fileHandle.close();
        return reply
          .code(416)
          .header("content-range", `bytes */${size}`)
          .type("application/json; charset=utf-8")
          .send({ error: "Requested range is not satisfiable" });
      }

      const start = range?.start ?? 0;
      const end = range?.end ?? Math.max(0, size - 1);
      const contentLength = range ? end - start + 1 : size;
      if (range) {
        reply
          .code(206)
          .header("content-range", `bytes ${start}-${end}/${size}`);
      }
      reply.header("content-length", String(contentLength));

      if (request.method === "HEAD" || size === 0) {
        await fileHandle.close();
        return reply.send();
      }

      return reply.send(
        fileHandle.createReadStream({
          autoClose: true,
          end,
          start,
        }),
      );
    },
  });

  await app.register(fastifyStatic, {
    root: path.resolve(__dirname, "../../scratch/asar/webview"),
    prefix: "/",
  });

  app.get("/", async (_request, reply) => {
    return reply.sendFile("index.html");
  });

  app.setNotFoundHandler((request, reply) => {
    if (request.url.startsWith("/@fs/")) {
      return reply.code(404).send({ error: "Not Found" });
    }

    if (request.method === "GET") {
      return reply.sendFile("index.html");
    }
    return reply.code(404).send({ error: "Not Found" });
  });

  app.server.on("upgrade", (request, socket, head) => {
    const reject = (statusCode: number, statusText: string): void => {
      if (!socket.destroyed) {
        socket.write(
          `HTTP/1.1 ${statusCode} ${statusText}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`,
        );
      }
      socket.destroy();
    };

    try {
      const requestUrl = request.url ?? "/";
      const host = request.headers.host ?? "localhost";
      const url = new URL(requestUrl, "http://localhost");
      // Validate Host separately. It is compared as received so a reverse proxy
      // must preserve the browser-visible host.
      new URL(`http://${host}/`);
      if (url.pathname !== "/__backend/ipc") {
        socket.destroy();
        return;
      }

      const origin = request.headers.origin;
      if (origin) {
        let originHost: string;
        try {
          originHost = new URL(origin).host;
        } catch {
          reject(403, "Forbidden");
          return;
        }
        if (originHost !== host) {
          reject(403, "Forbidden");
          return;
        }
      }

      const session = auth.authenticate(request.headers.cookie);
      if (!session) {
        reject(401, "Unauthorized");
        return;
      }

      websocketServer.handleUpgrade(request, socket, head, (upgradedSocket) => {
        socketSessions.set(upgradedSocket, session);
        websocketServer.emit("connection", upgradedSocket, request);
      });
    } catch {
      reject(400, "Bad Request");
    }
  });

  bridgeState.broadcastToRenderer = (message: MainToRendererMessage): void => {
    const payload = JSON.stringify(message);
    for (const socket of sockets) {
      if (socket.readyState === WebSocket.OPEN) {
        socket.send(payload);
      }
    }
  };

  websocketServer.on("connection", (socket) => {
    sockets.add(socket);

    const messagePorts = new Map<string, WebSocketMessagePort>();
    const dispatchPostMessage = (
      channel: string,
      message: unknown,
      ports: WebSocketMessagePort[],
      sourceUrl?: string,
    ): void => {
      const handler = bridgeState.handleRendererPostMessage;
      if (handler) {
        handler(channel, message, ports, sourceUrl);
        return;
      }

      console.error(
        `[ipc-bridge] no ipcMain postMessage handler for channel ${channel}`,
      );
      for (const port of ports) {
        port.close();
      }
    };

    const session = socketSessions.get(socket);
    const expiryTimer = session
      ? setTimeout(
          () => socket.close(1008, "session expired"),
          Math.max(0, session.expiresAt - Date.now()),
        )
      : null;

    socket.on("close", () => {
      sockets.delete(socket);
      socketSessions.delete(socket);
      for (const port of messagePorts.values()) {
        port.disconnect();
      }
      messagePorts.clear();
      if (expiryTimer) {
        clearTimeout(expiryTimer);
      }
    });
    socket.on("error", (error) => {
      console.error("[ipc-bridge] websocket error", error);
    });

    socket.on("message", (rawData) => {
      let parsed: unknown;
      try {
        parsed = JSON.parse(String(rawData)) as unknown;
      } catch (error) {
        console.error("[ipc-bridge] invalid JSON payload", error);
        socket.close(1008, "invalid JSON payload");
        return;
      }
      if (!isRendererToMainMessage(parsed)) {
        console.error("[ipc-bridge] invalid message shape");
        socket.close(1008, "invalid message shape");
        return;
      }
      const message = parsed;

      if (message.type === "ipc-renderer-post-message") {
        const duplicatePortId =
          new Set(message.portIds).size !== message.portIds.length ||
          message.portIds.some((portId) => messagePorts.has(portId));
        if (duplicatePortId) {
          console.error("[ipc-bridge] duplicate transferred MessagePort id");
          socket.close(1008, "duplicate MessagePort id");
          return;
        }

        const ports = message.portIds.map((portId) => {
          const port = new WebSocketMessagePort(
            portId,
            (outgoingMessage) => {
              if (socket.readyState === WebSocket.OPEN) {
                socket.send(JSON.stringify(outgoingMessage));
              }
            },
            () => messagePorts.delete(portId),
          );
          messagePorts.set(portId, port);
          return port;
        });

        try {
          dispatchPostMessage(
            message.channel,
            message.message,
            ports,
            message.sourceUrl,
          );
        } catch (error) {
          console.error("[ipc-bridge] renderer postMessage failed", error);
          for (const port of ports) {
            port.close();
          }
        }
        return;
      }

      if (message.type === "message-port-message") {
        messagePorts.get(message.portId)?.receiveMessage(message.data);
        return;
      }

      if (message.type === "message-port-close") {
        messagePorts.get(message.portId)?.disconnect();
        return;
      }

      if (message.type === "ipc-renderer-send") {
        void runtimeSwitchTail
          .then(() => {
            bridgeState.handleRendererSend?.(
              message.channel,
              message.args,
              message.sourceUrl,
            );
          })
          .catch((error) => {
            console.error("[ipc-bridge] renderer send failed", error);
          });
        return;
      }

      if (message.type === "workspace-directory-entries-request") {
        const { requestId } = message;
        getWorkspaceDirectoryEntries(message)
          .then((result) => {
            const payload: MainToRendererMessage = {
              type: "workspace-directory-entries-result",
              requestId,
              ok: true,
              result,
            };
            if (socket.readyState === WebSocket.OPEN) {
              socket.send(JSON.stringify(payload));
            }
          })
          .catch((error) => {
            const payload: MainToRendererMessage = {
              type: "workspace-directory-entries-result",
              requestId,
              ok: false,
              errorMessage: errorMessage(error),
            };
            if (socket.readyState === WebSocket.OPEN) {
              socket.send(JSON.stringify(payload));
            }
          });
        return;
      }

      if (message.type === "ipc-renderer-invoke") {
        const { channel, requestId, args } = message;
        Promise.resolve(
          runtimeSwitchTail.then(() => {
            const handler = bridgeState.handleRendererInvoke;
            if (!handler) {
              throw new Error(
                `[ipc-bridge] no ipcMain.handle for channel ${channel}`,
              );
            }
            return handler(channel, args, message.sourceUrl);
          }),
        )
          .then((result) => {
            const payload: MainToRendererMessage = {
              type: "ipc-renderer-invoke-result",
              requestId,
              ok: true,
              result,
            };
            if (socket.readyState === WebSocket.OPEN) {
              socket.send(JSON.stringify(payload));
            }
          })
          .catch((error) => {
            const payload: MainToRendererMessage = {
              type: "ipc-renderer-invoke-result",
              requestId,
              ok: false,
              errorMessage: errorMessage(error),
            };
            if (socket.readyState === WebSocket.OPEN) {
              socket.send(JSON.stringify(payload));
            }
          });
      }
    });
  });

  await app.listen({ host: options.host, port: options.port });
  console.log(`IPC bridge listening at ws://${options.host}:${options.port}`);

  try {
    ensureElectronLikeProcessContext();
    installModuleAliasHook();

    const packageJson = JSON.parse(
      await fs.readFile(
        path.resolve(__dirname, "../../scratch/asar/package.json"),
        "utf8",
      ),
    );

    globalThis.__CODEX_SHIM_VALUES__ = {
      version: packageJson.version,
    };

    const matches = await glob("../../scratch/asar/.vite/build/main-*.js", {
      nodir: true,
      cwd: __dirname,
    });

    if (matches.length === 0) {
      throw new Error("no main bundle found");
    }

    if (matches.length > 1) {
      throw new Error("multiple main bundles found");
    }

    const desktopMainModule = require(matches[0]!) as {
      runMainAppStartup: () => Promise<void> | void;
    };
    await desktopMainModule.runMainAppStartup();
  } catch (error) {
    await shutdown("startup failure");
    throw error;
  }
}

async function main(args: string[]) {
  const options = parseServerArgs(args);
  const password = process.env.CODEX_WEB_PASSWORD;
  if (!password) {
    throw new Error(
      "CODEX_WEB_PASSWORD is required. Refusing to start an unprotected WebCodex server.",
    );
  }

  await ensureBetterSqlite3Native();

  const resourcesPath = path.resolve(__dirname, "../../scratch/asar");
  const codexCliResolution = ensureCodexCliPath({
    resourcesPath,
  });
  if (!codexCliResolution) {
    throw new Error(
      [
        "Unable to locate a native Codex CLI executable.",
        "Install Codex so that codex is on PATH, or set CODEX_CLI_PATH explicitly.",
        "On Windows, CODEX_CLI_PATH must point to codex.exe rather than a .cmd shim.",
      ].join(" "),
    );
  }
  if (codexCliResolution.source !== "configured") {
    console.log(
      `[webcodex] using Codex CLI from ${codexCliResolution.source}: ${codexCliResolution.path}`,
    );
  }

  const dataDirectory = path.resolve(
    process.env.CODEX_WEB_DATA_DIR?.trim() ||
      path.join(os.homedir(), ".codex-web"),
  );
  const baseCodexHome = path.resolve(
    process.env.CODEX_WEB_BASE_CODEX_HOME?.trim() ||
      process.env.CODEX_HOME?.trim() ||
      path.join(os.homedir(), ".codex"),
  );
  const baseEnvironment: RuntimeEnvironment = {
    CODEX_APP_SERVER_FORCE_CLI: "1",
    CODEX_HOME: baseCodexHome,
    CODEX_SQLITE_HOME: process.env.CODEX_SQLITE_HOME,
    CODEX_WEB_CHANNEL_API_KEY: undefined,
  };
  const allowedFilesystemRoots = await configuredAllowedFilesystemRoots(
    process.env.CODEX_WEB_ALLOWED_ROOTS,
  );

  const [auth, profileStore] = await Promise.all([
    WebAuth.create({
      dataDirectory,
      password,
      secureCookie: booleanEnvironmentValue(
        process.env.CODEX_WEB_SECURE_COOKIE,
      ),
    }),
    ProfileStore.create({
      baseCodexHome,
      baseCodexSqliteHome: process.env.CODEX_SQLITE_HOME,
      dataDirectory,
      vaultSecret: process.env.CODEX_WEB_VAULT_KEY || password,
    }),
  ]);

  const channelRouter = new ChannelRouter(profileStore);
  const configuredRouterPort = process.env.CODEX_WEB_ROUTER_PORT?.trim();
  const routerPort = configuredRouterPort ? parsePort(configuredRouterPort) : 0;
  await channelRouter.start(routerPort);
  profileStore.configureChannelRouter(
    channelRouter.baseUrl,
    channelRouter.internalApiKey,
  );

  try {
    const selection = await profileStore.prepareActiveRuntime();
    await profileStore.cleanupInactiveRuntimeCredentials();
    applyRuntimeEnvironment(baseEnvironment, selection);
  } catch (error) {
    await channelRouter.close();
    throw error;
  }

  // Never pass the Web GUI password or vault master secret to the Codex
  // app-server process and, by extension, agent shell commands.
  delete process.env.CODEX_WEB_PASSWORD;
  delete process.env.CODEX_WEB_VAULT_KEY;

  if (options.host !== "127.0.0.1" && options.host !== "localhost") {
    console.warn(
      "[security] listening beyond loopback; use HTTPS and set CODEX_WEB_SECURE_COOKIE=1",
    );
  }

  await startIpcBridgeServer(options, {
    auth,
    allowedFilesystemRoots,
    baseEnvironment,
    channelRouter,
    profileStore,
  });
}

main(process.argv.slice(2)).catch((error) => {
  console.error(errorMessage(error));
  process.exit(1);
});
