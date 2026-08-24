import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { WebAuth } from "./auth";
import { requireMutationAccess } from "./control-routes";

test("WebAuth creates, validates and rejects tampered sessions", async () => {
  const dataDirectory = await fs.mkdtemp(
    path.join(os.tmpdir(), "webcodex-auth-"),
  );
  try {
    const auth = await WebAuth.create({
      dataDirectory,
      password: "correct horse battery staple",
      secureCookie: false,
    });

    const failed = auth.login("failed-client", "wrong");
    assert.equal(failed.ok, false);

    const login = auth.login("valid-client", "correct horse battery staple");
    assert.equal(login.ok, true);
    if (!login.ok) return;
    assert.match(login.cookie, /HttpOnly/);
    assert.match(login.cookie, /SameSite=Strict/);

    const session = auth.authenticate(login.cookie);
    assert.ok(session);
    assert.equal(session.sessionId, login.session.sessionId);

    const mutationRequest = {
      headers: {
        cookie: login.cookie,
        host: "127.0.0.1:8214",
        origin: "http://127.0.0.1:8214",
        "x-webcodex-csrf": login.session.csrfToken,
      },
    } as unknown as Parameters<typeof requireMutationAccess>[0];
    assert.equal(
      requireMutationAccess(mutationRequest, auth).sessionId,
      login.session.sessionId,
    );
    assert.throws(
      () =>
        requireMutationAccess(
          {
            ...mutationRequest,
            headers: {
              cookie: login.cookie,
              host: "127.0.0.1:8214",
              origin: "http://127.0.0.1:8214",
            },
          } as unknown as Parameters<typeof requireMutationAccess>[0],
          auth,
        ),
      /Invalid CSRF token/,
    );

    const cookieValue = login.cookie.match(/webcodex_session=([^;]+)/)?.[1];
    assert.ok(cookieValue);
    const tampered = `webcodex_session=${cookieValue!.slice(0, -1)}x`;
    assert.equal(auth.authenticate(tampered), null);
    assert.equal(auth.authenticate(undefined), null);
    await auth.revoke(login.session);
    assert.equal(auth.authenticate(login.cookie), null);

    const restarted = await WebAuth.create({
      dataDirectory,
      password: "correct horse battery staple",
      secureCookie: false,
    });
    assert.equal(restarted.authenticate(login.cookie), null);

    const secondLogin = restarted.login(
      "second-client",
      "correct horse battery staple",
    );
    assert.equal(secondLogin.ok, true);
    if (!secondLogin.ok) return;
    const rotatedPassword = await WebAuth.create({
      dataDirectory,
      password: "a different strong password",
      secureCookie: false,
    });
    assert.equal(rotatedPassword.authenticate(secondLogin.cookie), null);
  } finally {
    await fs.rm(dataDirectory, { recursive: true, force: true });
  }
});
