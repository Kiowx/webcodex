import {
  createHmac,
  randomBytes,
  scryptSync,
  timingSafeEqual,
} from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

const SESSION_COOKIE_NAME = "webcodex_session";
const SESSION_LIFETIME_SECONDS = 12 * 60 * 60;
const LOGIN_WINDOW_MS = 10 * 60 * 1_000;
const LOGIN_LOCK_MS = 15 * 60 * 1_000;
const MAX_LOGIN_FAILURES = 5;
const MAX_TRACKED_LOGIN_CLIENTS = 4_096;

type LoginAttempt = {
  failures: number;
  firstFailureAt: number;
  lockedUntil?: number;
};

export type AuthSession = {
  csrfToken: string;
  expiresAt: number;
  sessionId: string;
};

type SessionPayload = {
  csrf: string;
  exp: number;
  sid: string;
  v: 1;
};

type WebAuthOptions = {
  dataDirectory: string;
  password: string;
  secureCookie: boolean;
};

type RevokedSessionRecord = {
  expiresAt: number;
  sessionId: string;
};

async function readOrCreateSecret(
  filePath: string,
  byteLength: number,
): Promise<Buffer> {
  try {
    const value = await fs.readFile(filePath);
    if (value.length < byteLength) {
      throw new Error(`Secret file is too short: ${filePath}`);
    }
    return value;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw error;
    }
  }

  const value = randomBytes(byteLength);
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

async function readRevokedSessions(
  filePath: string,
): Promise<Map<string, number>> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(await fs.readFile(filePath, "utf8")) as unknown;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return new Map();
    }
    throw error;
  }
  if (!Array.isArray(parsed)) {
    throw new Error(`Invalid revoked session file: ${filePath}`);
  }

  const now = Date.now();
  const revokedSessions = new Map<string, number>();
  for (const value of parsed) {
    const record = value as Partial<RevokedSessionRecord> | null;
    if (
      record &&
      typeof record.sessionId === "string" &&
      record.sessionId.length <= 128 &&
      typeof record.expiresAt === "number" &&
      Number.isFinite(record.expiresAt) &&
      record.expiresAt > now
    ) {
      revokedSessions.set(record.sessionId, record.expiresAt);
    }
  }
  return revokedSessions;
}

