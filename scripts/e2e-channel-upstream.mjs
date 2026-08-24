#!/usr/bin/env node

import { appendFile } from "node:fs/promises";
import { createServer } from "node:http";

const host = "127.0.0.1";
const port = Number.parseInt(process.env.WEBCODEX_E2E_UPSTREAM_PORT || "18315", 10);
const logPath = process.env.WEBCODEX_E2E_UPSTREAM_LOG || "";
const expectedAuthorization = "Bearer local-e2e-key";

if (!Number.isInteger(port) || port < 1 || port > 65535) {
  throw new Error("WEBCODEX_E2E_UPSTREAM_PORT must be a valid TCP port");
}

async function readJson(request) {
  const chunks = [];
  for await (const chunk of request) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

async function log(entry) {
  if (!logPath) return;
  await appendFile(
    logPath,
    `${JSON.stringify({ at: new Date().toISOString(), ...entry })}\n`,
    "utf8",
  );
}

function sendJson(response, status, body) {
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
  });
  response.end(JSON.stringify(body));
}

const server = createServer((request, response) => {
  void (async () => {
    const url = new URL(request.url || "/", `http://${host}:${port}`);
    if (request.method === "GET" && url.pathname === "/health") {
      sendJson(response, 200, { ok: true });
      return;
    }
    if (request.method === "GET" && url.pathname === "/v1/models") {
      if (request.headers.authorization !== expectedAuthorization) {
        sendJson(response, 401, { error: { message: "invalid test key" } });
        return;
      }
      await log({ method: request.method, pathname: url.pathname });
      sendJson(response, 200, {
        object: "list",
        data: [{ id: "local-e2e-model", object: "model", owned_by: "webcodex-e2e" }],
      });
      return;
    }
    if (request.method !== "POST" || url.pathname !== "/v1/chat/completions") {
      sendJson(response, 404, { error: { message: "route not found" } });
      return;
    }
    if (request.headers.authorization !== expectedAuthorization) {
      sendJson(response, 401, { error: { message: "invalid test key" } });
      return;
    }

    const body = await readJson(request);
    await log({
      method: request.method,
      pathname: url.pathname,
      model: body.model,
      stream: body.stream === true,
      messageCount: Array.isArray(body.messages) ? body.messages.length : 0,
    });

    if (body.stream === true) {
      response.writeHead(200, {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache, no-store",
        connection: "keep-alive",
      });
      const events = [
        {
          id: "chatcmpl-webcodex-e2e",
          object: "chat.completion.chunk",
          created: Math.floor(Date.now() / 1000),
          model: "local-e2e-model",
          choices: [
            {
              index: 0,
              delta: { role: "assistant", content: "本地渠道切换测试成功" },
              finish_reason: null,
            },
          ],
        },
        {
          id: "chatcmpl-webcodex-e2e",
          object: "chat.completion.chunk",
          created: Math.floor(Date.now() / 1000),
          model: "local-e2e-model",
          choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
          usage: {
            prompt_tokens: 8,
            completion_tokens: 6,
            total_tokens: 14,
          },
        },
      ];
      for (const event of events) {
        response.write(`data: ${JSON.stringify(event)}\n\n`);
      }
      response.end("data: [DONE]\n\n");
      return;
    }

    sendJson(response, 200, {
      id: "chatcmpl-webcodex-e2e",
      object: "chat.completion",
      created: Math.floor(Date.now() / 1000),
      model: "local-e2e-model",
      choices: [
        {
          index: 0,
          finish_reason: "stop",
          message: { role: "assistant", content: "本地渠道切换测试成功" },
        },
      ],
      usage: { prompt_tokens: 8, completion_tokens: 6, total_tokens: 14 },
    });
  })().catch(async (error) => {
    await log({ error: error instanceof Error ? error.message : String(error) });
    if (!response.headersSent) {
      sendJson(response, 500, {
        error: { message: error instanceof Error ? error.message : String(error) },
      });
    } else {
      response.destroy(error instanceof Error ? error : undefined);
    }
  });
});

server.listen(port, host, () => {
  console.log(`[e2e-upstream] listening at http://${host}:${port}/v1`);
});

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.once(signal, () => {
    server.close(() => process.exit(0));
  });
}
