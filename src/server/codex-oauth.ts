import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type Server } from "node:http";

const AUTHORIZATION_ENDPOINT = "https://auth.openai.com/oauth/authorize";
const CALLBACK_PATH = "/auth/callback";
const DEFAULT_CALLBACK_PORT = 1455;
const DEFAULT_TIMEOUT_MS = 5 * 60 * 1_000;
const OAUTH_CLIENT_ID = "app_EMoamEEZ73f0CkXaXp7hrann";
const OAUTH_SCOPES = "openid profile email offline_access";
const TOKEN_ENDPOINT = "https://auth.openai.com/oauth/token";

type FetchFunction = (
  input: string | URL,
  init?: RequestInit,
) => Promise<Response>;

type LoginState = "pending" | "authorized" | "failed" | "expired";

type OAuthLogin = {
  authorizationCode?: string;
  codeVerifier: string;
  completing?: boolean;
  expiresAt: number;
  id: string;
  ownerSessionId: string;
  redirectUri: string;
  state: string;
  status: LoginState;
  statusMessage?: string;
};

export type CodexOAuthLoginStart = {
  authorizationUrl: string;
  expiresAt: number;
  loginId: string;
};

export type CodexOAuthLoginStatus = {
  expiresAt: number;
  status: LoginState;
  statusMessage?: string;
};

export type CodexOAuthCredentials = {
  authJson: string;
};

type CodexOAuthOptions = {
  callbackPort?: number;
  fetch?: FetchFunction;
  timeoutMs?: number;
};

type TokenResponse = {
  access_token?: unknown;
  id_token?: unknown;
  refresh_token?: unknown;
};

function createToken(): string {
  return randomBytes(32).toString("base64url");
}

function createCodeChallenge(codeVerifier: string): string {
  return createHash("sha256").update(codeVerifier).digest("base64url");
}

function equalTokens(left: string, right: string): boolean {
  const leftBuffer = Buffer.from(left);
  const rightBuffer = Buffer.from(right);
  return (
    leftBuffer.length === rightBuffer.length &&
    timingSafeEqual(leftBuffer, rightBuffer)
  );
}

