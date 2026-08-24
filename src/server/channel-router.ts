import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { lookup } from "node:dns/promises";
import fs from "node:fs/promises";
import {
  createServer,
  type IncomingHttpHeaders,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import { isIP } from "node:net";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import {
  AnthropicToResponsesSseTransform,
  anthropicResponseToResponses,
  responsesRequestToAnthropic,
} from "./channel-anthropic";
import {
  ChatToResponsesSseTransform,
  chatResponseToResponses,
  responsesRequestToChat,
  type ChatTranscript,
} from "./channel-protocol";
import type { ProfileStore, RouterChannel } from "./profile-store";

const REQUEST_BODY_LIMIT = 32 * 1024 * 1024;
const RESPONSE_BODY_LIMIT = 32 * 1024 * 1024;
const UPSTREAM_ERROR_BODY_LIMIT = 16 * 1024;
const MAX_STATS = 500;
const MAX_HISTORY = 100;
const HISTORY_TTL_MS = 60 * 60 * 1_000;
const CIRCUIT_FAILURE_THRESHOLD = 3;
const CIRCUIT_COOLDOWN_MS = 30_000;
const INFINITE_RETRY_MAX_DELAY_MS = 10_000;

type ChannelHealth = {
  circuit: "closed" | "open" | "half-open";
  consecutiveFailures: number;
  lastCheckedAt?: string;
  lastError?: string;
  lastLatencyMs?: number;
  openUntil?: number;
};

export type ChannelRequestStat = {
  channelId: string;
  channelName: string;
  durationMs: number;
  error?: string;
  failedOverFrom?: string;
  id: string;
  inputTokens?: number;
  model?: string;
  outputTokens?: number;
  status: number;
  timestamp: string;
};

export type ChannelRouterPublicState = {
  health: Record<string, ChannelHealth>;
  recentRequests: ChannelRequestStat[];
  running: boolean;
};

type StoredTranscript = {
  expiresAt: number;
  transcript: ChatTranscript;
};

type UpstreamAttempt = {
  channel: RouterChannel;
  response: Response;
  startedAt: number;
  transcript?: ChatTranscript;
  url: URL;
};

class RetryableUpstreamError extends Error {
  override readonly name = "RetryableUpstreamError";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function privateAddress(address: string): boolean {
  const normalized = address
    .toLowerCase()
    .replace(/^\[([^\]]+)\]$/, "$1")
    .split("%", 1)[0]!;
  if (isIP(normalized) === 4) {
    const parts = normalized.split(".").map(Number);
    return (
      parts[0] === 10 ||
      parts[0] === 127 ||
      (parts[0] === 100 && parts[1]! >= 64 && parts[1]! <= 127) ||
      (parts[0] === 169 && parts[1] === 254) ||
      (parts[0] === 172 && parts[1]! >= 16 && parts[1]! <= 31) ||
      (parts[0] === 192 && parts[1] === 168) ||
      (parts[0] === 198 && (parts[1] === 18 || parts[1] === 19)) ||
      parts[0] === 0 ||
      parts[0]! >= 224
    );
  }
  if (normalized.startsWith("::ffff:")) {
    return true;
  }
  return (
    normalized === "::1" ||
    normalized === "::" ||
    normalized.startsWith("fc") ||
    normalized.startsWith("fd") ||
    /^fe[89ab]/.test(normalized) ||
    normalized.startsWith("ff")
  );
}

async function validateOutboundUrl(url: URL): Promise<void> {
  const hostname = url.hostname.toLowerCase().replace(/^\[([^\]]+)\]$/, "$1");
  if (
    process.env.CODEX_WEB_ALLOW_PRIVATE_CHANNELS === "1" ||
    hostname === "localhost"
  ) {
    return;
  }
  if (isIP(hostname)) {
    const loopback = hostname === "::1" || hostname.startsWith("127.");
    if (privateAddress(hostname) && !loopback) {
      throw new Error(
        "Private channel addresses require CODEX_WEB_ALLOW_PRIVATE_CHANNELS=1",
      );
    }
    return;
  }
  const addresses = await lookup(hostname, { all: true, verbatim: true });
  if (
    addresses.length === 0 ||
    addresses.some(({ address }) => privateAddress(address))
  ) {
    throw new Error(
      "Channel hostname resolves to a private address; set CODEX_WEB_ALLOW_PRIVATE_CHANNELS=1 only for trusted gateways",
    );
  }
}

