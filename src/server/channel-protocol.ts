import { randomUUID } from "node:crypto";
import { Transform, type TransformCallback } from "node:stream";

type JsonRecord = Record<string, unknown>;

export type ChatTranscript = {
  messages: JsonRecord[];
};

export type ResponsesConversionContext = {
  previousTranscript?: ChatTranscript;
};

export type ConvertedChatRequest = {
  body: JsonRecord;
  transcript: ChatTranscript;
};

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function textFromContent(value: unknown): string | JsonRecord[] {
  if (typeof value === "string") {
    return value;
  }
  if (!Array.isArray(value)) {
    return "";
  }
  const parts: JsonRecord[] = [];
  for (const item of value) {
    if (!isRecord(item)) {
      continue;
    }
    if (
      (item.type === "input_text" || item.type === "output_text") &&
      typeof item.text === "string"
    ) {
      parts.push({ type: "text", text: item.text });
      continue;
    }
    if (item.type === "input_image") {
      const imageUrl =
        typeof item.image_url === "string"
          ? item.image_url
          : typeof item.file_id === "string"
            ? item.file_id
            : null;
      if (imageUrl) {
        parts.push({
          type: "image_url",
          image_url: { url: imageUrl },
        });
      }
    }
  }
  if (parts.every((part) => part.type === "text")) {
    return parts.map((part) => String(part.text ?? "")).join("");
  }
  return parts;
}

function inputToChatMessages(input: unknown): JsonRecord[] {
  if (typeof input === "string") {
    return [{ role: "user", content: input }];
  }
  if (!Array.isArray(input)) {
    return [];
  }

  const messages: JsonRecord[] = [];
  for (const item of input) {
    if (!isRecord(item)) {
      continue;
    }
    if (item.type === "message" || typeof item.role === "string") {
      messages.push({
        role: typeof item.role === "string" ? item.role : "user",
        content: textFromContent(item.content),
      });
      continue;
    }
    if (item.type === "function_call") {
      messages.push({
        role: "assistant",
        content: null,
        tool_calls: [
          {
            id:
              typeof item.call_id === "string"
                ? item.call_id
                : typeof item.id === "string"
                  ? item.id
                  : `call_${randomUUID()}`,
            type: "function",
            function: {
              name:
                typeof item.name === "string" ? item.name : "unknown_function",
              arguments:
                typeof item.arguments === "string" ? item.arguments : "{}",
            },
          },
        ],
      });
      continue;
    }
    if (item.type === "function_call_output") {
      messages.push({
        role: "tool",
        tool_call_id:
          typeof item.call_id === "string" ? item.call_id : "unknown_call",
        content:
          typeof item.output === "string"
            ? item.output
            : JSON.stringify(item.output ?? ""),
      });
    }
  }
  return messages;
}

function convertTools(value: unknown): JsonRecord[] | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }
  const tools = value.flatMap((tool): JsonRecord[] => {
    if (!isRecord(tool) || tool.type !== "function") {
      return [];
    }
    return [
      {
        type: "function",
        function: {
          name: tool.name,
          description: tool.description,
          parameters: tool.parameters ?? {},
          ...(tool.strict === undefined ? {} : { strict: tool.strict }),
        },
      },
    ];
  });
  return tools.length > 0 ? tools : undefined;
}

function convertToolChoice(value: unknown): unknown {
  if (!isRecord(value) || value.type !== "function") {
    return value;
  }
  return {
    type: "function",
    function: {
      name: value.name,
    },
  };
}

