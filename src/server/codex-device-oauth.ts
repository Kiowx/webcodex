import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

const DEVICE_AUTH_BASE_URL = "https://auth.openai.com/api/accounts";
const DEVICE_CODE_ENDPOINT = `${DEVICE_AUTH_BASE_URL}/deviceauth/usercode`;
const DEVICE_TOKEN_ENDPOINT = `${DEVICE_AUTH_BASE_URL}/deviceauth/token`;
const DEVICE_TOKEN_REDIRECT_URI = "https://auth.openai.com/deviceauth/callback";
const DEVICE_VERIFICATION_URL = "https://auth.openai.com/codex/device";
const DEFAULT_MINIMUM_POLL_INTERVAL_MS = 1_000;
const DEFAULT_TIMEOUT_MS = 15 * 60 * 1_000;
const OAUTH_CLIENT_ID = "app_EMoamEEZ73f0CkXaXp7hrann";
const TOKEN_ENDPOINT = "https://auth.openai.com/oauth/token";

type FetchFunction = (
  input: string | URL,
  init?: RequestInit,
) => Promise<Response>;

type LoginState = "pending" | "authorized" | "failed" | "expired";

type DeviceLogin = {
  authorizationCode?: string;
  codeVerifier?: string;
  completing?: boolean;
  deviceAuthId: string;
  expiresAt: number;
  id: string;
  ownerSessionId: string;
  pollIntervalMs: number;
  status: LoginState;
  statusMessage?: string;
  userCode: string;
};

export type CodexDeviceOAuthLoginStart = {
  expiresAt: number;
  loginId: string;
  userCode: string;
  verificationUrl: string;
};

export type CodexDeviceOAuthLoginStatus = {
  expiresAt: number;
  status: LoginState;
  statusMessage?: string;
};

export type CodexDeviceOAuthCredentials = {
  authJson: string;
};

type CodexDeviceOAuthOptions = {
  fetch?: FetchFunction;
  minimumPollIntervalMs?: number;
  timeoutMs?: number;
};

type DeviceTokenResponse = {
  authorization_code?: unknown;
  code_challenge?: unknown;
  code_verifier?: unknown;
};

type DeviceUserCodeResponse = {
  device_auth_id?: unknown;
  interval?: unknown;
  user_code?: unknown;
  usercode?: unknown;
};

type TokenResponse = {
  access_token?: unknown;
  id_token?: unknown;
  refresh_token?: unknown;
};

function createCodeChallenge(codeVerifier: string): string {
  return createHash("sha256").update(codeVerifier).digest("base64url");
}

function createLoginId(): string {
  return randomBytes(32).toString("base64url");
}

function equalTokens(left: string, right: string): boolean {
  const leftBuffer = Buffer.from(left);
  const rightBuffer = Buffer.from(right);
  return (
    leftBuffer.length === rightBuffer.length &&
    timingSafeEqual(leftBuffer, rightBuffer)
  );
}

function pollingIntervalMs(
  value: unknown,
  minimumPollIntervalMs: number,
): number {
  const seconds =
    typeof value === "number"
      ? value
      : typeof value === "string"
        ? Number(value.trim())
        : Number.NaN;
  if (!Number.isFinite(seconds) || seconds <= 0 || seconds > 300) {
    return Math.max(minimumPollIntervalMs, 5_000);
  }
  return Math.max(minimumPollIntervalMs, Math.ceil(seconds * 1_000));
}

function requiredString(
  value: unknown,
  field: string,
  maximumLength: number,
): string {
  if (
    typeof value !== "string" ||
    !value.trim() ||
    value.length > maximumLength
  ) {
    throw new Error(`OAuth response is missing ${field}`);
  }
  return value;
}

function accountIdFromIdToken(idToken: string): string | undefined {
  const payload = idToken.split(".")[1];
  if (!payload) {
    return undefined;
  }
  try {
    const parsed = JSON.parse(
      Buffer.from(payload, "base64url").toString("utf8"),
    ) as {
      "https://api.openai.com/auth"?: { account_id?: unknown };
    };
    const accountId = parsed["https://api.openai.com/auth"]?.account_id;
    return typeof accountId === "string" && accountId ? accountId : undefined;
  } catch {
    return undefined;
  }
}

function authJsonFromTokens(response: TokenResponse): string {
  const idToken = requiredString(response.id_token, "id_token", 16_384);
  const tokens: Record<string, string> = {
    access_token: requiredString(response.access_token, "access_token", 16_384),
    id_token: idToken,
  };
  if (
    typeof response.refresh_token === "string" &&
    response.refresh_token.trim() &&
    response.refresh_token.length <= 16_384
  ) {
    tokens.refresh_token = response.refresh_token;
  }
  const accountId = accountIdFromIdToken(idToken);
  if (accountId) {
    tokens.account_id = accountId;
  }
  return `${JSON.stringify(
    {
      auth_mode: "chatgpt",
      last_refresh: new Date().toISOString(),
      tokens,
    },
    null,
    2,
  )}\n`;
}

