import assert from "node:assert/strict";
import fs from "node:fs/promises";
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { ChannelRouter } from "./channel-router";
import { ProfileStore } from "./profile-store";

async function listen(server: Server): Promise<number> {
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.removeListener("error", reject);
      resolve();
    });
  });
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("Test server did not expose a TCP port");
  }
  return address.port;
}

async function close(server: Server): Promise<void> {
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

async function readJson(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
}

function sendJson(
  response: ServerResponse,
  status: number,
  body: unknown,
): void {
  response.writeHead(status, { "content-type": "application/json" });
  response.end(JSON.stringify(body));
}

test("router retries, fails over, converts Chat responses, and opens its circuit", async () => {
  let primaryRequests = 0;
  const primary = createServer((_request, response) => {
    primaryRequests += 1;
    sendJson(response, 500, { error: "temporary failure" });
  });
  const chatRequests: Array<Record<string, unknown>> = [];
  const chat = createServer((request, response) => {
    void (async () => {
      assert.equal(request.url, "/v1/chat/completions");
      const body = (await readJson(request)) as Record<string, unknown>;
      chatRequests.push(body);
      const sequence = chatRequests.length;
      if (body.stream === true) {
        response.writeHead(200, {
          "content-type": "text/event-stream",
          "cache-control": "no-cache",
        });
        response.end(
          [
            `data: {"id":"chatcmpl-${sequence}","model":"backup-model","choices":[{"delta":{"content":"streamed"}}]}`,
            'data: {"choices":[],"usage":{"prompt_tokens":3,"completion_tokens":1,"total_tokens":4}}',
            "data: [DONE]",
            "",
            "",
          ].join("\n\n"),
        );
        return;
      }
      sendJson(response, 200, {
        id: `chatcmpl-${sequence}`,
        object: "chat.completion",
        created: 10 + sequence,
        model: "backup-model",
        choices: [
          {
            index: 0,
            finish_reason: "stop",
            message: {
              role: "assistant",
              content: `answer-${sequence}`,
            },
          },
        ],
        usage: {
          prompt_tokens: 4,
          completion_tokens: 2,
          total_tokens: 6,
        },
      });
    })().catch((error) => {
      sendJson(response, 500, {
        error: error instanceof Error ? error.message : String(error),
      });
    });
  });
  const primaryPort = await listen(primary);
  const chatPort = await listen(chat);
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "codex-router-"));
  let router: ChannelRouter | null = null;

  try {
    const store = await ProfileStore.create({
      dataDirectory: path.join(root, "data"),
      vaultSecret: "router-test-secret",
    });
    const active = await store.createChannel({
      apiKey: "primary-key",
      baseUrl: `http://127.0.0.1:${primaryPort}/v1`,
      model: "primary-model",
      name: "Primary",
      requestMaxRetries: 1,
    });
    const backup = await store.createChannel({
      apiFormat: "chat_completions",
      apiKey: "backup-key",
      baseUrl: `http://127.0.0.1:${chatPort}/v1`,
      failoverPriority: 1,
      model: "backup-model",
      name: "Backup",
    });
    await store.activate("channel", active.id);
    router = new ChannelRouter(store);
    await router.start(0);

    const request = async (input: string, previousResponseId?: string) => {
      const response = await fetch(`${router!.baseUrl}/responses`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${router!.internalApiKey}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          model: "primary-model",
          input,
          stream: false,
          ...(previousResponseId
            ? { previous_response_id: previousResponseId }
            : {}),
        }),
      });
      assert.equal(response.status, 200);
      return (await response.json()) as Record<string, unknown>;
    };

    const first = await request("first");
    assert.equal(first.id, "resp_1");
    assert.equal(
      (
        (first.output as Array<Record<string, unknown>>)[0]!.content as Array<
          Record<string, unknown>
        >
      )[0]!.text,
      "answer-1",
    );
    assert.equal(chatRequests[0]!.model, "backup-model");
    assert.equal(primaryRequests, 2);

    await request("second", String(first.id));
    const secondMessages = chatRequests[1]!.messages as Array<
      Record<string, unknown>
    >;
    assert.deepEqual(
      secondMessages.map((message) => [message.role, message.content]),
      [
        ["user", "first"],
        ["assistant", "answer-1"],
        ["user", "second"],
      ],
    );
    assert.equal(primaryRequests, 4);

    await request("third");
    assert.equal(
      primaryRequests,
      4,
      "open circuit should skip the unhealthy primary",
    );

    const streamResponse = await fetch(`${router.baseUrl}/responses`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${router.internalApiKey}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        model: "primary-model",
        input: "stream this",
        stream: true,
      }),
    });
    assert.equal(streamResponse.status, 200);
    const streamBody = await streamResponse.text();
    assert.match(streamBody, /event: response\.output_text\.delta/);
    assert.match(streamBody, /"delta":"streamed"/);
    assert.match(streamBody, /event: response\.completed/);
    assert.equal(
      (streamBody.match(/event: response\.completed/g) ?? []).length,
      1,
    );
    assert.equal(primaryRequests, 4);

    const state = router.publicState();
    assert.equal(state.health[active.id]?.circuit, "open");
    assert.equal(state.recentRequests.length, 4);
    assert.equal(state.recentRequests[0]?.channelName, backup.name);
    assert.equal(state.recentRequests[0]?.failedOverFrom, undefined);
    assert.equal(state.recentRequests[2]?.failedOverFrom, active.id);
  } finally {
    await router?.close();
    await Promise.all([close(primary), close(chat)]);
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("router reports sanitized upstream details for retryable failures", async () => {
  let receivedAuthorization = "";
  const upstream = createServer((request, response) => {
    assert.equal(request.url, "/v1/responses");
    receivedAuthorization = request.headers.authorization ?? "";
    sendJson(response, 500, {
      error: {
        code: "deployment_unavailable",
        message: "provider rejected sk-supersecret123456789",
        type: "upstream_error",
      },
    });
  });
  const upstreamPort = await listen(upstream);
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "codex-router-error-"));
  let router: ChannelRouter | null = null;

  try {
    const store = await ProfileStore.create({
      dataDirectory: path.join(root, "data"),
      vaultSecret: "router-error-test-secret",
    });
    const channel = await store.createChannel({
      apiKey: "third-party-key",
      baseUrl: `http://127.0.0.1:${upstreamPort}/v1`,
      model: "third-party-model",
      name: "Third Party",
      requestMaxRetries: 0,
    });
    await store.setRetryFailedChannelRequests(false);
    await store.activate("channel", channel.id);
    router = new ChannelRouter(store);
    await router.start(0);

    const response = await fetch(`${router.baseUrl}/responses`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${router.internalApiKey}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        input: "hello",
        model: "ignored-client-model",
        stream: false,
      }),
    });
    assert.equal(response.status, 502);
    const body = (await response.json()) as { error: string };
    assert.match(body.error, /Channel "Third Party"/);
    assert.match(body.error, /\/v1\/responses/);
    assert.match(body.error, /HTTP 500/);
    assert.match(body.error, /deployment_unavailable/);
    assert.match(body.error, /sk-\[redacted\]/);
    assert.doesNotMatch(body.error, /supersecret/);
    assert.equal(receivedAuthorization, "Bearer third-party-key");

    const state = router.publicState();
    assert.match(
      state.health[channel.id]?.lastError ?? "",
      /deployment_unavailable/,
    );
  } finally {
    await router?.close();
    await close(upstream);
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("router retries all retryable channel failures until one succeeds", async () => {
  let upstreamRequests = 0;
  const upstream = createServer((request, response) => {
    assert.equal(request.url, "/v1/responses");
    upstreamRequests += 1;
    if (upstreamRequests < 3) {
      sendJson(response, 500, {
        error: { message: "temporary provider failure" },
      });
      return;
    }
    sendJson(response, 200, {
      id: "resp_recovered",
      object: "response",
      output: [],
    });
  });
  const upstreamPort = await listen(upstream);
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "codex-router-retry-"));
  let router: ChannelRouter | null = null;

  try {
    const store = await ProfileStore.create({
      dataDirectory: path.join(root, "data"),
      vaultSecret: "router-retry-test-secret",
    });
    const channel = await store.createChannel({
      apiKey: "third-party-key",
      baseUrl: `http://127.0.0.1:${upstreamPort}/v1`,
      model: "third-party-model",
      name: "Recovering channel",
      requestMaxRetries: 0,
    });
    assert.equal(store.shouldRetryFailedChannelRequests(), true);
    await store.activate("channel", channel.id);
    router = new ChannelRouter(store);
    await router.start(0);

    const response = await fetch(`${router.baseUrl}/responses`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${router.internalApiKey}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        input: "retry until available",
        model: "ignored-client-model",
        stream: false,
      }),
    });
    assert.equal(response.status, 200);
    assert.equal(
      ((await response.json()) as { id: string }).id,
      "resp_recovered",
    );
    assert.equal(upstreamRequests, 3);
  } finally {
    await router?.close();
    await close(upstream);
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("router stops infinite retries when the client aborts", async () => {
  let upstreamRequests = 0;
  const upstream = createServer((_request, response) => {
    upstreamRequests += 1;
    sendJson(response, 500, {
      error: { message: "provider remains unavailable" },
    });
  });
  const upstreamPort = await listen(upstream);
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "codex-router-abort-"));
  let router: ChannelRouter | null = null;

  try {
    const store = await ProfileStore.create({
      dataDirectory: path.join(root, "data"),
      vaultSecret: "router-abort-test-secret",
    });
    const channel = await store.createChannel({
      apiKey: "third-party-key",
      baseUrl: `http://127.0.0.1:${upstreamPort}/v1`,
      model: "third-party-model",
      name: "Unavailable channel",
      requestMaxRetries: 0,
    });
    await store.activate("channel", channel.id);
    router = new ChannelRouter(store);
    await router.start(0);

    const controller = new AbortController();
    const pending = fetch(`${router.baseUrl}/responses`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${router.internalApiKey}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        input: "stop this request",
        model: "ignored-client-model",
        stream: false,
      }),
      signal: controller.signal,
    });
    while (upstreamRequests === 0) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    controller.abort();
    await assert.rejects(pending, /abort/i);
    const requestsAtAbort = upstreamRequests;
    await new Promise((resolve) => setTimeout(resolve, 700));
    assert.equal(upstreamRequests, requestsAtAbort);
  } finally {
    await router?.close();
    await close(upstream);
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("router returns the pending failure after infinite retry is disabled", async () => {
  let upstreamRequests = 0;
  const upstream = createServer((_request, response) => {
    upstreamRequests += 1;
    sendJson(response, 500, {
      error: { message: "provider remains unavailable" },
    });
  });
  const upstreamPort = await listen(upstream);
  const root = await fs.mkdtemp(
    path.join(os.tmpdir(), "codex-router-disable-"),
  );
  let router: ChannelRouter | null = null;

  try {
    const store = await ProfileStore.create({
      dataDirectory: path.join(root, "data"),
      vaultSecret: "router-disable-test-secret",
    });
    const channel = await store.createChannel({
      apiKey: "third-party-key",
      baseUrl: `http://127.0.0.1:${upstreamPort}/v1`,
      model: "third-party-model",
      name: "Unavailable channel",
      requestMaxRetries: 0,
    });
    await store.activate("channel", channel.id);
    router = new ChannelRouter(store);
    await router.start(0);

    const pending = fetch(`${router.baseUrl}/responses`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${router.internalApiKey}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        input: "disable retries",
        model: "ignored-client-model",
        stream: false,
      }),
    });
    while (upstreamRequests === 0) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    await store.setRetryFailedChannelRequests(false);
    const response = await pending;
    assert.equal(response.status, 502);
    assert.equal(upstreamRequests, 1);
  } finally {
    await router?.close();
    await close(upstream);
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("router supports Anthropic Messages authentication, models, history, and SSE", async () => {
  const messagesRequests: Array<Record<string, unknown>> = [];
  let modelsRequests = 0;
  const anthropic = createServer((request, response) => {
    void (async () => {
      assert.equal(request.headers["x-api-key"], "anthropic-secret");
      assert.equal(request.headers["anthropic-version"], "2023-06-01");
      assert.equal(request.headers.authorization, undefined);
      if (request.method === "GET") {
        assert.equal(request.url, "/v1/models");
        modelsRequests += 1;
        sendJson(response, 200, {
          data: [
            {
              id: "claude-test",
              type: "model",
              display_name: "Claude Test",
            },
          ],
        });
        return;
      }

      assert.equal(request.url, "/v1/messages");
      const body = (await readJson(request)) as Record<string, unknown>;
      messagesRequests.push(body);
      if (body.stream === true) {
        response.writeHead(200, {
          "content-type": "text/event-stream",
          "cache-control": "no-cache",
        });
        response.end(
          [
            'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_stream","model":"claude-test","usage":{"input_tokens":3,"output_tokens":0}}}',
            'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}',
            'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"streamed"}}',
            'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}',
            'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":1}}',
            'event: message_stop\ndata: {"type":"message_stop"}',
            "",
            "",
          ].join("\n\n"),
        );
        return;
      }
      const sequence = messagesRequests.length;
      sendJson(response, 200, {
        id: `msg_${sequence}`,
        type: "message",
        role: "assistant",
        model: "claude-test",
        stop_reason: "end_turn",
        content: [{ type: "text", text: `answer-${sequence}` }],
        usage: { input_tokens: 4, output_tokens: 2 },
      });
    })().catch((error) => {
      sendJson(response, 500, {
        error: error instanceof Error ? error.message : String(error),
      });
    });
  });
  const anthropicPort = await listen(anthropic);
  const root = await fs.mkdtemp(
    path.join(os.tmpdir(), "codex-anthropic-router-"),
  );
  let router: ChannelRouter | null = null;

  try {
    const store = await ProfileStore.create({
      dataDirectory: path.join(root, "data"),
      vaultSecret: "anthropic-router-test-secret",
    });
    const channel = await store.createChannel({
      apiFormat: "anthropic_messages",
      apiKey: "anthropic-secret",
      baseUrl: `http://127.0.0.1:${anthropicPort}/v1`,
      model: "claude-test",
      name: "Anthropic",
    });
    await store.activate("channel", channel.id);
    router = new ChannelRouter(store);
    await router.start(0);

    const models = await router.discoverModels(channel.id);
    assert.deepEqual(models.models, [
      { id: "claude-test", displayName: "Claude Test" },
    ]);
    assert.ok(models.latencyMs >= 0);
    assert.equal(modelsRequests, 1);

    const request = async (input: string, previousResponseId?: string) => {
      const response = await fetch(`${router!.baseUrl}/responses`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${router!.internalApiKey}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          model: "ignored-client-model",
          instructions: "Be concise",
          input,
          stream: false,
          ...(previousResponseId
            ? { previous_response_id: previousResponseId }
            : {}),
        }),
      });
      assert.equal(response.status, 200);
      return (await response.json()) as Record<string, unknown>;
    };

    const first = await request("first");
    assert.equal(first.id, "resp_1");
    assert.equal(messagesRequests[0]!.model, "claude-test");
    assert.equal(messagesRequests[0]!.system, "Be concise");
    assert.equal(messagesRequests[0]!.max_tokens, 8192);

    await request("second", String(first.id));
    const secondMessages = messagesRequests[1]!.messages as Array<
      Record<string, unknown>
    >;
    assert.deepEqual(secondMessages, [
      {
        role: "user",
        content: [{ type: "text", text: "first" }],
      },
      {
        role: "assistant",
        content: [{ type: "text", text: "answer-1" }],
      },
      {
        role: "user",
        content: [{ type: "text", text: "second" }],
      },
    ]);

    const streamResponse = await fetch(`${router.baseUrl}/responses`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${router.internalApiKey}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        model: "ignored-client-model",
        input: "stream this",
        stream: true,
      }),
    });
    assert.equal(streamResponse.status, 200);
    const streamBody = await streamResponse.text();
    assert.match(streamBody, /event: response\.output_text\.delta/);
    assert.match(streamBody, /"delta":"streamed"/);
    assert.match(streamBody, /event: response\.completed/);
  } finally {
    await router?.close();
    await close(anthropic);
    await fs.rm(root, { recursive: true, force: true });
  }
});
