#!/usr/bin/env node

import assert from "node:assert/strict";

const baseUrl = process.env.WEBCODEX_E2E_BASE_URL || "http://127.0.0.1:18214";
const password = process.env.WEBCODEX_E2E_PASSWORD || "LocalE2E-Password-824";
const upstreamBaseUrl =
  process.env.WEBCODEX_E2E_UPSTREAM_URL || "http://127.0.0.1:18315/v1";

async function responseJson(response) {
  const text = await response.text();
  let body;
  try {
    body = text ? JSON.parse(text) : {};
  } catch {
    throw new Error(`${response.status} ${response.statusText}: ${text}`);
  }
  if (!response.ok) {
    throw new Error(`${response.status} ${response.statusText}: ${JSON.stringify(body)}`);
  }
  return body;
}

const loginResponse = await fetch(`${baseUrl}/__auth/login`, {
  method: "POST",
  headers: { "content-type": "application/json", origin: baseUrl },
  body: JSON.stringify({ password }),
});
const cookie = loginResponse.headers.get("set-cookie")?.split(";", 1)[0];
assert.ok(cookie, "login response did not set a session cookie");
await responseJson(loginResponse);

const initialState = await responseJson(
  await fetch(`${baseUrl}/__backend/control/state`, {
    headers: { cookie },
  }),
);
assert.equal(typeof initialState.csrfToken, "string");
const mutationHeaders = {
  "content-type": "application/json",
  cookie,
  origin: baseUrl,
  "x-webcodex-csrf": initialState.csrfToken,
};

let channelId = initialState.channels?.find(
  (channel) => channel.name === "Local E2E Channel",
)?.id;
if (!channelId) {
  const createResult = await responseJson(
    await fetch(`${baseUrl}/__backend/control/channels`, {
      method: "POST",
      headers: mutationHeaders,
      body: JSON.stringify({
        apiFormat: "chat_completions",
        apiKey: "local-e2e-key",
        baseUrl: upstreamBaseUrl,
        enabled: true,
        failoverPriority: null,
        headers: {},
        model: "local-e2e-model",
        models: [{ id: "local-e2e-model" }],
        name: "Local E2E Channel",
        notes: "Temporary local channel switching test",
        queryParams: {},
        requestMaxRetries: 0,
        streamIdleTimeoutMs: 30_000,
      }),
    }),
  );
  channelId = createResult.channel?.id;
}
assert.equal(typeof channelId, "string");

const testResult = await responseJson(
  await fetch(`${baseUrl}/__backend/control/channels/${channelId}/test`, {
    method: "POST",
    headers: mutationHeaders,
    body: "{}",
  }),
);
assert.equal(testResult.status, "healthy");
assert.equal(testResult.modelCount, 1);

const activateResult = await responseJson(
  await fetch(`${baseUrl}/__backend/control/channels/${channelId}/activate`, {
    method: "POST",
    headers: mutationHeaders,
    body: "{}",
  }),
);
assert.equal(activateResult.ok, true);
assert.equal(activateResult.restarting, true);

await new Promise((resolve) => setTimeout(resolve, 1_000));
const activeState = await responseJson(
  await fetch(`${baseUrl}/__backend/control/state`, {
    headers: { cookie },
  }),
);
assert.deepEqual(activeState.active, { mode: "channel", profileId: channelId });
assert.equal(activeState.router?.running, true);

process.stdout.write(
  `${JSON.stringify(
    {
      active: activeState.active,
      channelId,
      channelTest: testResult,
      restarting: activateResult.restarting,
      routerRunning: activeState.router.running,
    },
    null,
    2,
  )}\n`,
);