export class CodexDeviceOAuth {
  private activeLogin: DeviceLogin | null = null;
  private expirationTimer: NodeJS.Timeout | null = null;
  private readonly fetch: FetchFunction;
  private readonly minimumPollIntervalMs: number;
  private pollTimer: NodeJS.Timeout | null = null;
  private starting = false;
  private readonly timeoutMs: number;

  constructor(options: CodexDeviceOAuthOptions = {}) {
    this.fetch = options.fetch ?? globalThis.fetch;
    this.minimumPollIntervalMs = Math.max(
      1,
      options.minimumPollIntervalMs ?? DEFAULT_MINIMUM_POLL_INTERVAL_MS,
    );
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  private clearTimers(): void {
    if (this.expirationTimer) {
      clearTimeout(this.expirationTimer);
      this.expirationTimer = null;
    }
    if (this.pollTimer) {
      clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
  }

  private expireLogin(loginId: string): void {
    const login = this.activeLogin;
    if (
      !login ||
      login.id !== loginId ||
      (login.status !== "pending" && login.status !== "authorized")
    ) {
      return;
    }
    login.status = "expired";
    login.statusMessage = "OAuth device authorization timed out";
    this.clearTimers();
  }

  private failLogin(login: DeviceLogin, message: string): void {
    if (this.activeLogin?.id !== login.id) {
      return;
    }
    login.status = "failed";
    login.statusMessage = message;
    this.clearTimers();
  }

  private scheduleExpiration(login: DeviceLogin): void {
    if (this.expirationTimer) {
      clearTimeout(this.expirationTimer);
    }
    this.expirationTimer = setTimeout(
      () => this.expireLogin(login.id),
      this.timeoutMs,
    );
    this.expirationTimer.unref();
  }

  private schedulePoll(login: DeviceLogin, delayMs: number): void {
    if (this.activeLogin?.id !== login.id || login.status !== "pending") {
      return;
    }
    if (this.pollTimer) {
      clearTimeout(this.pollTimer);
    }
    this.pollTimer = setTimeout(() => {
      this.pollTimer = null;
      void this.pollForAuthorization(login.id);
    }, delayMs);
    this.pollTimer.unref();
  }

  private async pollForAuthorization(loginId: string): Promise<void> {
    const login = this.activeLogin;
    if (!login || login.id !== loginId || login.status !== "pending") {
      return;
    }
    if (login.expiresAt <= Date.now()) {
      this.expireLogin(login.id);
      return;
    }

    let response: Response;
    try {
      response = await this.fetch(DEVICE_TOKEN_ENDPOINT, {
        body: JSON.stringify({
          device_auth_id: login.deviceAuthId,
          user_code: login.userCode,
        }),
        headers: { "content-type": "application/json" },
        method: "POST",
      });
    } catch {
      if (this.activeLogin?.id === login.id && login.status === "pending") {
        this.schedulePoll(login, login.pollIntervalMs);
      }
      return;
    }

    if (this.activeLogin?.id !== login.id || login.status !== "pending") {
      return;
    }
    if (response.ok) {
      const payload = (await response
        .json()
        .catch(() => null)) as DeviceTokenResponse | null;
      try {
        if (!payload || typeof payload !== "object") {
          throw new Error("OAuth device authorization returned invalid JSON");
        }
        const codeVerifier = requiredString(
          payload.code_verifier,
          "code_verifier",
          1_024,
        );
        const codeChallenge = requiredString(
          payload.code_challenge,
          "code_challenge",
          1_024,
        );
        if (!equalTokens(codeChallenge, createCodeChallenge(codeVerifier))) {
          throw new Error(
            "OAuth device authorization returned an invalid PKCE proof",
          );
        }
        login.authorizationCode = requiredString(
          payload.authorization_code,
          "authorization_code",
          16_384,
        );
        login.codeVerifier = codeVerifier;
        login.status = "authorized";
        if (this.pollTimer) {
          clearTimeout(this.pollTimer);
          this.pollTimer = null;
        }
      } catch {
        this.failLogin(
          login,
          "OAuth device authorization returned invalid credentials",
        );
      }
      return;
    }

    if (
      response.status === 403 ||
      response.status === 404 ||
      response.status === 429 ||
      response.status >= 500
    ) {
      this.schedulePoll(login, login.pollIntervalMs);
      return;
    }
    this.failLogin(
      login,
      `OAuth device authorization failed (${response.status})`,
    );
  }

  private currentLogin(loginId: string, ownerSessionId: string): DeviceLogin {
    const login = this.activeLogin;
    if (
      !login ||
      login.id !== loginId ||
      login.ownerSessionId !== ownerSessionId
    ) {
      throw new Error("OAuth login is not available");
    }
    if (
      (login.status === "pending" || login.status === "authorized") &&
      login.expiresAt <= Date.now()
    ) {
      this.expireLogin(login.id);
    }
    return login;
  }

  async start(ownerSessionId: string): Promise<CodexDeviceOAuthLoginStart> {
    const existing = this.activeLogin;
    if (
      existing &&
      (existing.status === "pending" || existing.status === "authorized")
    ) {
      if (existing.expiresAt <= Date.now()) {
        this.expireLogin(existing.id);
      } else if (existing.ownerSessionId === ownerSessionId) {
        return {
          expiresAt: existing.expiresAt,
          loginId: existing.id,
          userCode: existing.userCode,
          verificationUrl: DEVICE_VERIFICATION_URL,
        };
      } else {
        throw new Error("Another OAuth authorization is already in progress");
      }
    }
    if (this.starting) {
      throw new Error("Another OAuth authorization is already starting");
    }
    this.activeLogin = null;
    this.clearTimers();
    this.starting = true;
    try {
      let response: Response;
      try {
        response = await this.fetch(DEVICE_CODE_ENDPOINT, {
          body: JSON.stringify({ client_id: OAUTH_CLIENT_ID }),
          headers: { "content-type": "application/json" },
          method: "POST",
        });
      } catch {
        throw new Error("Unable to start OAuth device authorization");
      }
      if (!response.ok) {
        if (response.status === 404) {
          throw new Error("OAuth device authorization is not available");
        }
        throw new Error(
          `Unable to start OAuth device authorization (${response.status})`,
        );
      }
      const payload = (await response
        .json()
        .catch(() => null)) as DeviceUserCodeResponse | null;
      if (!payload || typeof payload !== "object") {
        throw new Error("OAuth device authorization returned invalid JSON");
      }
      const login: DeviceLogin = {
        deviceAuthId: requiredString(
          payload.device_auth_id,
          "device_auth_id",
          1_024,
        ),
        expiresAt: Date.now() + this.timeoutMs,
        id: createLoginId(),
        ownerSessionId,
        pollIntervalMs: pollingIntervalMs(
          payload.interval,
          this.minimumPollIntervalMs,
        ),
        status: "pending",
        userCode: requiredString(
          payload.user_code ?? payload.usercode,
          "user_code",
          128,
        ),
      };
      this.activeLogin = login;
      this.scheduleExpiration(login);
      this.schedulePoll(login, 0);
      return {
        expiresAt: login.expiresAt,
        loginId: login.id,
        userCode: login.userCode,
        verificationUrl: DEVICE_VERIFICATION_URL,
      };
    } finally {
      this.starting = false;
    }
  }

  status(loginId: string, ownerSessionId: string): CodexDeviceOAuthLoginStatus {
    const login = this.currentLogin(loginId, ownerSessionId);
    return {
      expiresAt: login.expiresAt,
      status: login.status,
      ...(login.statusMessage ? { statusMessage: login.statusMessage } : {}),
    };
  }

  async complete(
    loginId: string,
    ownerSessionId: string,
  ): Promise<CodexDeviceOAuthCredentials> {
    const login = this.currentLogin(loginId, ownerSessionId);
    if (
      login.status !== "authorized" ||
      !login.authorizationCode ||
      !login.codeVerifier
    ) {
      throw new Error("OAuth device authorization has not completed");
    }
    if (login.completing) {
      throw new Error("OAuth device authorization is already being completed");
    }
    login.completing = true;
    try {
      const response = await this.fetch(TOKEN_ENDPOINT, {
        body: new URLSearchParams({
          client_id: OAUTH_CLIENT_ID,
          code: login.authorizationCode,
          code_verifier: login.codeVerifier,
          grant_type: "authorization_code",
          redirect_uri: DEVICE_TOKEN_REDIRECT_URI,
        }),
        headers: { "content-type": "application/x-www-form-urlencoded" },
        method: "POST",
      });
      if (!response.ok) {
        throw new Error(`OAuth token exchange failed (${response.status})`);
      }
      const tokenResponse = (await response
        .json()
        .catch(() => null)) as TokenResponse | null;
      if (!tokenResponse || typeof tokenResponse !== "object") {
        throw new Error("OAuth token endpoint returned invalid JSON");
      }
      const authJson = authJsonFromTokens(tokenResponse);
      if (this.activeLogin?.id !== login.id || login.status !== "authorized") {
        throw new Error("OAuth login is no longer active");
      }
      this.activeLogin = null;
      this.clearTimers();
      return { authJson };
    } catch (error) {
      if (this.activeLogin?.id === login.id) {
        login.completing = false;
      }
      if (error instanceof Error) {
        throw error;
      }
      throw new Error("OAuth token exchange failed");
    }
  }

  cancel(loginId: string, ownerSessionId: string): void {
    this.currentLogin(loginId, ownerSessionId);
    this.activeLogin = null;
    this.clearTimers();
  }

  dispose(): void {
    this.activeLogin = null;
    this.starting = false;
    this.clearTimers();
  }
}