function requireToken(response: TokenResponse, field: keyof TokenResponse): string {
  const value = response[field];
  if (typeof value !== "string" || !value.trim() || value.length > 16_384) {
    throw new Error(`OAuth token response is missing ${field}`);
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
  const idToken = requireToken(response, "id_token");
  const tokens: Record<string, string> = {
    access_token: requireToken(response, "access_token"),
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

function callbackPage(message: string): string {
  return `<!doctype html><html><head><meta charset="utf-8"><title>Codex authorization</title></head><body><p>${message}</p><script>window.close()</script></body></html>`;
}

export class CodexOAuth {
  private activeLogin: OAuthLogin | null = null;
  private callbackServer: Server | null = null;
  private callbackPort: number;
  private expirationTimer: NodeJS.Timeout | null = null;
  private readonly fetch: FetchFunction;
  private readonly timeoutMs: number;

  constructor(options: CodexOAuthOptions = {}) {
    this.callbackPort = options.callbackPort ?? DEFAULT_CALLBACK_PORT;
    this.fetch = options.fetch ?? globalThis.fetch;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  private clearExpirationTimer(): void {
    if (this.expirationTimer) {
      clearTimeout(this.expirationTimer);
      this.expirationTimer = null;
    }
  }

  private closeCallbackServer(): void {
    const server = this.callbackServer;
    this.callbackServer = null;
    if (server) {
      server.close();
    }
  }

  private expireActiveLogin(loginId: string): void {
    const login = this.activeLogin;
    if (
      !login ||
      login.id !== loginId ||
      (login.status !== "pending" && login.status !== "authorized")
    ) {
      return;
    }
    login.status = "expired";
    login.statusMessage = "OAuth authorization timed out";
    this.closeCallbackServer();
  }

  private scheduleExpiration(login: OAuthLogin): void {
    this.clearExpirationTimer();
    this.expirationTimer = setTimeout(
      () => this.expireActiveLogin(login.id),
      this.timeoutMs,
    );
    this.expirationTimer.unref();
  }

  private currentLogin(loginId: string, ownerSessionId: string): OAuthLogin {
    const login = this.activeLogin;
    if (!login || login.id !== loginId || login.ownerSessionId !== ownerSessionId) {
      throw new Error("OAuth login is not available");
    }
    if (
      (login.status === "pending" || login.status === "authorized") &&
      login.expiresAt <= Date.now()
    ) {
      this.expireActiveLogin(login.id);
    }
    return login;
  }

  private async listenForCallback(): Promise<number> {
    const server = createServer((request, response) => {
      this.handleCallback(request.url, response);
    });
    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error) => {
        reject(error);
      };
      server.once("error", onError);
      server.listen({ host: "127.0.0.1", port: this.callbackPort }, () => {
        server.off("error", onError);
        resolve();
      });
    }).catch((error: unknown) => {
      server.close();
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(
        `Unable to listen for the OAuth callback on localhost:${this.callbackPort}: ${message}`,
      );
    });
    this.callbackServer = server;
    const address = server.address();
    if (!address || typeof address === "string") {
      this.closeCallbackServer();
      throw new Error("OAuth callback listener did not expose a TCP port");
    }
    return address.port;
  }

  private handleCallback(
    requestUrl: string | undefined,
    response: import("node:http").ServerResponse,
  ): void {
    const callbackUrl = new URL(
      requestUrl ?? "/",
      `http://localhost:${this.callbackPort}`,
    );
    const login = this.activeLogin;
    if (!login || callbackUrl.pathname !== CALLBACK_PATH) {
      response.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
      response.end("Not found");
      return;
    }
    if (login.status !== "pending" || login.expiresAt <= Date.now()) {
      this.expireActiveLogin(login.id);
      response.writeHead(400, { "content-type": "text/html; charset=utf-8" });
      response.end(callbackPage("This authorization request has expired."));
      return;
    }
    const receivedState = callbackUrl.searchParams.get("state");
    const authorizationCode = callbackUrl.searchParams.get("code");
    const oauthError = callbackUrl.searchParams.get("error");
    if (!receivedState || !equalTokens(receivedState, login.state)) {
      response.writeHead(400, { "content-type": "text/html; charset=utf-8" });
      response.end(callbackPage("Authorization request could not be verified."));
      return;
    }
    if (oauthError || !authorizationCode) {
      login.status = "failed";
      login.statusMessage = oauthError
        ? "Authorization was denied or cancelled"
        : "Authorization callback did not include a code";
      this.clearExpirationTimer();
      this.closeCallbackServer();
      response.writeHead(400, { "content-type": "text/html; charset=utf-8" });
      response.end(callbackPage("Authorization was not completed."));
      return;
    }
    login.authorizationCode = authorizationCode;
    login.status = "authorized";
    this.closeCallbackServer();
    response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    response.end(callbackPage("Authorization complete. You can return to WebCodex."));
  }

  async start(ownerSessionId: string): Promise<CodexOAuthLoginStart> {
    const existing = this.activeLogin;
    if (existing?.status === "pending" && existing.expiresAt <= Date.now()) {
      this.expireActiveLogin(existing.id);
    }
    if (this.activeLogin && this.activeLogin.status !== "expired") {
      throw new Error("Another OAuth authorization is already in progress");
    }
    this.activeLogin = null;
    this.clearExpirationTimer();
    this.closeCallbackServer();

    const callbackPort = await this.listenForCallback();
    const codeVerifier = createToken();
    const state = createToken();
    const redirectUri = `http://localhost:${callbackPort}${CALLBACK_PATH}`;
    const authorizationUrl = new URL(AUTHORIZATION_ENDPOINT);
    authorizationUrl.search = new URLSearchParams({
      client_id: OAUTH_CLIENT_ID,
      code_challenge: createCodeChallenge(codeVerifier),
      code_challenge_method: "S256",
      codex_cli_simplified_flow: "true",
      id_token_add_organizations: "true",
      originator: "codex_vscode",
      redirect_uri: redirectUri,
      response_type: "code",
      scope: OAUTH_SCOPES,
      state,
    }).toString();
    const login: OAuthLogin = {
      codeVerifier,
      expiresAt: Date.now() + this.timeoutMs,
      id: createToken(),
      ownerSessionId,
      redirectUri,
      state,
      status: "pending",
    };
    this.activeLogin = login;
    this.scheduleExpiration(login);
    return {
      authorizationUrl: authorizationUrl.toString(),
      expiresAt: login.expiresAt,
      loginId: login.id,
    };
  }

  status(loginId: string, ownerSessionId: string): CodexOAuthLoginStatus {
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
  ): Promise<CodexOAuthCredentials> {
    const login = this.currentLogin(loginId, ownerSessionId);
    if (login.status !== "authorized" || !login.authorizationCode) {
      throw new Error("OAuth authorization has not completed");
    }
    if (login.completing) {
      throw new Error("OAuth authorization is already being completed");
    }
    login.completing = true;
    try {
      const response = await this.fetch(TOKEN_ENDPOINT, {
        body: new URLSearchParams({
          client_id: OAUTH_CLIENT_ID,
          code: login.authorizationCode,
          code_verifier: login.codeVerifier,
          grant_type: "authorization_code",
          redirect_uri: login.redirectUri,
        }),
        headers: { "content-type": "application/x-www-form-urlencoded" },
        method: "POST",
      });
      if (!response.ok) {
        throw new Error(`OAuth token exchange failed (${response.status})`);
      }
      const tokenResponse = (await response.json().catch(() => null)) as TokenResponse | null;
      if (!tokenResponse || typeof tokenResponse !== "object") {
        throw new Error("OAuth token endpoint returned invalid JSON");
      }
      const authJson = authJsonFromTokens(tokenResponse);
      if (this.activeLogin?.id !== login.id || login.status !== "authorized") {
        throw new Error("OAuth login is no longer active");
      }
      this.activeLogin = null;
      this.clearExpirationTimer();
      this.closeCallbackServer();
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
    this.clearExpirationTimer();
    this.closeCallbackServer();
  }

  dispose(): void {
    this.activeLogin = null;
    this.clearExpirationTimer();
    this.closeCallbackServer();
  }
}