export function responsesRequestToChat(
  request: unknown,
  context: ResponsesConversionContext = {},
): ConvertedChatRequest {
  if (!isRecord(request)) {
    throw new Error("Responses request body must be a JSON object");
  }
  const messages = [
    ...(context.previousTranscript?.messages ?? []),
    ...(typeof request.instructions === "string" && request.instructions
      ? [{ role: "system", content: request.instructions }]
      : []),
    ...inputToChatMessages(request.input),
  ];
  const tools = convertTools(request.tools);
  const reasoning = isRecord(request.reasoning) ? request.reasoning : null;
  const body: JsonRecord = {
    model: request.model,
    messages,
    stream: request.stream === true,
  };

  if (tools) body.tools = tools;
  if (request.tool_choice !== undefined) {
    body.tool_choice = convertToolChoice(request.tool_choice);
  }
  if (request.parallel_tool_calls !== undefined) {
    body.parallel_tool_calls = request.parallel_tool_calls;
  }
  if (request.temperature !== undefined) body.temperature = request.temperature;
  if (request.top_p !== undefined) body.top_p = request.top_p;
  if (request.max_output_tokens !== undefined) {
    body.max_completion_tokens = request.max_output_tokens;
  }
  if (typeof reasoning?.effort === "string") {
    body.reasoning_effort = reasoning.effort;
  }
  if (request.stream === true) {
    body.stream_options = { include_usage: true };
  }

  return {
    body,
    transcript: { messages },
  };
}

function usageFromChat(value: unknown): JsonRecord | null {
  if (!isRecord(value)) {
    return null;
  }
  const promptTokens =
    typeof value.prompt_tokens === "number" ? value.prompt_tokens : 0;
  const completionTokens =
    typeof value.completion_tokens === "number" ? value.completion_tokens : 0;
  const promptDetails = isRecord(value.prompt_tokens_details)
    ? value.prompt_tokens_details
    : {};
  const completionDetails = isRecord(value.completion_tokens_details)
    ? value.completion_tokens_details
    : {};
  return {
    input_tokens: promptTokens,
    input_tokens_details: {
      cached_tokens:
        typeof promptDetails.cached_tokens === "number"
          ? promptDetails.cached_tokens
          : 0,
    },
    output_tokens: completionTokens,
    output_tokens_details: {
      reasoning_tokens:
        typeof completionDetails.reasoning_tokens === "number"
          ? completionDetails.reasoning_tokens
          : 0,
    },
    total_tokens:
      typeof value.total_tokens === "number"
        ? value.total_tokens
        : promptTokens + completionTokens,
  };
}

function functionCallItems(toolCalls: unknown): JsonRecord[] {
  if (!Array.isArray(toolCalls)) {
    return [];
  }
  return toolCalls.flatMap((call): JsonRecord[] => {
    if (!isRecord(call)) return [];
    const fn = isRecord(call.function) ? call.function : {};
    const callId =
      typeof call.id === "string" ? call.id : `call_${randomUUID()}`;
    return [
      {
        type: "function_call",
        id: `fc_${callId}`,
        call_id: callId,
        name: typeof fn.name === "string" ? fn.name : "unknown_function",
        arguments: typeof fn.arguments === "string" ? fn.arguments : "{}",
        status: "completed",
      },
    ];
  });
}

export function chatResponseToResponses(response: unknown): {
  response: JsonRecord;
  transcriptMessage: JsonRecord;
} {
  if (!isRecord(response)) {
    throw new Error("Chat Completions response must be a JSON object");
  }
  const choices = Array.isArray(response.choices) ? response.choices : [];
  const firstChoice = isRecord(choices[0]) ? choices[0] : {};
  const message = isRecord(firstChoice.message) ? firstChoice.message : {};
  const responseId =
    typeof response.id === "string"
      ? response.id.replace(/^chatcmpl-/, "resp_")
      : `resp_${randomUUID()}`;
  const output: JsonRecord[] = [];
  if (typeof message.content === "string" && message.content) {
    output.push({
      type: "message",
      id: `msg_${randomUUID()}`,
      role: "assistant",
      status: "completed",
      content: [
        {
          type: "output_text",
          text: message.content,
          annotations: [],
        },
      ],
    });
  }
  output.push(...functionCallItems(message.tool_calls));
  const usage = usageFromChat(response.usage);
  return {
    response: {
      id: responseId,
      object: "response",
      created_at:
        typeof response.created === "number"
          ? response.created
          : Math.floor(Date.now() / 1000),
      status: "completed",
      model: response.model,
      output,
      ...(usage ? { usage } : {}),
    },
    transcriptMessage: {
      role: "assistant",
      content: typeof message.content === "string" ? message.content : null,
      ...(Array.isArray(message.tool_calls)
        ? { tool_calls: message.tool_calls }
        : {}),
    },
  };
}

