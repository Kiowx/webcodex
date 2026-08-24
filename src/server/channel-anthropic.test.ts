import assert from "node:assert/strict";
import { once } from "node:events";
import test from "node:test";
import {
  AnthropicToResponsesSseTransform,
  anthropicResponseToResponses,
  responsesRequestToAnthropic,
} from "./channel-anthropic";

test("converts Responses messages, tools, and tool results to Anthropic Messages", () => {
  const converted = responsesRequestToAnthropic({
    model: "claude-test",
    instructions: "Be precise",
    input: [
      {
        type: "message",
        role: "user",
        content: [{ type: "input_text", text: "lookup this" }],
      },
      {
        type: "function_call",
        call_id: "call_1",
        name: "lookup",
        arguments: '{"q":"x"}',
      },
      {
        type: "function_call_output",
        call_id: "call_1",
        output: "found",
      },
    ],
    tools: [
      {
        type: "function",
        name: "lookup",
        description: "Lookup a value",
        parameters: {
          type: "object",
          properties: { q: { type: "string" } },
          required: ["q"],
        },
        strict: true,
      },
    ],
    tool_choice: { type: "function", name: "lookup" },
    parallel_tool_calls: false,
    max_output_tokens: 321,
    stream: true,
  });

  assert.equal(converted.body.model, "claude-test");
  assert.equal(converted.body.system, "Be precise");
  assert.equal(converted.body.max_tokens, 321);
  assert.equal(converted.body.stream, true);
  assert.deepEqual(converted.body.tool_choice, {
    type: "tool",
    name: "lookup",
    disable_parallel_tool_use: true,
  });
  assert.deepEqual(converted.body.messages, [
    {
      role: "user",
      content: [{ type: "text", text: "lookup this" }],
    },
    {
      role: "assistant",
      content: [
        {
          type: "tool_use",
          id: "call_1",
          name: "lookup",
          input: { q: "x" },
        },
      ],
    },
    {
      role: "user",
      content: [
        {
          type: "tool_result",
          tool_use_id: "call_1",
          content: "found",
        },
      ],
    },
  ]);
  assert.deepEqual(converted.body.tools, [
    {
      name: "lookup",
      description: "Lookup a value",
      input_schema: {
        type: "object",
        properties: { q: { type: "string" } },
        required: ["q"],
      },
      strict: true,
    },
  ]);
});

test("converts Anthropic text, tool use, stop reason, and usage to Responses", () => {
  const converted = anthropicResponseToResponses({
    id: "msg_123",
    model: "claude-test",
    stop_reason: "max_tokens",
    content: [
      { type: "text", text: "working" },
      {
        type: "tool_use",
        id: "toolu_1",
        name: "lookup",
        input: { q: "x" },
      },
    ],
    usage: {
      input_tokens: 7,
      cache_creation_input_tokens: 2,
      cache_read_input_tokens: 3,
      output_tokens: 5,
    },
  });

  assert.equal(converted.response.id, "resp_123");
  assert.equal(converted.response.status, "incomplete");
  assert.deepEqual(converted.response.incomplete_details, {
    reason: "max_output_tokens",
  });
  assert.equal(
    (converted.response.usage as Record<string, unknown>).total_tokens,
    17,
  );
  assert.deepEqual(
    (converted.response.output as Array<Record<string, unknown>>)[1],
    {
      type: "function_call",
      id: "fc_toolu_1",
      call_id: "toolu_1",
      name: "lookup",
      arguments: '{"q":"x"}',
      status: "completed",
    },
  );
  assert.equal(converted.transcriptMessage.content, "working");
});

test("converts Anthropic streamed text and partial tool JSON to Responses SSE", async () => {
  let completedId = "";
  let completedMessage: Record<string, unknown> | undefined;
  const transform = new AnthropicToResponsesSseTransform({
    onComplete: (responseId, message) => {
      completedId = responseId;
      completedMessage = message;
    },
  });
  let output = "";
  transform.on("data", (chunk) => {
    output += String(chunk);
  });
  for (const event of [
    {
      type: "message_start",
      message: {
        id: "msg_stream",
        model: "claude-test",
        usage: { input_tokens: 4, output_tokens: 0 },
      },
    },
    {
      type: "content_block_start",
      index: 0,
      content_block: { type: "text", text: "" },
    },
    {
      type: "content_block_delta",
      index: 0,
      delta: { type: "text_delta", text: "hello" },
    },
    { type: "content_block_stop", index: 0 },
    {
      type: "content_block_start",
      index: 1,
      content_block: {
        type: "tool_use",
        id: "toolu_stream",
        name: "lookup",
        input: {},
      },
    },
    {
      type: "content_block_delta",
      index: 1,
      delta: { type: "input_json_delta", partial_json: '{"q":' },
    },
    {
      type: "content_block_delta",
      index: 1,
      delta: { type: "input_json_delta", partial_json: '"x"}' },
    },
    { type: "content_block_stop", index: 1 },
    {
      type: "message_delta",
      delta: { stop_reason: "tool_use" },
      usage: { output_tokens: 6 },
    },
    { type: "message_stop" },
  ]) {
    transform.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
  }
  transform.end();
  await once(transform, "end");

  assert.match(output, /event: response\.output_text\.delta/);
  assert.match(output, /"delta":"hello"/);
  assert.match(output, /event: response\.function_call_arguments\.done/);
  assert.match(output, /\\"q\\":\\"x\\"/);
  assert.match(output, /event: response\.completed/);
  assert.equal((output.match(/event: response\.completed/g) ?? []).length, 1);
  assert.equal(completedId, "resp_stream");
  assert.deepEqual(completedMessage, {
    role: "assistant",
    content: "hello",
    tool_calls: [
      {
        id: "toolu_stream",
        type: "function",
        function: { name: "lookup", arguments: '{"q":"x"}' },
      },
    ],
  });
});

test("turns Anthropic stream errors into a Responses failure event", async () => {
  let errorMessage = "";
  const transform = new AnthropicToResponsesSseTransform({
    onError: (message) => {
      errorMessage = message;
    },
  });
  let output = "";
  transform.on("data", (chunk) => {
    output += String(chunk);
  });
  transform.end(
    'event: error\ndata: {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}\n\n',
  );
  await once(transform, "end");

  assert.equal(errorMessage, "Overloaded");
  assert.match(output, /event: response\.failed/);
  assert.match(output, /"code":"anthropic_stream_error"/);
  assert.doesNotMatch(output, /event: response\.completed/);
});
