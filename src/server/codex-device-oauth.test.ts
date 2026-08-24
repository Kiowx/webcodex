import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { CodexDeviceOAuth } from "./codex-device-oauth";

async function waitFor(
  condition: () => boolean,
  timeoutMs = 2_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() >= deadline) {
      throw new Error("Timed out waiting for OAuth device authorization");
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 5));
  }
}

test("CodexDeviceOAuth completes remote authorization without a localhost callback", async () => {
  const codeVerifier = "device-code-verifier";
  const codeChallenge = createHash("sha256")
    .update(codeVerifier)
    .digest("base64url");
  let devicePollCount = 0;
  let tokenExchangeCount = 0;
  const oauth = new CodexDeviceOAuth({
    fetch: async (input, init) => {
      const url = String(input);
      if (url === "https://auth.openai.com/api/accounts/deviceauth/usercode") {
        assert.equal(init?.method, "POST");
        assert.deepEqual(JSON.parse(String(init?.body)), {
          client_id: "app_EMoamEEZ73f0CkXaXp7hrann",
        });
        return new Response(
          JSON.stringify({
            device_auth_id: "device-auth-id",
            interval: "1",
            user_code: "ABCD-EFGH",
          }),
          { status: 200 },
        );
      }
      if (url === "https://auth.openai.com/api/accounts/deviceauth/token") {
        devicePollCount += 1;
        assert.deepEqual(JSON.parse(String(init?.body)), {
          device_auth_id: "device-auth-id",
          user_code: "ABCD-EFGH",
        });
        if (devicePollCount === 1) {
          return new Response(null, { status: 403 });
        }
        return new Response(
          JSON.stringify({
            authorization_code: "authorization-code",
            code_challenge: codeChallenge,
            code_verifier: codeVerifier,
          }),
          { status: 200 },
        );
      }
      if (url === "https://auth.openai.com/oauth/token") {
        tokenExchangeCount += 1;
        const body = new URLSearchParams(String(init?.body));
        assert.equal(body.get("grant_type"), "authorization_code");
        assert.equal(body.get("code"), "authorization-code");
        assert.equal(body.get("code_verifier"), codeVerifier);
        assert.equal(
          body.get("redirect_uri"),
          "https://auth.openai.com/deviceauth/callback",
        );
        return new Response(
          JSON.stringify({
            access_token: "access-token",
            id_token: "header.eyJlbWFpbCI6InVzZXJAZXhhbXBsZS5jb20ifQ.signature",
            refresh_token: "refresh-token",
          }),
          { status: 200 },
        );
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    },
    minimumPollIntervalMs: 1,
    timeoutMs: 5_000,
  });
  try {
    const started = await oauth.start("session-a");
    assert.equal(
      started.verificationUrl,
      "https://auth.openai.com/codex/device",
    );
    assert.equal(started.userCode, "ABCD-EFGH");
    assert.doesNotMatch(started.verificationUrl, /localhost/i);
    assert.throws(
      () => oauth.status(started.loginId, "session-b"),
      /not available/,
    );

    await waitFor(
      () => oauth.status(started.loginId, "session-a").status === "authorized",
    );
    const credentials = await oauth.complete(started.loginId, "session-a");
    const auth = JSON.parse(credentials.authJson) as {
      auth_mode: string;
      tokens: Record<string, string>;
    };
    assert.equal(auth.auth_mode, "chatgpt");
    assert.equal(auth.tokens.access_token, "access-token");
    assert.equal(auth.tokens.refresh_token, "refresh-token");
    assert.equal(devicePollCount, 2);
    assert.equal(tokenExchangeCount, 1);
  } finally {
    oauth.dispose();
  }
});

test("CodexDeviceOAuth reuses an active authorization for its owner", async () => {
  let deviceCodeRequestCount = 0;
  const oauth = new CodexDeviceOAuth({
    fetch: async (input) => {
      const url = String(input);
      if (url === "https://auth.openai.com/api/accounts/deviceauth/usercode") {
        deviceCodeRequestCount += 1;
        return new Response(
          JSON.stringify({
            device_auth_id: "device-auth-id",
            interval: "10",
            user_code: "ABCD-EFGH",
          }),
          { status: 200 },
        );
      }
      if (url === "https://auth.openai.com/api/accounts/deviceauth/token") {
        return new Response(null, { status: 403 });
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    },
    timeoutMs: 5_000,
  });
  try {
    const started = await oauth.start("session-a");
    const resumed = await oauth.start("session-a");
    assert.deepEqual(resumed, started);
    assert.equal(deviceCodeRequestCount, 1);
    await assert.rejects(
      oauth.start("session-b"),
      /Another OAuth authorization is already in progress/,
    );
  } finally {
    oauth.dispose();
  }
});