function sseEvent(type: string, payload: JsonRecord): string {
  return `event: ${type}\ndata: ${JSON.stringify({ type, ...payload })}\n\n`;
}

type StreamingToolCall = {
  arguments: string;
  callId: string;
  itemId: string;
  name: string;
  outputIndex: number;
};

export class ChatToResponsesSseTransform extends Transform {
  private buffer = "";
  private contentStarted = false;
  private contentOutputIndex: number | null = null;
  private created = false;
  private finished = false;
  private model: unknown;
  private readonly responseId = `resp_${randomUUID()}`;
  private readonly messageId = `msg_${randomUUID()}`;
  private nextOutputIndex = 0;
  private text = "";
  private usage: JsonRecord | null = null;
  private readonly toolCalls = new Map<number, StreamingToolCall>();
  private readonly onComplete?: (
    responseId: string,
    transcriptMessage: JsonRecord,
  ) => void;

  constructor(
    options: {
      onComplete?: (responseId: string, transcriptMessage: JsonRecord) => void;
    } = {},
  ) {
    super();
    this.onComplete = options.onComplete;
  }

  private emitCreated(): void {
    if (this.created) return;
    this.created = true;
    this.push(
      sseEvent("response.created", {
        response: {
          id: this.responseId,
          object: "response",
          created_at: Math.floor(Date.now() / 1000),
          status: "in_progress",
          model: this.model,
          output: [],
        },
      }),
    );
  }

  private emitTextDelta(delta: string): void {
    this.emitCreated();
    if (!this.contentStarted) {
      this.contentStarted = true;
      this.contentOutputIndex = this.nextOutputIndex;
      this.nextOutputIndex += 1;
      this.push(
        sseEvent("response.output_item.added", {
          output_index: this.contentOutputIndex,
          item: {
            type: "message",
            id: this.messageId,
            role: "assistant",
            status: "in_progress",
            content: [],
          },
        }),
      );
      this.push(
        sseEvent("response.content_part.added", {
          item_id: this.messageId,
          output_index: this.contentOutputIndex,
          content_index: 0,
          part: { type: "output_text", text: "", annotations: [] },
        }),
      );
    }
    this.text += delta;
    this.push(
      sseEvent("response.output_text.delta", {
        item_id: this.messageId,
        output_index: this.contentOutputIndex,
        content_index: 0,
        delta,
      }),
    );
  }

  private emitToolDelta(value: JsonRecord): void {
    const index = typeof value.index === "number" ? value.index : 0;
    const fn = isRecord(value.function) ? value.function : {};
    let call = this.toolCalls.get(index);
    if (!call) {
      const callId =
        typeof value.id === "string" ? value.id : `call_${randomUUID()}`;
      call = {
        arguments: "",
        callId,
        itemId: `fc_${callId}`,
        name: "",
        outputIndex: this.nextOutputIndex,
      };
      this.nextOutputIndex += 1;
      this.toolCalls.set(index, call);
      this.emitCreated();
      this.push(
        sseEvent("response.output_item.added", {
          output_index: call.outputIndex,
          item: {
            type: "function_call",
            id: call.itemId,
            call_id: call.callId,
            name: call.name,
            arguments: "",
            status: "in_progress",
          },
        }),
      );
    }
    if (typeof fn.name === "string" && fn.name) call.name += fn.name;
    if (typeof fn.arguments === "string" && fn.arguments) {
      call.arguments += fn.arguments;
      this.push(
        sseEvent("response.function_call_arguments.delta", {
          item_id: call.itemId,
          output_index: call.outputIndex,
          delta: fn.arguments,
        }),
      );
    }
  }