function endpointUrl(
  channel: RouterChannel,
  endpoint: "models" | "responses" | "chat/completions" | "messages",
): URL {
  const url = new URL(channel.baseUrl);
  const basePath = url.pathname.replace(/\/+$/, "");
  const endpointPath = endpoint.replace(/^\/+/, "");
  const withoutVersion =
    basePath.endsWith("/v1") && endpointPath.startsWith("v1/")
      ? endpointPath.slice(3)
      : endpointPath;
  url.pathname = `${basePath}/${withoutVersion}`.replace(/\/{2,}/g, "/");
  for (const [name, value] of Object.entries(channel.queryParams)) {
    url.searchParams.set(name, value);
  }
  return url;
}

function upstreamHeaders(
  incoming: IncomingHttpHeaders | undefined,
  channel: RouterChannel,
): Headers {
  const headers = new Headers();
  const blocked = new Set([
    "accept-encoding",
    "authorization",
    "connection",
    "content-length",
    "cookie",
    "host",
    "proxy-authorization",
    "transfer-encoding",
    "upgrade",
  ]);
  for (const [name, value] of Object.entries(incoming ?? {})) {
    if (blocked.has(name.toLowerCase()) || value === undefined) continue;
    headers.set(name, Array.isArray(value) ? value.join(", ") : value);
  }
  for (const [name, value] of Object.entries(channel.headers)) {
    headers.set(name, value);
  }
  headers.set("accept-encoding", "identity");
  headers.set("content-type", "application/json");
  if (channel.apiFormat === "anthropic_messages") {
    if (!headers.has("anthropic-version")) {
      headers.set("anthropic-version", "2023-06-01");
    }
    if (channel.apiKey) {
      headers.delete("authorization");
      headers.set("x-api-key", channel.apiKey);
    }
  } else if (channel.apiKey) {
    headers.set("authorization", `Bearer ${channel.apiKey}`);
  }
  return headers;
}

function retryableStatus(status: number): boolean {
  return status === 408 || status === 429 || status >= 500;
}

function retryDelayMs(response: Response | null, retryAttempt: number): number {
  const retryAfter = response?.headers.get("retry-after");
  if (retryAfter) {
    const seconds = Number(retryAfter);
    const delay = Number.isFinite(seconds)
      ? seconds * 1_000
      : Date.parse(retryAfter) - Date.now();
    if (Number.isFinite(delay)) {
      return Math.max(0, Math.min(delay, 30_000));
    }
  }
  return Math.min(250 * 2 ** retryAttempt, 2_000);
}

async function waitBeforeRetry(
  response: Response | null,
  retryAttempt: number,
  signal: AbortSignal,
): Promise<boolean> {
  if (signal.aborted) return false;
  return await new Promise<boolean>((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(
      () => {
        signal.removeEventListener("abort", onAbort);
        resolve(true);
      },
      retryDelayMs(response, retryAttempt),
    );
    timer.unref();
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function infiniteRetryDelayMs(retryRound: number): number {
  return Math.min(
    500 * 2 ** Math.min(retryRound, 10),
    INFINITE_RETRY_MAX_DELAY_MS,
  );
}

async function waitForInfiniteRetry(
  retryRound: number,
  signal: AbortSignal,
): Promise<boolean> {
  if (signal.aborted) return false;
  return await new Promise<boolean>((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve(true);
    }, infiniteRetryDelayMs(retryRound));
    timer.unref();
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

async function readIncomingBody(request: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > REQUEST_BODY_LIMIT) {
      throw new Error("Channel request exceeds 32 MiB");
    }
    chunks.push(buffer);
  }
  return Buffer.concat(chunks);
}

async function readResponseBuffer(response: Response): Promise<Buffer> {
  if (!response.body) return Buffer.alloc(0);
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of Readable.fromWeb(response.body as never)) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > RESPONSE_BODY_LIMIT) {
      throw new Error("Channel response exceeds 32 MiB");
    }
    chunks.push(buffer);
  }
  return Buffer.concat(chunks);
}

