import { randomUUID } from "node:crypto";
import { Transform, type TransformCallback } from "node:stream";
import {
  responsesRequestToChat,
  type ChatTranscript,
  type ResponsesConversionContext,
} from "./channel-protocol";

type JsonRecord = Record<string, unknown>;

export type ConvertedAnthropicRequest = {
  body: JsonRecord;
  transcript: ChatTranscript;
};

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function plainText(value: unknown): string {
  if (typeof value === "string") return value;
  if (!Array.isArray(value)) return "";
  return value
    .flatMap((part): string[] => {
      if (!isRecord(part) || part.type !== "text") return [];
      return typeof part.text === "string" ? [part.text] : [];
    })
    .join("");
}

function anthropicImageBlock(url: string): JsonRecord | null {
  const dataMatch = /^data:([^;,]+);base64,(.+)$/s.exec(url);
  if (dataMatch) {
    return {
      type: "image",
      source: {
        type: "base64",
        media_type: dataMatch[1],
        data: dataMatch[2],
      },
    };
  }
  if (/^https?:\/\//i.test(url)) {
    return {
      type: "image",
      source: { type: "url", url },
    };
  }
  return null;
}

function contentBlocks(value: unknown): JsonRecord[] {
  if (typeof value === "string") {
    return value ? [{ type: "text", text: value }] : [];
  }
  if (!Array.isArray(value)) return [];
  const blocks: JsonRecord[] = [];
  for (const part of value) {
    if (!isRecord(part)) continue;
    if (part.type === "text" && typeof part.text === "string") {
      blocks.push({ type: "text", text: part.text });
      continue;
    }
    if (part.type === "image_url") {
      const image = isRecord(part.image_url) ? part.image_url : {};
      if (typeof image.url === "string") {
        const block = anthropicImageBlock(image.url);
        if (block) blocks.push(block);
      }
    }
  }
  return blocks;
}

