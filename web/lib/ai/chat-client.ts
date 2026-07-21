import type { ModelToolCall, PlantToolExecutor } from "@/lib/ai/tool-executor";
import { isAllowedToolName } from "@/lib/ai/tool-catalog";
import type { ToolInvocation } from "@/lib/types";

export type ChatProtocolMessage =
  | { role: "user"; content: string }
  | {
      role: "assistant";
      content?: string | null;
      tool_calls?: ModelToolCall[];
    }
  | { role: "tool"; content: string; tool_call_id: string };

export type ToolExecution =
  | Pick<PlantToolExecutor, "execute">
  | ((call: ModelToolCall) => Promise<ToolInvocation>);

export type ChatTextEvent =
  | {
      phase: "streaming";
      round: number;
      text: string;
      delta: string;
    }
  | {
      phase: "discarded-for-tools";
      round: number;
      text: "";
      discardedText: string;
    }
  | {
      phase: "committed";
      round: number;
      text: string;
    };

export type ChatToolEvent =
  | {
      phase: "started";
      round: number;
      index: number;
      call: ModelToolCall;
    }
  | {
      phase: "completed";
      round: number;
      index: number;
      call: ModelToolCall;
      invocation: ToolInvocation;
    }
  | {
      phase: "failed";
      round: number;
      index: number;
      call: ModelToolCall;
      error: unknown;
    };

export interface RunPlantChatOptions {
  conversationId: string;
  messages: readonly ChatProtocolMessage[];
  executor: ToolExecution;
  signal?: AbortSignal;
  /**
   * Receives the complete text currently suitable for display. A provisional
   * assistant preamble is reset to an empty string if that round calls tools.
   */
  onText?: (text: string) => void;
  /** Receives all completed tool invocations in stable execution order. */
  onToolInvocations?: (invocations: readonly ToolInvocation[]) => void;
  onTextEvent?: (event: ChatTextEvent) => void;
  onToolEvent?: (event: ChatToolEvent) => void;
  onProtocolMessages?: (messages: readonly ChatProtocolMessage[]) => void;
  fetchImpl?: typeof fetch;
  endpoint?: string;
  /** Maximum number of model rounds whose tools may be executed. */
  maxToolRounds?: number;
}

export interface PlantChatResult {
  finalText: string;
  toolInvocations: ToolInvocation[];
  protocolMessages: ChatProtocolMessage[];
  toolRounds: number;
  modelRounds: number;
}

export class PlantChatClientError extends Error {
  constructor(
    message: string,
    readonly code:
      | "http_error"
      | "invalid_stream"
      | "tool_round_limit"
      | "empty_response",
    readonly status?: number,
  ) {
    super(message);
    this.name = "PlantChatClientError";
  }
}

interface ToolCallDelta {
  index?: number;
  id?: string;
  type?: string;
  function?: { name?: string; arguments?: string };
}

interface ChatChunk {
  error?: { message?: string } | string;
  choices?: Array<{
    delta?: {
      content?: string | null;
      tool_calls?: ToolCallDelta[];
    };
  }>;
}

interface MutableToolCall {
  index: number;
  firstSeen: number;
  id: string;
  type: string;
  name: string;
  arguments: string;
}

interface ModelRound {
  text: string;
  toolCalls: ModelToolCall[];
}

const MAX_ASSISTANT_TEXT_LENGTH = 24_000;
const MAX_TOOL_ARGUMENT_BYTES = 8_192;
const MAX_TOOL_CALLS_PER_ROUND = 8;
const utf8Encoder = new TextEncoder();

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw signal.reason ?? new DOMException("Operation cancelled", "AbortError");
  }
}

async function responseError(response: Response): Promise<PlantChatClientError> {
  const raw = (await response.text()).slice(0, 2_000);
  let detail = raw;
  try {
    const body = JSON.parse(raw) as { error?: string; detail?: string };
    detail = [body.error, body.detail].filter(Boolean).join(": ") || raw;
  } catch {
    // Some OpenAI-compatible gateways return plain text error bodies.
  }
  return new PlantChatClientError(
    detail || `Chat model request failed (HTTP ${response.status})`,
    "http_error",
    response.status,
  );
}