function sendJson(
  response: ServerResponse,
  statusCode: number,
  body: unknown,
): void {
  const serialized = JSON.stringify(body);
  response.writeHead(statusCode, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(serialized),
    "cache-control": "no-store",
  });
  response.end(serialized);
}

function safeError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message
    .replace(/Bearer\s+\S+/gi, "Bearer [redacted]")
    .replace(/\b(sk|rk|pk)-[A-Za-z0-9_.-]{8,}\b/gi, "$1-[redacted]")
    .replace(
      /((?:api[_-]?key|authorization|x-api-key)\s*[:=]\s*)[^\s,;}]+/gi,
      "$1[redacted]",
    )
    .slice(0, 1_000);
}

function upstreamTarget(url: URL): string {
  const sanitized = new URL(url);
  sanitized.username = "";
  sanitized.password = "";
  sanitized.search = "";
  sanitized.hash = "";
  return sanitized.toString();
}

function upstreamErrorDetail(value: unknown): string | null {
  if (!isRecord(value)) return null;
  const error = value.error;
  if (typeof error === "string") return error;
  if (isRecord(error)) {
    const parts = [
      typeof error.message === "string" ? error.message : null,
      typeof error.code === "string" ? `code=${error.code}` : null,
      typeof error.type === "string" ? `type=${error.type}` : null,
    ].filter((part): part is string => part !== null);
    if (parts.length > 0) return parts.join("; ");
  }
  if (typeof value.message === "string") return value.message;
  if (typeof value.detail === "string") return value.detail;
  return null;
}

async function readUpstreamErrorDetail(response: Response): Promise<string> {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let size = 0;
  let truncated = false;
  try {
    while (size < UPSTREAM_ERROR_BODY_LIMIT) {
      const { done, value } = await reader.read();
      if (done) break;
      const buffer = Buffer.from(value);
      const remaining = UPSTREAM_ERROR_BODY_LIMIT - size;
      chunks.push(buffer.subarray(0, remaining));
      size += Math.min(buffer.length, remaining);
      if (buffer.length > remaining) {
        truncated = true;
        break;
      }
    }
    if (size >= UPSTREAM_ERROR_BODY_LIMIT) truncated = true;
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }

  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return "";
  let detail = raw;
  try {
    detail = upstreamErrorDetail(JSON.parse(raw) as unknown) ?? raw;
  } catch {
    // Non-JSON gateway errors are still useful after whitespace normalization.
  }
  const normalized = detail.replace(/\s+/g, " ").trim();
  return safeError(`${normalized}${truncated ? " [truncated]" : ""}`);
}

async function upstreamFailureMessage(
  attempt: UpstreamAttempt,
): Promise<string> {
  const detail = await readUpstreamErrorDetail(attempt.response);
  const statusText = attempt.response.statusText
    ? ` ${attempt.response.statusText}`
    : "";
  return safeError(
    `Channel "${attempt.channel.name}" upstream ${upstreamTarget(attempt.url)} returned HTTP ${attempt.response.status}${statusText}${detail ? `: ${detail}` : ""}`,
  );
}

function clientDisconnected(error: unknown, response: ServerResponse): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  return (
    response.destroyed &&
    (code === "ERR_STREAM_PREMATURE_CLOSE" || code === "ECONNRESET")
  );
}

function requestModel(body: Buffer): string | undefined {
  try {
    const value = JSON.parse(body.toString("utf8")) as unknown;
    return isRecord(value) && typeof value.model === "string"
      ? value.model
      : undefined;
  } catch {
    return undefined;
  }
}

function usageTokens(value: unknown): {
  inputTokens?: number;
  outputTokens?: number;
} {
  if (!isRecord(value)) return {};
  const usage = isRecord(value.usage) ? value.usage : null;
  if (!usage) return {};
  const inputTokens =
    typeof usage.input_tokens === "number"
      ? usage.input_tokens
      : typeof usage.prompt_tokens === "number"
        ? usage.prompt_tokens
        : undefined;
  const outputTokens =
    typeof usage.output_tokens === "number"
      ? usage.output_tokens
      : typeof usage.completion_tokens === "number"
        ? usage.completion_tokens
        : undefined;
  return { inputTokens, outputTokens };
}