function parsedToolInput(value: unknown): JsonRecord {
  if (typeof value !== "string") return {};
  try {
    const parsed = JSON.parse(value) as unknown;
    return isRecord(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function assistantToolBlocks(value: unknown): JsonRecord[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((call): JsonRecord[] => {
    if (!isRecord(call)) return [];
    const fn = isRecord(call.function) ? call.function : {};
    return [
      {
        type: "tool_use",
        id: typeof call.id === "string" ? call.id : `toolu_${randomUUID()}`,
        name: typeof fn.name === "string" ? fn.name : "unknown_function",
        input: parsedToolInput(fn.arguments),
      },
    ];
  });
}

function appendMessage(
  messages: JsonRecord[],
  role: "user" | "assistant",
  blocks: JsonRecord[],
): void {
  if (blocks.length === 0) return;
  const last = messages.at(-1);
  if (last?.role === role && Array.isArray(last.content)) {
    (last.content as JsonRecord[]).push(...blocks);
    return;
  }
  messages.push({ role, content: blocks });
}

function appendToolResult(messages: JsonRecord[], block: JsonRecord): void {
  const last = messages.at(-1);
  if (last?.role === "user" && Array.isArray(last.content)) {
    const content = last.content as JsonRecord[];
    const firstNonTool = content.findIndex(
      (item) => item.type !== "tool_result",
    );
    content.splice(firstNonTool < 0 ? content.length : firstNonTool, 0, block);
    return;
  }
  messages.push({ role: "user", content: [block] });
}

function anthropicMessages(chatMessages: unknown): {
  messages: JsonRecord[];
  system: string;
} {
  const messages: JsonRecord[] = [];
  const system: string[] = [];
  if (!Array.isArray(chatMessages)) return { messages, system: "" };

  for (const message of chatMessages) {
    if (!isRecord(message)) continue;
    const role = typeof message.role === "string" ? message.role : "user";
    if (role === "system" || role === "developer") {
      const text = plainText(message.content);
      if (text && !system.includes(text)) system.push(text);
      continue;
    }
    if (role === "tool") {
      appendToolResult(messages, {
        type: "tool_result",
        tool_use_id:
          typeof message.tool_call_id === "string"
            ? message.tool_call_id
            : "unknown_call",
        content:
          typeof message.content === "string"
            ? message.content
            : JSON.stringify(message.content ?? ""),
      });
      continue;
    }
    const resolvedRole = role === "assistant" ? "assistant" : "user";
    const blocks = contentBlocks(message.content);
    if (resolvedRole === "assistant") {
      blocks.push(...assistantToolBlocks(message.tool_calls));
    }
    appendMessage(messages, resolvedRole, blocks);
  }
  return { messages, system: system.join("\n\n") };
}

function anthropicTools(chatTools: unknown): JsonRecord[] | undefined {
  if (!Array.isArray(chatTools)) return undefined;
  const tools = chatTools.flatMap((tool): JsonRecord[] => {
    if (!isRecord(tool)) return [];
    const fn = isRecord(tool.function) ? tool.function : {};
    if (typeof fn.name !== "string") return [];
    return [
      {
        name: fn.name,
        ...(typeof fn.description === "string"
          ? { description: fn.description }
          : {}),
        input_schema: isRecord(fn.parameters)
          ? fn.parameters
          : { type: "object", properties: {} },
        ...(typeof fn.strict === "boolean" ? { strict: fn.strict } : {}),
      },
    ];
  });
  return tools.length > 0 ? tools : undefined;
}

function anthropicToolChoice(value: unknown): unknown {
  if (value === "required") return { type: "any" };
  if (value === "auto" || value === "none") return { type: value };
  if (isRecord(value) && value.type === "function") {
    const fn = isRecord(value.function) ? value.function : {};
    if (typeof fn.name === "string") {
      return { type: "tool", name: fn.name };
    }
  }
  return undefined;
}

export function responsesRequestToAnthropic(
  request: unknown,
  context: ResponsesConversionContext = {},
): ConvertedAnthropicRequest {
  const converted = responsesRequestToChat(request, context);
  const { messages, system } = anthropicMessages(converted.body.messages);
  const tools = anthropicTools(converted.body.tools);
  let toolChoice = anthropicToolChoice(converted.body.tool_choice);
  if (tools && converted.body.parallel_tool_calls === false) {
    toolChoice = {
      ...(isRecord(toolChoice) ? toolChoice : { type: "auto" }),
      disable_parallel_tool_use: true,
    };
  }
  const maxTokens =
    typeof converted.body.max_completion_tokens === "number" &&
    Number.isFinite(converted.body.max_completion_tokens)
      ? Math.max(1, Math.floor(converted.body.max_completion_tokens))
      : 8_192;
  const body: JsonRecord = {
    model: converted.body.model,
    max_tokens: maxTokens,
    messages,
    stream: converted.body.stream === true,
  };
  if (system) body.system = system;
  if (tools) body.tools = tools;
  if (toolChoice) body.tool_choice = toolChoice;
  if (converted.body.temperature !== undefined) {
    body.temperature = converted.body.temperature;
  }
  if (converted.body.top_p !== undefined) {
    body.top_p = converted.body.top_p;
  }
  return { body, transcript: converted.transcript };
}

function responseId(value: unknown): string {
  if (typeof value === "string" && value) {
    return value.startsWith("msg_")
      ? `resp_${value.slice("msg_".length)}`
      : value.startsWith("resp_")
        ? value
        : `resp_${value}`;
  }
  return `resp_${randomUUID()}`;
}

function usageFromAnthropic(value: unknown): JsonRecord | null {
  if (!isRecord(value)) return null;
  const uncached =
    typeof value.input_tokens === "number" ? value.input_tokens : 0;
  const cacheCreation =
    typeof value.cache_creation_input_tokens === "number"
      ? value.cache_creation_input_tokens
      : 0;
  const cacheRead =
    typeof value.cache_read_input_tokens === "number"
      ? value.cache_read_input_tokens
      : 0;
  const output =
    typeof value.output_tokens === "number" ? value.output_tokens : 0;
  const input = uncached + cacheCreation + cacheRead;
  return {
    input_tokens: input,
    input_tokens_details: { cached_tokens: cacheRead },
    output_tokens: output,
    output_tokens_details: { reasoning_tokens: 0 },
    total_tokens: input + output,
  };
}

export function anthropicResponseToResponses(response: unknown): {
  response: JsonRecord;
  transcriptMessage: JsonRecord;
} {
  if (!isRecord(response)) {
    throw new Error("Anthropic Messages response must be a JSON object");
  }
  const content = Array.isArray(response.content) ? response.content : [];
  const textParts: JsonRecord[] = [];
  const output: JsonRecord[] = [];
  const transcriptToolCalls: JsonRecord[] = [];
  for (const block of content) {
    if (!isRecord(block)) continue;
    if (block.type === "text" && typeof block.text === "string") {
      textParts.push({
        type: "output_text",
        text: block.text,
        annotations: [],
      });
      continue;
    }
    if (
      block.type === "tool_use" &&
      typeof block.id === "string" &&
      typeof block.name === "string"
    ) {
      const argumentsJson = JSON.stringify(
        isRecord(block.input) ? block.input : {},
      );
      output.push({
        type: "function_call",
        id: `fc_${block.id}`,
        call_id: block.id,
        name: block.name,
        arguments: argumentsJson,
        status: "completed",
      });
      transcriptToolCalls.push({
        id: block.id,
        type: "function",
        function: { name: block.name, arguments: argumentsJson },
      });
    }
  }
  if (textParts.length > 0) {
    output.unshift({
      type: "message",
      id: `msg_${randomUUID()}`,
      role: "assistant",
      status: "completed",
      content: textParts,
    });
  }
  const incomplete = response.stop_reason === "max_tokens";
  const usage = usageFromAnthropic(response.usage);
  return {
    response: {
      id: responseId(response.id),
      object: "response",
      created_at: Math.floor(Date.now() / 1_000),
      status: incomplete ? "incomplete" : "completed",
      model: response.model,
      output,
      ...(incomplete
        ? { incomplete_details: { reason: "max_output_tokens" } }
        : {}),
      ...(usage ? { usage } : {}),
    },
    transcriptMessage: {
      role: "assistant",
      content:
        textParts.length > 0
          ? textParts.map((part) => String(part.text ?? "")).join("")
          : null,
      ...(transcriptToolCalls.length > 0
        ? { tool_calls: transcriptToolCalls }
        : {}),
    },
  };
}

function sseEvent(type: string, payload: JsonRecord): string {
  return `event: ${type}\ndata: ${JSON.stringify({ type, ...payload })}\n\n`;
}

type TextStreamBlock = {
  done: boolean;
  itemId: string;
  kind: "text";
  outputIndex: number;
  text: string;
};

type ToolStreamBlock = {
  arguments: string;
  callId: string;
  done: boolean;
  itemId: string;
  kind: "tool";
  name: string;
  outputIndex: number;
};

type AnthropicStreamBlock = TextStreamBlock | ToolStreamBlock;

export class AnthropicToResponsesSseTransform extends Transform {
  private buffer = "";
  private created = false;
  private finished = false;
  private responseId = `resp_${randomUUID()}`;
  private model: unknown;
  private nextOutputIndex = 0;
  private stopReason: unknown;
  private readonly blocks = new Map<number, AnthropicStreamBlock>();
  private usage: JsonRecord = {};
  private readonly onComplete?: (
    responseId: string,
    transcriptMessage: JsonRecord,
  ) => void;
  private readonly onError?: (message: string) => void;

  constructor(
    options: {
      onComplete?: (responseId: string, transcriptMessage: JsonRecord) => void;
      onError?: (message: string) => void;
    } = {},
  ) {
    super();
    this.onComplete = options.onComplete;
    this.onError = options.onError;
  }

  private mergeUsage(value: unknown): void {
    if (!isRecord(value)) return;
    for (const name of [
      "input_tokens",
      "output_tokens",
      "cache_creation_input_tokens",
      "cache_read_input_tokens",
    ]) {
      if (typeof value[name] === "number") this.usage[name] = value[name];
    }
  }

  private emitCreated(): void {
    if (this.created) return;
    this.created = true;
    this.push(
      sseEvent("response.created", {
        response: {
          id: this.responseId,
          object: "response",
          created_at: Math.floor(Date.now() / 1_000),
          status: "in_progress",
          model: this.model,
          output: [],
        },
      }),
    );
  }

  private startBlock(index: number, contentBlock: JsonRecord): void {
    this.emitCreated();
    if (contentBlock.type === "text") {
      const block: TextStreamBlock = {
        done: false,
        itemId: `msg_${randomUUID()}`,
        kind: "text",
        outputIndex: this.nextOutputIndex,
        text: typeof contentBlock.text === "string" ? contentBlock.text : "",
      };
      this.nextOutputIndex += 1;
      this.blocks.set(index, block);
      this.push(
        sseEvent("response.output_item.added", {
          output_index: block.outputIndex,
          item: {
            type: "message",
            id: block.itemId,
            role: "assistant",
            status: "in_progress",
            content: [],
          },
        }),
      );
      this.push(
        sseEvent("response.content_part.added", {
          item_id: block.itemId,
          output_index: block.outputIndex,
          content_index: 0,
          part: { type: "output_text", text: "", annotations: [] },
        }),
      );
      if (block.text) this.emitTextDelta(block, block.text, false);
      return;
    }
    if (
      contentBlock.type === "tool_use" &&
      typeof contentBlock.id === "string"
    ) {
      const initialArguments =
        isRecord(contentBlock.input) &&
        Object.keys(contentBlock.input).length > 0
          ? JSON.stringify(contentBlock.input)
          : "";
      const block: ToolStreamBlock = {
        arguments: "",
        callId: contentBlock.id,
        done: false,
        itemId: `fc_${contentBlock.id}`,
        kind: "tool",
        name:
          typeof contentBlock.name === "string"
            ? contentBlock.name
            : "unknown_function",
        outputIndex: this.nextOutputIndex,
      };
      this.nextOutputIndex += 1;
      this.blocks.set(index, block);
      this.push(
        sseEvent("response.output_item.added", {
          output_index: block.outputIndex,
          item: {
            type: "function_call",
            id: block.itemId,
            call_id: block.callId,
            name: block.name,
            arguments: "",
            status: "in_progress",
          },
        }),
      );
      if (initialArguments) {
        this.emitArgumentsDelta(block, initialArguments);
      }
    }
  }

  private emitTextDelta(
    block: TextStreamBlock,
    delta: string,
    append = true,
  ): void {
    if (append) block.text += delta;
    this.push(
      sseEvent("response.output_text.delta", {
        item_id: block.itemId,
        output_index: block.outputIndex,
        content_index: 0,
        delta,
      }),
    );
  }

  private emitArgumentsDelta(block: ToolStreamBlock, delta: string): void {
    block.arguments += delta;
    this.push(
      sseEvent("response.function_call_arguments.delta", {
        item_id: block.itemId,
        output_index: block.outputIndex,
        delta,
      }),
    );
  }

  private finishBlock(block: AnthropicStreamBlock): JsonRecord {
    if (block.kind === "text") {
      const item = {
        type: "message",
        id: block.itemId,
        role: "assistant",
        status: "completed",
        content: [{ type: "output_text", text: block.text, annotations: [] }],
      };
      if (!block.done) {
        block.done = true;
        this.push(
          sseEvent("response.output_text.done", {
            item_id: block.itemId,
            output_index: block.outputIndex,
            content_index: 0,
            text: block.text,
          }),
        );
        this.push(
          sseEvent("response.content_part.done", {
            item_id: block.itemId,
            output_index: block.outputIndex,
            content_index: 0,
            part: item.content[0]!,
          }),
        );
        this.push(
          sseEvent("response.output_item.done", {
            output_index: block.outputIndex,
            item,
          }),
        );
      }
      return item;
    }
    const item = {
      type: "function_call",
      id: block.itemId,
      call_id: block.callId,
      name: block.name,
      arguments: block.arguments || "{}",
      status: "completed",
    };
    if (!block.done) {
      block.done = true;
      this.push(
        sseEvent("response.function_call_arguments.done", {
          item_id: block.itemId,
          output_index: block.outputIndex,
          arguments: item.arguments,
        }),
      );
      this.push(
        sseEvent("response.output_item.done", {
          output_index: block.outputIndex,
          item,
        }),
      );
    }
    return item;
  }

  private finish(failedMessage?: string): void {
    if (this.finished) return;
    this.finished = true;
    this.emitCreated();
    const ordered = [...this.blocks.values()].sort(
      (left, right) => left.outputIndex - right.outputIndex,
    );
    const output = ordered.map((block) => this.finishBlock(block));
    const usage = usageFromAnthropic(this.usage);
    if (failedMessage) {
      const response = {
        id: this.responseId,
        object: "response",
        created_at: Math.floor(Date.now() / 1_000),
        status: "failed",
        model: this.model,
        output,
        error: {
          code: "anthropic_stream_error",
          message: failedMessage,
        },
        ...(usage ? { usage } : {}),
      };
      this.push(sseEvent("response.failed", { response }));
      this.push("data: [DONE]\n\n");
      this.onError?.(failedMessage);
      return;
    }
    const incomplete = this.stopReason === "max_tokens";
    const response = {
      id: this.responseId,
      object: "response",
      created_at: Math.floor(Date.now() / 1_000),
      status: incomplete ? "incomplete" : "completed",
      model: this.model,
      output,
      ...(incomplete
        ? { incomplete_details: { reason: "max_output_tokens" } }
        : {}),
      ...(usage ? { usage } : {}),
    };
    this.push(
      sseEvent(incomplete ? "response.incomplete" : "response.completed", {
        response,
      }),
    );
    this.push("data: [DONE]\n\n");
    const text = ordered
      .flatMap((block) => (block.kind === "text" ? [block.text] : []))
      .join("");
    const toolCalls = ordered.flatMap((block): JsonRecord[] =>
      block.kind === "tool"
        ? [
            {
              id: block.callId,
              type: "function",
              function: {
                name: block.name,
                arguments: block.arguments || "{}",
              },
            },
          ]
        : [],
    );
    this.onComplete?.(this.responseId, {
      role: "assistant",
      content: text || null,
      ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
    });
  }

  private consume(value: JsonRecord): void {
    if (this.finished) return;
    switch (value.type) {
      case "message_start": {
        const message = isRecord(value.message) ? value.message : {};
        this.responseId = responseId(message.id);
        this.model = message.model;
        this.mergeUsage(message.usage);
        this.emitCreated();
        break;
      }
      case "content_block_start": {
        const index = typeof value.index === "number" ? value.index : 0;
        if (isRecord(value.content_block)) {
          this.startBlock(index, value.content_block);
        }
        break;
      }
      case "content_block_delta": {
        const index = typeof value.index === "number" ? value.index : 0;
        const block = this.blocks.get(index);
        const delta = isRecord(value.delta) ? value.delta : {};
        if (
          block?.kind === "text" &&
          delta.type === "text_delta" &&
          typeof delta.text === "string"
        ) {
          this.emitTextDelta(block, delta.text);
        } else if (
          block?.kind === "tool" &&
          delta.type === "input_json_delta" &&
          typeof delta.partial_json === "string"
        ) {
          this.emitArgumentsDelta(block, delta.partial_json);
        }
        break;
      }
      case "content_block_stop": {
        const index = typeof value.index === "number" ? value.index : 0;
        const block = this.blocks.get(index);
        if (block) this.finishBlock(block);
        break;
      }
      case "message_delta": {
        const delta = isRecord(value.delta) ? value.delta : {};
        if (delta.stop_reason !== undefined) {
          this.stopReason = delta.stop_reason;
        }
        this.mergeUsage(value.usage);
        break;
      }
      case "message_stop":
        this.finish();
        break;
      case "error": {
        const error = isRecord(value.error) ? value.error : {};
        this.finish(
          typeof error.message === "string"
            ? error.message
            : "Anthropic stream failed",
        );
        break;
      }
    }
  }

  private consumeEvent(eventBlock: string): void {
    const data = eventBlock
      .split("\n")
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trimStart())
      .join("\n");
    if (!data) return;
    try {
      const value = JSON.parse(data) as unknown;
      if (isRecord(value)) this.consume(value);
    } catch {
      // Ignore malformed or future event payloads without breaking the stream.
    }
  }

  _transform(
    chunk: Buffer,
    _encoding: BufferEncoding,
    callback: TransformCallback,
  ): void {
    this.buffer += chunk.toString("utf8").replace(/\r\n/g, "\n");
    let boundary = this.buffer.indexOf("\n\n");
    while (boundary >= 0) {
      this.consumeEvent(this.buffer.slice(0, boundary));
      this.buffer = this.buffer.slice(boundary + 2);
      boundary = this.buffer.indexOf("\n\n");
    }
    callback();
  }

  _flush(callback: TransformCallback): void {
    if (this.buffer.trim()) this.consumeEvent(this.buffer);
    if (!this.finished) {
      this.finish("Anthropic stream ended before message_stop");
    }
    callback();
  }
}