async function writePrivateFile(
  filePath: string,
  value: string,
): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const temporaryPath = `${filePath}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  await fs.writeFile(temporaryPath, value, {
    encoding: "utf8",
    flag: "wx",
    mode: 0o600,
  });
  try {
    await fs.rename(temporaryPath, filePath);
  } catch (error) {
    if (
      process.platform !== "win32" ||
      !["EEXIST", "EPERM"].includes((error as NodeJS.ErrnoException).code ?? "")
    ) {
      await fs.rm(temporaryPath, { force: true }).catch(() => undefined);
      throw error;
    }
    await fs.copyFile(temporaryPath, filePath);
    await fs.rm(temporaryPath, { force: true });
  }
  await fs.chmod(filePath, 0o600).catch(() => undefined);
}

function encodeBase64Url(value: Buffer | string): string {
  return Buffer.from(value).toString("base64url");
}

function decodeBase64Url(value: string): Buffer {
  return Buffer.from(value, "base64url");
}

function parseCookies(cookieHeader: string | undefined): Map<string, string> {
  const cookies = new Map<string, string>();
  for (const part of cookieHeader?.split(";") ?? []) {
    const separator = part.indexOf("=");
    if (separator <= 0) {
      continue;
    }
    const name = part.slice(0, separator).trim();
    const rawValue = part.slice(separator + 1).trim();
    try {
      cookies.set(name, decodeURIComponent(rawValue));
    } catch {
      cookies.set(name, rawValue);
    }
  }
  return cookies;
}

function equalStrings(left: string, right: string): boolean {
  const leftBuffer = Buffer.from(left);
  const rightBuffer = Buffer.from(right);
  if (leftBuffer.length !== rightBuffer.length) {
    return false;
  }
  return timingSafeEqual(leftBuffer, rightBuffer);
}

export class WebAuth {
  private readonly expectedPasswordHash: Buffer;
  private readonly loginAttempts = new Map<string, LoginAttempt>();
  private readonly passwordSalt: Buffer;
  private revocationWriteTail: Promise<void> = Promise.resolve();
  private readonly revokedSessions: Map<string, number>;
  private readonly revokedSessionsPath: string;
  private readonly secureCookie: boolean;
  private readonly sessionSigningKey: Buffer;

  private constructor({
    expectedPasswordHash,
    passwordSalt,
    revokedSessions,
    revokedSessionsPath,
    secureCookie,
    sessionSecret,
  }: {
    expectedPasswordHash: Buffer;
    passwordSalt: Buffer;
    revokedSessions: Map<string, number>;
    revokedSessionsPath: string;
    secureCookie: boolean;
    sessionSecret: Buffer;
  }) {
    this.expectedPasswordHash = expectedPasswordHash;
    this.passwordSalt = passwordSalt;
    this.revokedSessions = revokedSessions;
    this.revokedSessionsPath = revokedSessionsPath;
    this.secureCookie = secureCookie;
    this.sessionSigningKey = createHmac("sha256", sessionSecret)
      .update(expectedPasswordHash)
      .digest();
  }

  static async create(options: WebAuthOptions): Promise<WebAuth> {
    const passwordSalt = await readOrCreateSecret(
      path.join(options.dataDirectory, "password.salt"),
      16,
    );
    const sessionSecret = await readOrCreateSecret(
      path.join(options.dataDirectory, "session.key"),
      32,
    );
    const expectedPasswordHash = scryptSync(options.password, passwordSalt, 32);
    const revokedSessionsPath = path.join(
      options.dataDirectory,
      "revoked-sessions.json",
    );
    const revokedSessions = await readRevokedSessions(revokedSessionsPath);

    return new WebAuth({
      expectedPasswordHash,
      passwordSalt,
      revokedSessions,
      revokedSessionsPath,
      secureCookie: options.secureCookie,
      sessionSecret,
    });
  }

  private sign(encodedPayload: string): string {
    return createHmac("sha256", this.sessionSigningKey)
      .update(encodedPayload)
      .digest("base64url");
  }

  private pruneRevokedSessions(now = Date.now()): void {
    for (const [sessionId, expiresAt] of this.revokedSessions) {
      if (expiresAt <= now) {
        this.revokedSessions.delete(sessionId);
      }
    }
  }

  private persistRevokedSessions(): Promise<void> {
    const persist = async (): Promise<void> => {
      this.pruneRevokedSessions();
      const records: RevokedSessionRecord[] = [
        ...this.revokedSessions.entries(),
      ]
        .map(([sessionId, expiresAt]) => ({ expiresAt, sessionId }))
        .sort((left, right) => left.expiresAt - right.expiresAt);
      await writePrivateFile(
        this.revokedSessionsPath,
        `${JSON.stringify(records, null, 2)}\n`,
      );
    };
    const result = this.revocationWriteTail.then(persist, persist);
    this.revocationWriteTail = result.catch(() => undefined);
    return result;
  }

  private pruneLoginAttempts(now: number): void {
    for (const [clientKey, attempt] of this.loginAttempts) {
      const relevantUntil = Math.max(
        attempt.firstFailureAt + LOGIN_WINDOW_MS,
        attempt.lockedUntil ?? 0,
      );
      if (relevantUntil <= now) {
        this.loginAttempts.delete(clientKey);
      }
    }
    while (this.loginAttempts.size >= MAX_TRACKED_LOGIN_CLIENTS) {
      const oldestClientKey = this.loginAttempts.keys().next().value as
        | string
        | undefined;
      if (oldestClientKey === undefined) {
        break;
      }
      this.loginAttempts.delete(oldestClientKey);
    }
  }

  private passwordMatches(password: string): boolean {
    const candidate = scryptSync(password, this.passwordSalt, 32);
    return timingSafeEqual(candidate, this.expectedPasswordHash);
  }

  private createSessionToken(session: AuthSession): string {
    const payload: SessionPayload = {
      csrf: session.csrfToken,
      exp: session.expiresAt,
      sid: session.sessionId,
      v: 1,
    };
    const encodedPayload = encodeBase64Url(JSON.stringify(payload));
    return `${encodedPayload}.${this.sign(encodedPayload)}`;
  }

  private sessionCookie(value: string, maxAgeSeconds: number): string {
    const secure = this.secureCookie ? "; Secure" : "";
    return [
      `${SESSION_COOKIE_NAME}=${encodeURIComponent(value)}`,
      "Path=/",
      "HttpOnly",
      "SameSite=Strict",
      `Max-Age=${maxAgeSeconds}`,
      secure,
    ]
      .filter(Boolean)
      .join("; ");
  }

  authenticate(cookieHeader: string | undefined): AuthSession | null {
    this.pruneRevokedSessions();
    const token = parseCookies(cookieHeader).get(SESSION_COOKIE_NAME);
    if (!token) {
      return null;
    }

    const [encodedPayload, signature, ...extra] = token.split(".");
    if (!encodedPayload || !signature || extra.length > 0) {
      return null;
    }
    if (!equalStrings(signature, this.sign(encodedPayload))) {
      return null;
    }

    try {
      const payload = JSON.parse(
        decodeBase64Url(encodedPayload).toString("utf8"),
      ) as Partial<SessionPayload>;
      if (
        payload.v !== 1 ||
        typeof payload.csrf !== "string" ||
        typeof payload.exp !== "number" ||
        typeof payload.sid !== "string" ||
        payload.exp <= Date.now()
      ) {
        return null;
      }
      const revokedUntil = this.revokedSessions.get(payload.sid);
      if (revokedUntil !== undefined) {
        if (revokedUntil > Date.now()) {
          return null;
        }
        this.revokedSessions.delete(payload.sid);
      }
      return {
        csrfToken: payload.csrf,
        expiresAt: payload.exp,
        sessionId: payload.sid,
      };
    } catch {
      return null;
    }
  }

  login(
    clientKey: string,
    password: string,
  ):
    | { ok: true; cookie: string; session: AuthSession }
    | { ok: false; retryAfterSeconds: number } {
    const now = Date.now();
    this.pruneLoginAttempts(now);
    const existing = this.loginAttempts.get(clientKey);
    if (existing?.lockedUntil && existing.lockedUntil > now) {
      return {
        ok: false,
        retryAfterSeconds: Math.ceil((existing.lockedUntil - now) / 1_000),
      };
    }

    if (this.passwordMatches(password)) {
      this.loginAttempts.delete(clientKey);
      const session: AuthSession = {
        csrfToken: randomBytes(24).toString("base64url"),
        expiresAt: now + SESSION_LIFETIME_SECONDS * 1_000,
        sessionId: randomBytes(24).toString("base64url"),
      };
      return {
        ok: true,
        cookie: this.sessionCookie(
          this.createSessionToken(session),
          SESSION_LIFETIME_SECONDS,
        ),
        session,
      };
    }

    const attempt =
      existing && now - existing.firstFailureAt <= LOGIN_WINDOW_MS
        ? existing
        : { failures: 0, firstFailureAt: now };
    attempt.failures += 1;
    if (attempt.failures >= MAX_LOGIN_FAILURES) {
      attempt.lockedUntil = now + LOGIN_LOCK_MS;
    }
    this.loginAttempts.set(clientKey, attempt);
    return {
      ok: false,
      retryAfterSeconds: attempt.lockedUntil
        ? Math.ceil((attempt.lockedUntil - now) / 1_000)
        : 0,
    };
  }

  logoutCookie(): string {
    return this.sessionCookie("", 0);
  }

  async revoke(session: AuthSession): Promise<void> {
    this.revokedSessions.set(session.sessionId, session.expiresAt);
    await this.persistRevokedSessions();
  }
}