export class ChannelRouter {
  readonly internalApiKey = randomBytes(32).toString("base64url");
  private readonly profileStore: ProfileStore;
  private readonly statsPath: string;
  private server: Server | null = null;
  private baseUrlValue: string | null = null;
  private readonly health = new Map<string, ChannelHealth>();
  private recentRequests: ChannelRequestStat[] = [];
  private readonly history = new Map<string, StoredTranscript>();
  private readonly activeRequestControllers = new Set<AbortController>();
  private saveTimer: NodeJS.Timeout | null = null;

  constructor(profileStore: ProfileStore) {
    this.profileStore = profileStore;
    this.statsPath = path.join(
      profileStore.dataDirectory,
      "channel-stats.json",
    );
  }

  get baseUrl(): string {
    if (!this.baseUrlValue) throw new Error("Channel router is not running");
    return this.baseUrlValue;
  }

  async start(port: number): Promise<void> {
    if (this.server) return;
    await this.loadStats();
    this.server = createServer((request, response) => {
      void this.handle(request, response).catch((error) => {
        if (response.destroyed) return;
        if (!response.headersSent) {
          sendJson(response, 502, { error: safeError(error) });
        } else {
          response.destroy(error instanceof Error ? error : undefined);
        }
      });
    });
    await new Promise<void>((resolve, reject) => {
      this.server!.once("error", reject);
      this.server!.listen(port, "127.0.0.1", () => {
        this.server!.removeListener("error", reject);
        resolve();
      });
    });
    const address = this.server.address();
    if (!address || typeof address === "string") {
      throw new Error("Unable to determine channel router address");
    }
    this.baseUrlValue = `http://127.0.0.1:${address.port}/v1`;
    console.log(`[channel-router] listening at ${this.baseUrlValue}`);
  }

  async close(): Promise<void> {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    await this.saveStats();
    const server = this.server;
    this.server = null;
    this.baseUrlValue = null;
    if (!server) return;
    for (const controller of this.activeRequestControllers) {
      controller.abort();
    }
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
  }

  publicState(): ChannelRouterPublicState {
    return {
      health: Object.fromEntries(this.health),
      recentRequests: [...this.recentRequests].reverse(),
      running: Boolean(this.server),
    };
  }

  clearStats(): void {
    this.recentRequests = [];
    this.health.clear();
    this.scheduleSave();
  }

  private authenticated(request: IncomingMessage): boolean {
    const authorization = request.headers.authorization;
    if (!authorization?.startsWith("Bearer ")) return false;
    const provided = Buffer.from(authorization.slice(7));
    const expected = Buffer.from(this.internalApiKey);
    return (
      provided.length === expected.length && timingSafeEqual(provided, expected)
    );
  }

  private async handle(
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    if (!this.authenticated(request)) {
      sendJson(response, 401, { error: "Unauthorized channel router request" });
      return;
    }
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    if (
      request.method !== "POST" ||
      !["/v1/responses", "/responses"].includes(url.pathname)
    ) {
      sendJson(response, 404, { error: "Channel route not found" });
      return;
    }
    const controller = new AbortController();
    const abort = () => controller.abort();
    request.once("aborted", abort);
    response.once("close", abort);
    this.activeRequestControllers.add(controller);
    try {
      const body = await readIncomingBody(request);
      if (controller.signal.aborted) return;
      await this.proxyResponses(
        request.headers,
        body,
        response,
        controller.signal,
      );
    } finally {
      request.removeListener("aborted", abort);
      response.removeListener("close", abort);
      this.activeRequestControllers.delete(controller);
    }
  }

  private candidateChannels(): RouterChannel[] {
    const now = Date.now();
    const candidates = this.profileStore.routerCandidates();
    const available = candidates.filter((channel) => {
      const health = this.health.get(channel.id);
      if (!health?.openUntil || health.openUntil <= now) {
        if (health?.circuit === "open") health.circuit = "half-open";
        return true;
      }
      return false;
    });
    return available.length > 0 ? available : candidates.slice(0, 1);
  }

  private markSuccess(channel: RouterChannel, latencyMs: number): void {
    this.health.set(channel.id, {
      circuit: "closed",
      consecutiveFailures: 0,
      lastCheckedAt: new Date().toISOString(),
      lastLatencyMs: latencyMs,
    });
  }