async function* readSseData(response: Response, signal?: AbortSignal): AsyncGenerator<string> {
  if (!response.body) {
    throw new PlantChatClientError("Model response did not contain a readable stream", "invalid_stream");
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let dataLines: string[] = [];
  const cancelReader = () => {
    void reader.cancel(signal?.reason).catch(() => undefined);
  };
  signal?.addEventListener("abort", cancelReader, { once: true });

  const acceptLine = (line: string): string | null => {
    if (line === "") {
      if (dataLines.length === 0) return null;
      const event = dataLines.join("\n");
      dataLines = [];
      return event;
    }
    if (line.startsWith(":")) return null;
    const separator = line.indexOf(":");
    const field = separator < 0 ? line : line.slice(0, separator);
    if (field !== "data") return null;
    let value = separator < 0 ? "" : line.slice(separator + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    dataLines.push(value);
    return null;
  };

  try {
    while (true) {
      throwIfAborted(signal);
      const { value, done } = await reader.read();
      throwIfAborted(signal);
      buffer += decoder.decode(value, { stream: !done });

      let newline = buffer.indexOf("\n");
      while (newline >= 0) {
        let line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        if (line.endsWith("\r")) line = line.slice(0, -1);
        const event = acceptLine(line);
        if (event !== null) yield event;
        newline = buffer.indexOf("\n");
      }

      if (done) break;
    }

    if (buffer.length > 0) {
      const event = acceptLine(buffer.endsWith("\r") ? buffer.slice(0, -1) : buffer);
      if (event !== null) yield event;
    }
    const finalEvent = acceptLine("");
    if (finalEvent !== null) yield finalEvent;
  } finally {
    signal?.removeEventListener("abort", cancelReader);
    reader.releaseLock();
  }
}

function resolveToolDeltaIndex(
  delta: ToolCallDelta,
  calls: Map<number, MutableToolCall>,
): number {
  if (Number.isSafeInteger(delta.index) && (delta.index ?? -1) >= 0) return delta.index!;
  if (calls.size <= 1) return calls.keys().next().value ?? 0;
  throw new PlantChatClientError("Tool call returned by model lacks stable index", "invalid_stream");
}

function appendToolDelta(
  delta: ToolCallDelta,
  calls: Map<number, MutableToolCall>,
  firstSeen: number,
): void {
  const index = resolveToolDeltaIndex(delta, calls);
  let call = calls.get(index);
  if (!call) {
    if (calls.size >= MAX_TOOL_CALLS_PER_ROUND) {
      throw new PlantChatClientError("Single-round tool call count exceeded limit", "invalid_stream");
    }
    call = { index, firstSeen, id: "", type: "", name: "", arguments: "" };
    calls.set(index, call);
  }

  if (delta.id) {
    if (call.id && call.id !== delta.id) {
      throw new PlantChatClientError("Model returned conflicting tool call IDs", "invalid_stream");
    }
    call.id = delta.id;
  }
  if (delta.type) call.type = delta.type;
  if (delta.function?.name) call.name += delta.function.name;
  if (delta.function?.arguments) {
    call.arguments += delta.function.arguments;
    if (utf8Encoder.encode(call.arguments).byteLength > MAX_TOOL_ARGUMENT_BYTES) {
      throw new PlantChatClientError("Tool parameters exceeded length limit", "invalid_stream");
    }
  }
}

function finalizeToolCalls(calls: Map<number, MutableToolCall>): ModelToolCall[] {
  const seenIds = new Set<string>();
  return [...calls.values()]
    .sort((a, b) => a.index - b.index || a.firstSeen - b.firstSeen)
    .map((call) => {
      if (
        !call.id ||
        !call.name ||
        !isAllowedToolName(call.name) ||
        (call.type && call.type !== "function")
      ) {
        throw new PlantChatClientError("Model returned incomplete or unsupported tool call", "invalid_stream");
      }
      if (seenIds.has(call.id)) {
        throw new PlantChatClientError("Model reused tool call ID in the same round", "invalid_stream");
      }
      seenIds.add(call.id);
      return {
        id: call.id,
        type: "function",
        function: { name: call.name, arguments: call.arguments || "{}" },
      };
    });
}

async function streamModelRound(
  response: Response,
  round: number,
  callbacks: Pick<RunPlantChatOptions, "onText" | "onTextEvent">,
  signal?: AbortSignal,
): Promise<ModelRound> {
  let text = "";
  let firstSeen = 0;
  const calls = new Map<number, MutableToolCall>();

  for await (const data of readSseData(response, signal)) {
    throwIfAborted(signal);
    if (data === "[DONE]") break;

    let chunk: ChatChunk;
    try {
      chunk = JSON.parse(data) as ChatChunk;
    } catch {
      throw new PlantChatClientError("Model returned unparseable SSE data", "invalid_stream");
    }

    if (chunk.error) {
      const detail = typeof chunk.error === "string" ? chunk.error : chunk.error.message;
      throw new PlantChatClientError(detail || "Model stream returned an error", "invalid_stream");
    }

    const delta = chunk.choices?.[0]?.delta;
    if (!delta) continue;
    if (typeof delta.content === "string" && delta.content) {
      text += delta.content;
      if (text.length > MAX_ASSISTANT_TEXT_LENGTH) {
        throw new PlantChatClientError("Model response exceeded length limit", "invalid_stream");
      }
      callbacks.onText?.(text);
      callbacks.onTextEvent?.({ phase: "streaming", round, text, delta: delta.content });
    }
    for (const toolDelta of delta.tool_calls ?? []) {
      appendToolDelta(toolDelta, calls, firstSeen++);
    }
  }

  return { text, toolCalls: finalizeToolCalls(calls) };
}

function toolRunner(executor: ToolExecution): (call: ModelToolCall) => Promise<ToolInvocation> {
  return typeof executor === "function" ? executor : executor.execute.bind(executor);
}

/**
 * Runs one complete text-chat turn, including up to three sequential tool
 * rounds. The supplied messages are copied and never mutated.
 */
export async function runPlantChat(options: RunPlantChatOptions): Promise<PlantChatResult> {
  const {
    conversationId,
    executor,
    signal,
    onText,
    onToolInvocations,
    onTextEvent,
    onToolEvent,
    onProtocolMessages,
    fetchImpl = fetch,
    endpoint = "/api/chat",
    maxToolRounds = 3,
  } = options;

  if (!Number.isSafeInteger(maxToolRounds) || maxToolRounds < 0 || maxToolRounds > 3) {
    throw new RangeError("maxToolRounds must be an integer between 0 and 3");
  }

  const protocolMessages = options.messages.map((message) => ({ ...message }));
  const toolInvocations: ToolInvocation[] = [];
  const executedToolCallIds = new Set<string>();
  const execute = toolRunner(executor);
  let toolRounds = 0;
  let modelRounds = 0;

  while (true) {
    throwIfAborted(signal);
    const response = await fetchImpl(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ conversationId, messages: protocolMessages }),
      signal,
    });
    if (!response.ok) throw await responseError(response);

    const roundIndex = modelRounds++;
    const round = await streamModelRound(
      response,
      roundIndex,
      { onText, onTextEvent },
      signal,
    );

    if (round.toolCalls.length === 0) {
      if (!round.text) {
        throw new PlantChatClientError("Model returned no displayable text", "empty_response");
      }
      protocolMessages.push({ role: "assistant", content: round.text });
      onTextEvent?.({ phase: "committed", round: roundIndex, text: round.text });
      onProtocolMessages?.([...protocolMessages]);
      return {
        finalText: round.text,
        toolInvocations: [...toolInvocations],
        protocolMessages,
        toolRounds,
        modelRounds,
      };
    }

    // Text emitted before a tool call is only a transient model preamble. Clear
    // it from the visible draft and omit it from the persisted protocol turn.
    onText?.("");
    onTextEvent?.({
      phase: "discarded-for-tools",
      round: roundIndex,
      text: "",
      discardedText: round.text,
    });

    if (toolRounds >= maxToolRounds) {
      throw new PlantChatClientError(
        `Model still requested tools in final answer round; stopped to avoid exceeding ${maxToolRounds} rounds limit`,
        "tool_round_limit",
      );
    }

    protocolMessages.push({ role: "assistant", content: null, tool_calls: round.toolCalls });
    toolRounds += 1;

    for (const call of round.toolCalls) {
      if (executedToolCallIds.has(call.id)) {
        throw new PlantChatClientError(
          "Model reused tool call ID that was already executed",
          "invalid_stream",
        );
      }
    }

    // Same-round calls are deliberately executed one-by-one in provider index
    // order. This keeps an immediate sample and subsequent reads deterministic.
    for (const [index, call] of round.toolCalls.entries()) {
      throwIfAborted(signal);
      executedToolCallIds.add(call.id);
      onToolEvent?.({ phase: "started", round: roundIndex, index, call });
      let invocation: ToolInvocation;
      try {
        invocation = await execute(call);
      } catch (error) {
        onToolEvent?.({ phase: "failed", round: roundIndex, index, call, error });
        throw error;
      }
      throwIfAborted(signal);
      toolInvocations.push(invocation);
      protocolMessages.push({
        role: "tool",
        tool_call_id: call.id,
        content: invocation.resultJson,
      });
      onToolEvent?.({ phase: "completed", round: roundIndex, index, call, invocation });
      onToolInvocations?.([...toolInvocations]);
    }
    onProtocolMessages?.([...protocolMessages]);
  }
}