  private finish(): void {
    if (this.finished) return;
    this.finished = true;
    this.emitCreated();
    const completedItems: Array<{ item: JsonRecord; outputIndex: number }> = [];
    if (this.contentStarted) {
      const outputIndex = this.contentOutputIndex ?? 0;
      const message = {
        type: "message",
        id: this.messageId,
        role: "assistant",
        status: "completed",
        content: [{ type: "output_text", text: this.text, annotations: [] }],
      };
      this.push(
        sseEvent("response.output_text.done", {
          item_id: this.messageId,
          output_index: outputIndex,
          content_index: 0,
          text: this.text,
        }),
      );
      this.push(
        sseEvent("response.content_part.done", {
          item_id: this.messageId,
          output_index: outputIndex,
          content_index: 0,
          part: message.content[0]!,
        }),
      );
      this.push(
        sseEvent("response.output_item.done", {
          output_index: outputIndex,
          item: message,
        }),
      );
      completedItems.push({ item: message, outputIndex });
    }
    const transcriptToolCalls: JsonRecord[] = [];
    for (const call of [...this.toolCalls.values()]) {
      const item = {
        type: "function_call",
        id: call.itemId,
        call_id: call.callId,
        name: call.name || "unknown_function",
        arguments: call.arguments || "{}",
        status: "completed",
      };
      this.push(
        sseEvent("response.function_call_arguments.done", {
          item_id: call.itemId,
          output_index: call.outputIndex,
          arguments: item.arguments,
        }),
      );
      this.push(
        sseEvent("response.output_item.done", {
          output_index: call.outputIndex,
          item,
        }),
      );
      completedItems.push({ item, outputIndex: call.outputIndex });
      transcriptToolCalls.push({
        id: call.callId,
        type: "function",
        function: { name: item.name, arguments: item.arguments },
      });
    }
    const output = completedItems
      .sort((left, right) => left.outputIndex - right.outputIndex)
      .map(({ item }) => item);
    const response = {
      id: this.responseId,
      object: "response",
      created_at: Math.floor(Date.now() / 1000),
      status: "completed",
      model: this.model,
      output,
      ...(this.usage ? { usage: this.usage } : {}),
    };
    this.push(sseEvent("response.completed", { response }));
    this.push("data: [DONE]\n\n");
    this.onComplete?.(this.responseId, {
      role: "assistant",
      content: this.text || null,
      ...(transcriptToolCalls.length > 0
        ? { tool_calls: transcriptToolCalls }
        : {}),
    });
  }

  private consumeData(rawData: string): void {
    if (rawData === "[DONE]") {
      this.finish();
      return;
    }
    let chunk: unknown;
    try {
      chunk = JSON.parse(rawData) as unknown;
    } catch {
      return;
    }
    if (!isRecord(chunk)) return;
    this.model = chunk.model ?? this.model;
    if (chunk.usage !== undefined) {
      this.usage = usageFromChat(chunk.usage);
    }
    const choices = Array.isArray(chunk.choices) ? chunk.choices : [];
    for (const choice of choices) {
      if (!isRecord(choice)) continue;
      const delta = isRecord(choice.delta) ? choice.delta : {};
      if (typeof delta.content === "string") {
        this.emitTextDelta(delta.content);
      }
      if (Array.isArray(delta.tool_calls)) {
        for (const toolCall of delta.tool_calls) {
          if (isRecord(toolCall)) this.emitToolDelta(toolCall);
        }
      }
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
      const eventBlock = this.buffer.slice(0, boundary);
      this.buffer = this.buffer.slice(boundary + 2);
      const data = eventBlock
        .split("\n")
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).trimStart())
        .join("\n");
      if (data) this.consumeData(data);
      boundary = this.buffer.indexOf("\n\n");
    }
    callback();
  }

  _flush(callback: TransformCallback): void {
    if (!this.finished) {
      this.finish();
    }
    callback();
  }
}