  private markFailure(
    channel: RouterChannel,
    error: string,
    latencyMs: number,
  ): void {
    const previous = this.health.get(channel.id);
    const consecutiveFailures = (previous?.consecutiveFailures ?? 0) + 1;
    this.health.set(channel.id, {
      circuit:
        consecutiveFailures >= CIRCUIT_FAILURE_THRESHOLD ? "open" : "closed",
      consecutiveFailures,
      lastCheckedAt: new Date().toISOString(),
      lastError: error,
      lastLatencyMs: latencyMs,
      ...(consecutiveFailures >= CIRCUIT_FAILURE_THRESHOLD
        ? { openUntil: Date.now() + CIRCUIT_COOLDOWN_MS }
        : {}),
    });
  }

  private markNonRetryableFailure(
    channel: RouterChannel,
    error: string,
    latencyMs: number,
  ): void {
    this.health.set(channel.id, {
      circuit: "closed",
      consecutiveFailures: 0,
      lastCheckedAt: new Date().toISOString(),
      lastError: error,
      lastLatencyMs: latencyMs,
    });
  }

  private async fetchUpstream(
    channel: RouterChannel,
    incomingHeaders: IncomingHttpHeaders,
    requestBody: Buffer,
    signal: AbortSignal,
  ): Promise<UpstreamAttempt> {
    const parsedRequest = JSON.parse(requestBody.toString("utf8")) as unknown;
    if (!isRecord(parsedRequest)) {
      throw new Error("Responses request body must be a JSON object");
    }
    const routedRequest = { ...parsedRequest, model: channel.model };
    const previousResponseId =
      typeof parsedRequest.previous_response_id === "string"
        ? parsedRequest.previous_response_id
        : null;
    const storedCandidate = previousResponseId
      ? this.history.get(previousResponseId)
      : undefined;
    const stored =
      storedCandidate && storedCandidate.expiresAt > Date.now()
        ? storedCandidate
        : undefined;
    if (previousResponseId && storedCandidate && !stored) {
      this.history.delete(previousResponseId);
    }
    const conversionContext = {
      previousTranscript: stored?.transcript,
    };
    const converted =
      channel.apiFormat === "chat_completions"
        ? responsesRequestToChat(routedRequest, conversionContext)
        : channel.apiFormat === "anthropic_messages"
          ? responsesRequestToAnthropic(routedRequest, conversionContext)
          : null;
    const upstreamBody = Buffer.from(
      JSON.stringify(converted?.body ?? routedRequest),
      "utf8",
    );
    const endpoint =
      channel.apiFormat === "chat_completions"
        ? "chat/completions"
        : channel.apiFormat === "anthropic_messages"
          ? "messages"
          : "responses";
    const url = endpointUrl(channel, endpoint);
    await validateOutboundUrl(url);
    const startedAt = Date.now();
    let upstreamResponse: Response;
    try {
      upstreamResponse = await fetch(url, {
        method: "POST",
        headers: upstreamHeaders(incomingHeaders, channel),
        body: upstreamBody,
        redirect: "error",
        signal: AbortSignal.any([
          signal,
          AbortSignal.timeout(channel.streamIdleTimeoutMs),
        ]),
      });
    } catch (error) {
      if (signal.aborted) throw error;
      throw new RetryableUpstreamError(safeError(error));
    }
    return {
      channel,
      response: upstreamResponse,
      startedAt,
      ...(converted?.transcript ? { transcript: converted.transcript } : {}),
      url,
    };
  }

