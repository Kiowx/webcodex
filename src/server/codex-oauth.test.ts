import assert from "node:assert/strict";
import test from "node:test";
import { CodexOAuth } from "./codex-oauth";

test("CodexOAuth verifies a PKCE callback and creates Codex auth JSON", async () => {
  const oauth = new CodexOAuth({
    callbackPort: 0,
    fetch: async () =>
      new Response(
        JSON.stringify({
          access_token: "access-token",
          id_token: "header.eyJlbWFpbCI6InVzZXJAZXhhbXBsZS5jb20ifQ.signature",
          refresh_token: "refresh-token",
        }),
        { status: 200 },
      ),
  });
  try {
    const started = await oauth.start("session-a");
    const authorizationUrl = new URL(started.authorizationUrl);
    assert.equal(authorizationUrl.origin, "https://auth.openai.com");
    assert.equal(authorizationUrl.pathname, "/oauth/authorize");
    assert.equal(authorizationUrl.searchParams.get("response_type"), "code");
    assert.equal(authorizationUrl.searchParams.get("code_challenge_method"), "S256");
    assert.ok(authorizationUrl.searchParams.get("state"));
    assert.ok(authorizationUrl.searchParams.get("code_challenge"));

    const callbackUrl = new URL(
      authorizationUrl.searchParams.get("redirect_uri")!,
    );
    callbackUrl.searchParams.set("code", "authorization-code");
    callbackUrl.searchParams.set(
      "state",
      authorizationUrl.searchParams.get("state")!,
    );
    const callbackResponse = await fetch(callbackUrl);
    assert.equal(callbackResponse.status, 200);

    assert.deepEqual(oauth.status(started.loginId, "session-a").status, "authorized");
    assert.throws(
      () => oauth.status(started.loginId, "session-b"),
      /not available/,
    );

    const completion = oauth.complete(started.loginId, "session-a");
    await assert.rejects(
      oauth.complete(started.loginId, "session-a"),
      /already being completed/,
    );
    const credentials = await completion;
    const auth = JSON.parse(credentials.authJson) as {
      auth_mode: string;
      tokens: Record<string, string>;
    };
    assert.equal(auth.auth_mode, "chatgpt");
    assert.equal(auth.tokens.access_token, "access-token");
    assert.equal(auth.tokens.refresh_token, "refresh-token");
  } finally {
    oauth.dispose();
  }
});