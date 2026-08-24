import assert from "node:assert/strict";
import { once } from "node:events";
import test from "node:test";
import {
  ChatToResponsesSseTransform,
  chatResponseToResponses,
  responsesRequestToChat,
} from "./channel-protocol";

test("converts Responses messages and tools to Chat Completions", () => {
  const converted = responsesRequestToChat({
    model: "deepseek-chat",
    instructions: "Be precise",
    input: [
      {
        type: "message",
        role: "user",
        content: [{ type: "input_text", text: "hello" }],
      },
      {
        type: "function_call_output",
        call_id: "call_1",
        output: "ok",
      },
    ],
    tools: [
      {
        type: "function",
        name: "lookup",
        description: "Lookup",
        parameters: { type: "object" },
      },
    ],
    reasoning: { effort: "high" },
    max_output_tokens: 123,
    stream: true,
  });

  assert.deepEqual(converted.body.messages, [
    { role: "system", content: "Be precise" },
    { role: "user", content: "hello" },
    { role: "tool", tool_call_id: "call_1", content: "ok" },
  ]);
  assert.equal(converted.body.reasoning_effort, "high");
  assert.equal(converted.body.max_completion_tokens, 123);
  assert.deepEqual(converted.body.stream_options, { include_usage: true });
  assert.equal(
    (
      (converted.body.tools as Array<Record<string, unknown>>)[0]!
        .function as Record<string, unknown>
    ).name,
    "lookup",
  );
});

test("converts Chat Completions output and usage to a Responses object", () => {
  const converted = chatResponseToResponses({
    id: "chatcmpl-123",
    created: 10,
    model: "test-model",
    choices: [
      {
        message: {
          role: "assistant",
          content: "done",
          tool_calls: [
            {
              id: "call_1",
              type: "function",
              function: { name: "lookup", arguments: '{"q":"x"}' },
            },
          ],
        },
      },
    ],
    usage: {
      prompt_tokens: 4,
      completion_tokens: 6,
      total_tokens: 10,
      prompt_tokens_details: { cached_tokens: 2 },
      completion_tokens_details: { reasoning_tokens: 3 },
    },
  });

  assert.equal(converted.response.id, "resp_123");
  assert.equal(converted.response.status, "completed");
  assert.equal(
    (converted.response.usage as Record<string, unknown>).total_tokens,
    10,
  );
  assert.equal(
    (converted.response.output as Array<Record<string, unknown>>)[1]!.type,
    "function_call",
  );
});

test("converts streamed Chat text and tool calls to Responses SSE", async () => {
  const transform = new ChatToResponsesSseTransform();
  let output = "";
  transform.on("data", (chunk) => {
    output += String(chunk);
  });
  transform.write(
    'data: {"model":"m","choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","function":{"name":"look","arguments":"{\\"q\\":"}}]}}]}\n\n',
  );
  transform.write(
    'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"name":"up","arguments":"\\"x\\"}"}}]}}]}\n\n',
  );
  transform.write('data: {"choices":[{"delta":{"content":"hi"}}]}\n\n');
  transform.end("data: [DONE]\n\n");
  await once(transform, "end");

  assert.match(output, /response\.output_text\.delta/);
  assert.match(output, /response\.function_call_arguments\.done/);
  assert.match(output, /\\"q\\":\\"x\\"/);
  assert.match(output, /"name":"lookup"/);
  assert.match(output, /"output_index":0,"item":\{"type":"function_call"/);
  assert.match(output, /"output_index":1,"item":\{"type":"message"/);
  assert.match(output, /response\.completed/);
});