  private async proxyResponses(
    incomingHeaders: IncomingHttpHeaders,
    requestBody: Buffer,
    clientResponse: ServerResponse,
    signal: AbortSignal,
  ): Promise<void> {
    try {
      const parsed = JSON.parse(requestBody.toString("utf8")) as unknown;
      if (!isRecord(parsed)) throw new Error("not an object");
    } catch {
      sendJson(clientResponse, 400, {
        error: "Responses request body must be a JSON object",
      });
      return;
    }
    let selected: UpstreamAttempt | null = null;
    let lastError: unknown;
    let failedOverFrom: string | undefined;
    let retryRound = 0;
    let candidates: RouterChannel[] = [];
    while (!selected && !signal.aborted) {
      let retryableFailureThisRound = false;
      candidates = this.candidateChannels();
      if (candidates.length === 0) {
        sendJson(clientResponse, 503, { error: "No active channel" });
        return;
      }
      for (const channel of candidates) {
        for (
          let retryAttempt = 0;
          retryAttempt <= channel.requestMaxRetries;
          retryAttempt += 1
        ) {
          try {
            const attempt = await this.fetchUpstream(
              channel,
              incomingHeaders,
              requestBody,
              signal,
            );
            const latency = Date.now() - attempt.startedAt;
            if (retryableStatus(attempt.response.status)) {
              retryableFailureThisRound = true;
              const failure = await upstreamFailureMessage(attempt);
              this.markFailure(channel, failure, latency);
              lastError = new Error(failure);
              if (retryAttempt < channel.requestMaxRetries) {
                if (
                  !(await waitBeforeRetry(
                    attempt.response,
                    retryAttempt,
                    signal,
                  ))
                ) {
                  return;
                }
                continue;
              }
              failedOverFrom ??= channel.id;
              break;
            }
            if (attempt.response.status >= 400) {
              this.markNonRetryableFailure(
                channel,
                `HTTP ${attempt.response.status}`,
                latency,
              );
            } else {
              this.markSuccess(channel, latency);
            }
            selected = attempt;
            break;
          } catch (error) {
            if (signal.aborted) return;
            lastError = error;
            if (!(error instanceof RetryableUpstreamError)) {
              this.markNonRetryableFailure(channel, safeError(error), 0);
              failedOverFrom ??= channel.id;
              break;
            }
            retryableFailureThisRound = true;
            this.markFailure(channel, safeError(error), 0);
            if (retryAttempt < channel.requestMaxRetries) {
              if (!(await waitBeforeRetry(null, retryAttempt, signal))) {
                return;
              }
              continue;
            }
            failedOverFrom ??= channel.id;
          }
        }
        if (selected || signal.aborted) break;
      }
      if (selected || signal.aborted) break;
      if (
        !retryableFailureThisRound ||
        !this.profileStore.shouldRetryFailedChannelRequests()
      ) {
        const active = candidates[0]!;
        this.addStat({
          channel: active,
          durationMs: 0,
          error: safeError(lastError),
          failedOverFrom,
          model: requestModel(requestBody),
          status: 502,
        });
        sendJson(clientResponse, 502, {
          error: `All configured channels failed: ${safeError(lastError)}`,
        });
        return;
      }
      if (!(await waitForInfiniteRetry(retryRound, signal))) return;
      if (!this.profileStore.shouldRetryFailedChannelRequests()) {
        const active = candidates[0]!;
        this.addStat({
          channel: active,
          durationMs: 0,
          error: safeError(lastError),
          failedOverFrom,
          model: requestModel(requestBody),
          status: 502,
        });
        sendJson(clientResponse, 502, {
          error: `All configured channels failed: ${safeError(lastError)}`,
        });
        return;
      }
      retryRound += 1;
    }
    if (!selected || signal.aborted) return;

    const { channel, response, startedAt, transcript } = selected;
    if (channel.apiFormat === "responses") {
      this.forwardHeaders(response, clientResponse);
      clientResponse.writeHead(response.status);
      try {
        if (!response.body) {
          clientResponse.end();
        } else {
          await pipeline(
            Readable.fromWeb(response.body as never),
            clientResponse,
          );
        }
      } catch (error) {
        const durationMs = Date.now() - startedAt;
        if (!clientDisconnected(error, clientResponse)) {
          this.markFailure(channel, safeError(error), durationMs);
        }
        this.addStat({
          channel,
          durationMs,
          error: `Streaming response failed: ${safeError(error)}`,
          failedOverFrom,
          model: requestModel(requestBody),
          status: response.status,
        });
        clientResponse.destroy();
        return;
      }
      this.addStat({
        channel,
        durationMs: Date.now() - startedAt,
        failedOverFrom:
          failedOverFrom && failedOverFrom !== channel.id
            ? failedOverFrom
            : undefined,
        ...(response.status >= 400 ? { error: `HTTP ${response.status}` } : {}),
        model: requestModel(requestBody),
        status: response.status,
      });
      return;
    }

    const contentType = response.headers.get("content-type") ?? "";
    if (contentType.includes("text/event-stream")) {
      clientResponse.writeHead(response.status, {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache",
        connection: "keep-alive",
      });
      let convertedStreamError: string | undefined;
      const onComplete = (
        responseId: string,
        assistantMessage: Record<string, unknown>,
      ) => {
        if (transcript) {
          this.storeTranscript(responseId, {
            messages: [...transcript.messages, assistantMessage],
          });
        }
      };
      const transform =
        channel.apiFormat === "anthropic_messages"
          ? new AnthropicToResponsesSseTransform({
              onComplete,
              onError: (message) => {
                convertedStreamError = message;
              },
            })
          : new ChatToResponsesSseTransform({ onComplete });
      try {
        await pipeline(
          response.body
            ? Readable.fromWeb(response.body as never)
            : Readable.from([]),
          transform,
          clientResponse,
        );
      } catch (error) {
        const durationMs = Date.now() - startedAt;
        if (!clientDisconnected(error, clientResponse)) {
          this.markFailure(channel, safeError(error), durationMs);
        }
        this.addStat({
          channel,
          durationMs,
          error: `Streaming conversion failed: ${safeError(error)}`,
          failedOverFrom,
          model: requestModel(requestBody),
          status: response.status,
        });
        clientResponse.destroy();
        return;
      }
      if (convertedStreamError) {
        const durationMs = Date.now() - startedAt;
        this.markFailure(channel, convertedStreamError, durationMs);
        this.addStat({
          channel,
          durationMs,
          error: convertedStreamError,
          failedOverFrom,
          model: requestModel(requestBody),
          status: response.status,
        });
        return;
      }
      this.addStat({
        channel,
        durationMs: Date.now() - startedAt,
        failedOverFrom,
        model: requestModel(requestBody),
        status: response.status,
      });
      return;
    }

    const raw = await readResponseBuffer(response);
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw.toString("utf8")) as unknown;
    } catch {
      clientResponse.writeHead(response.status, {
        "content-type": contentType || "text/plain; charset=utf-8",
      });
      clientResponse.end(raw);
      this.addStat({
        channel,
        durationMs: Date.now() - startedAt,
        error: "Upstream returned a non-JSON converted response",
        failedOverFrom,
        model: requestModel(requestBody),
        status: response.status,
      });
      return;
    }
    if (response.status >= 400) {
      sendJson(clientResponse, response.status, parsed);
      this.addStat({
        channel,
        durationMs: Date.now() - startedAt,
        error: `HTTP ${response.status}`,
        failedOverFrom,
        model: requestModel(requestBody),
        status: response.status,
      });
      return;
    }
    let converted: ReturnType<typeof chatResponseToResponses>;
    try {
      converted =
        channel.apiFormat === "anthropic_messages"
          ? anthropicResponseToResponses(parsed)
          : chatResponseToResponses(parsed);
    } catch (error) {
      const durationMs = Date.now() - startedAt;
      const message = `Upstream response conversion failed: ${safeError(error)}`;
      this.markFailure(channel, message, durationMs);
      sendJson(clientResponse, 502, { error: message });
      this.addStat({
        channel,
        durationMs,
        error: message,
        failedOverFrom,
        model: requestModel(requestBody),
        status: 502,
      });
      return;
    }
    if (transcript) {
      this.storeTranscript(String(converted.response.id), {
        messages: [...transcript.messages, converted.transcriptMessage],
      });
    }
    const tokens = usageTokens(converted.response);
    sendJson(clientResponse, response.status, converted.response);
    this.addStat({
      channel,
      durationMs: Date.now() - startedAt,
      failedOverFrom,
      model: requestModel(requestBody),
      status: response.status,
      ...tokens,
    });
  }

  private forwardHeaders(upstream: Response, client: ServerResponse): void {
    for (const [name, value] of upstream.headers) {
      if (
        ![
          "connection",
          "content-encoding",
          "content-length",
          "transfer-encoding",
        ].includes(name.toLowerCase())
      ) {
        client.setHeader(name, value);
      }
    }
  }

  private storeTranscript(id: string, transcript: ChatTranscript): void {
    this.history.set(id, {
      expiresAt: Date.now() + HISTORY_TTL_MS,
      transcript,
    });
    for (const [key, value] of this.history) {
      if (value.expiresAt <= Date.now()) this.history.delete(key);
    }
    while (this.history.size > MAX_HISTORY) {
      const first = this.history.keys().next().value as string | undefined;
      if (!first) break;
      this.history.delete(first);
    }
  }

  private addStat(input: {
    channel: RouterChannel;
    durationMs: number;
    error?: string;
    failedOverFrom?: string;
    inputTokens?: number;
    model?: string;
    outputTokens?: number;
    status: number;
  }): void {
    this.recentRequests.push({
      id: createHash("sha256")
        .update(`${Date.now()}:${randomBytes(8).toString("hex")}`)
        .digest("hex")
        .slice(0, 20),
      timestamp: new Date().toISOString(),
      channelId: input.channel.id,
      channelName: input.channel.name,
      durationMs: input.durationMs,
      status: input.status,
      ...(input.error ? { error: input.error } : {}),
      ...(input.failedOverFrom ? { failedOverFrom: input.failedOverFrom } : {}),
      ...(input.inputTokens === undefined
        ? {}
        : { inputTokens: input.inputTokens }),
      ...(input.outputTokens === undefined
        ? {}
        : { outputTokens: input.outputTokens }),
      ...(input.model ? { model: input.model } : {}),
    });
    if (this.recentRequests.length > MAX_STATS) {
      this.recentRequests.splice(0, this.recentRequests.length - MAX_STATS);
    }
    this.scheduleSave();
  }

  async discoverModels(id: string): Promise<{
    latencyMs: number;
    models: Array<{ id: string; displayName?: string }>;
  }> {
    const channel = this.profileStore.routerChannel(id);
    const startedAt = Date.now();
    try {
      const url = endpointUrl(channel, "models");
      await validateOutboundUrl(url);
      const response = await fetch(url, {
        headers: upstreamHeaders(undefined, channel),
        redirect: "error",
        signal: AbortSignal.timeout(15_000),
      });
      const raw = await readResponseBuffer(response);
      if (!response.ok) {
        throw new Error(`Model discovery failed with HTTP ${response.status}`);
      }
      const parsed = JSON.parse(raw.toString("utf8")) as unknown;
      const data =
        isRecord(parsed) && Array.isArray(parsed.data) ? parsed.data : [];
      const models = data
        .flatMap((item): Array<{ id: string; displayName?: string }> => {
          if (!isRecord(item) || typeof item.id !== "string") return [];
          const displayName =
            typeof item.display_name === "string"
              ? item.display_name
              : typeof item.displayName === "string"
                ? item.displayName
                : undefined;
          return [
            {
              id: item.id,
              ...(displayName ? { displayName } : {}),
            },
          ];
        })
        .slice(0, 256);
      if (models.length === 0) {
        throw new Error("Model discovery returned no model ids");
      }
      const latencyMs = Date.now() - startedAt;
      this.markSuccess(channel, latencyMs);
      return { latencyMs, models };
    } catch (error) {
      this.markFailure(channel, safeError(error), Date.now() - startedAt);
      throw error;
    }
  }

  async testChannel(id: string): Promise<{
    latencyMs: number;
    modelCount: number;
    status: "healthy";
  }> {
    const result = await this.discoverModels(id);
    return {
      latencyMs: result.latencyMs,
      modelCount: result.models.length,
      status: "healthy",
    };
  }

  private async loadStats(): Promise<void> {
    try {
      const parsed = JSON.parse(
        await fs.readFile(this.statsPath, "utf8"),
      ) as unknown;
      if (isRecord(parsed) && Array.isArray(parsed.recentRequests)) {
        this.recentRequests = parsed.recentRequests
          .filter(isRecord)
          .slice(-MAX_STATS) as ChannelRequestStat[];
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        console.warn("[channel-router] unable to load request statistics");
      }
    }
  }

  private scheduleSave(): void {
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      void this.saveStats().catch((error) =>
        console.error("[channel-router] unable to save statistics", error),
      );
    }, 1_000);
    this.saveTimer.unref();
  }

  private async saveStats(): Promise<void> {
    const temporaryPath = `${this.statsPath}.${process.pid}.tmp`;
    await fs.writeFile(
      temporaryPath,
      `${JSON.stringify({ recentRequests: this.recentRequests }, null, 2)}\n`,
      { mode: 0o600 },
    );
    await fs.rename(temporaryPath, this.statsPath);
  }
}
