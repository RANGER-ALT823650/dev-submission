import { describe, expect, it, vi } from "vitest";
import {
  runPlantChat,
  type ChatProtocolMessage,
  type ChatTextEvent,
  type ChatToolEvent,
} from "@/lib/ai/chat-client";
import type { ModelToolCall } from "@/lib/ai/tool-executor";
import type { ToolInvocation } from "@/lib/types";

function invocation(call: ModelToolCall): ToolInvocation {
  return {
    id: `invocation-${call.id}`,
    providerCallId: call.id,
    toolName: call.function.name,
    summary: "Current Sensor Reading",
    argumentsJson: call.function.arguments,
    resultJson: JSON.stringify({ status: "ok", temperature_celsius: 24.5 }),
    executedAt: Date.parse("2026-07-14T04:00:00.000Z"),
  };
}

function sseResponse(events: string[], cutEvery = 0): Response {
  const body = events.map((event) => `data: ${event}\r\n\r\n`).join("");
  const bytes = new TextEncoder().encode(body);
  const chunks: Uint8Array[] = [];
  if (cutEvery > 0) {
    for (let offset = 0; offset < bytes.length; offset += cutEvery) {
      chunks.push(bytes.slice(offset, offset + cutEvery));
    }
  } else {
    chunks.push(bytes);
  }
  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(chunk);
        controller.close();
      },
    }),
    { status: 200, headers: { "Content-Type": "text/event-stream" } },
  );
}

function chunk(delta: Record<string, unknown>): string {
  return JSON.stringify({ choices: [{ delta }] });
}

describe("runPlantChat", () => {
  it("assembles fragmented SSE tool calls, discards their preamble, then commits the final answer", async () => {
    const originalMessages: ChatProtocolMessage[] = [
      { role: "user", content: "How is the surrounding environment right now?" },
    ];
    const executor = vi.fn(async (call: ModelToolCall) => invocation(call));
    const textEvents: ChatTextEvent[] = [];
    const toolEvents: ChatToolEvent[] = [];
    const visibleDrafts: string[] = [];
    const requests: ChatProtocolMessage[][] = [];
    const fetchImpl = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { messages: ChatProtocolMessage[] };
      requests.push(body.messages);
      if (requests.length === 1) {
        return sseResponse(
          [
            chunk({ content: "Let me read the sensor first." }),
            chunk({
              tool_calls: [
                {
                  index: 0,
                  id: "call-current",
                  type: "function",
                  function: { name: "get_current_", arguments: "{" },
                },
              ],
            }),
            chunk({
              tool_calls: [
                { index: 0, function: { name: "sensor_reading", arguments: "}" } },
              ],
            }),
            "[DONE]",
          ],
          7,
        );
      }
      return sseResponse([chunk({ content: "It is 24.5°C here." }), "[DONE]"], 5);
    });

    const result = await runPlantChat({
      conversationId: "conversation-1",
      messages: originalMessages,
      executor,
      fetchImpl: fetchImpl as typeof fetch,
      onText: (text) => visibleDrafts.push(text),
      onTextEvent: (event) => textEvents.push(event),
      onToolEvent: (event) => toolEvents.push(event),
    });

    expect(originalMessages).toEqual([
      { role: "user", content: "How is the surrounding environment right now?" },
    ]);
    expect(executor).toHaveBeenCalledOnce();
    expect(executor.mock.calls[0]?.[0]).toEqual({
      id: "call-current",
      type: "function",
      function: { name: "get_current_sensor_reading", arguments: "{}" },
    });
    expect(requests[1]).toEqual([
      originalMessages[0],
      {
        role: "assistant",
        content: null,
        tool_calls: [
          {
            id: "call-current",
            type: "function",
            function: { name: "get_current_sensor_reading", arguments: "{}" },
          },
        ],
      },
      {
        role: "tool",
        tool_call_id: "call-current",
        content: JSON.stringify({ status: "ok", temperature_celsius: 24.5 }),
      },
    ]);
    expect(visibleDrafts).toContain("");
    expect(textEvents).toContainEqual({
      phase: "discarded-for-tools",
      round: 0,
      text: "",
      discardedText: "Let me read the sensor first.",
    });
    expect(textEvents.at(-1)).toEqual({
      phase: "committed",
      round: 1,
      text: "It is 24.5°C here.",
    });
    expect(toolEvents.map((event) => event.phase)).toEqual(["started", "completed"]);
    expect(result).toMatchObject({
      finalText: "It is 24.5°C here.",
      toolRounds: 1,
      modelRounds: 2,
    });
    expect(result.toolInvocations).toHaveLength(1);
  });

  it("executes same-round tool calls sequentially in provider index order", async () => {
    const executionOrder: string[] = [];
    let request = 0;
    const fetchImpl = vi.fn(async () => {
      request += 1;
      if (request === 1) {
        return sseResponse([
          chunk({
            tool_calls: [
              {
                index: 1,
                id: "call-latest",
                type: "function",
                function: { name: "get_latest_historical_reading", arguments: "{}" },
              },
              {
                index: 0,
                id: "call-current",
                type: "function",
                function: { name: "get_current_sensor_reading", arguments: "{}" },
              },
            ],
          }),
          "[DONE]",
        ]);
      }
      return sseResponse([chunk({ content: "Done." }), "[DONE]"]);
    });

    await runPlantChat({
      conversationId: "conversation-order",
      messages: [{ role: "user", content: "Compare" }],
      fetchImpl: fetchImpl as typeof fetch,
      executor: async (call) => {
        executionOrder.push(call.id);
        return invocation(call);
      },
    });

    expect(executionOrder).toEqual(["call-current", "call-latest"]);
  });

  it("rejects unsupported tool names before executing them", async () => {
    const executor = vi.fn(async (call: ModelToolCall) => invocation(call));
    const fetchImpl = vi.fn(async () =>
      sseResponse([
        chunk({
          tool_calls: [
            {
              index: 0,
              id: "call-unknown",
              type: "function",
              function: { name: "erase_everything", arguments: "{}" },
            },
          ],
        }),
        "[DONE]",
      ]),
    );

    await expect(
      runPlantChat({
        conversationId: "conversation-unsupported",
        messages: [{ role: "user", content: "Execute unknown action" }],
        fetchImpl: fetchImpl as typeof fetch,
        executor,
      }),
    ).rejects.toMatchObject({ code: "invalid_stream" });
    expect(executor).not.toHaveBeenCalled();
  });

  it("rejects duplicate tool-call IDs before either side effect runs", async () => {
    const executor = vi.fn(async (call: ModelToolCall) => invocation(call));
    const fetchImpl = vi.fn(async () =>
      sseResponse([
        chunk({
          tool_calls: [
            {
              index: 0,
              id: "call-duplicate",
              type: "function",
              function: { name: "get_current_sensor_reading", arguments: "{}" },
            },
            {
              index: 1,
              id: "call-duplicate",
              type: "function",
              function: { name: "get_latest_historical_reading", arguments: "{}" },
            },
          ],
        }),
        "[DONE]",
      ]),
    );

    await expect(
      runPlantChat({
        conversationId: "conversation-duplicate-call-id",
        messages: [{ role: "user", content: "Read data" }],
        fetchImpl: fetchImpl as typeof fetch,
        executor,
      }),
    ).rejects.toMatchObject({ code: "invalid_stream" });
    expect(executor).not.toHaveBeenCalled();
  });

  it("enforces the tool argument limit in UTF-8 bytes", async () => {
    const executor = vi.fn(async (call: ModelToolCall) => invocation(call));
    const fetchImpl = vi.fn(async () =>
      sseResponse([
        chunk({
          tool_calls: [
            {
              index: 0,
              id: "call-large-utf8",
              type: "function",
              function: {
                name: "get_sensor_summary",
                arguments: "X".repeat(8_193),
              },
            },
          ],
        }),
        "[DONE]",
      ]),
    );

    await expect(
      runPlantChat({
        conversationId: "conversation-large-utf8",
        messages: [{ role: "user", content: "Read summary" }],
        fetchImpl: fetchImpl as typeof fetch,
        executor,
      }),
    ).rejects.toMatchObject({ code: "invalid_stream" });
    expect(executor).not.toHaveBeenCalled();
  });

  it("stops at the configured tool-round limit without executing the disallowed call", async () => {
    const executor = vi.fn(async (call: ModelToolCall) => invocation(call));
    const fetchImpl = vi.fn(async () =>
      sseResponse([
        chunk({
          tool_calls: [
            {
              index: 0,
              id: "call-current",
              type: "function",
              function: { name: "get_current_sensor_reading", arguments: "{}" },
            },
          ],
        }),
        "[DONE]",
      ]),
    );

    await expect(
      runPlantChat({
        conversationId: "conversation-limit",
        messages: [{ role: "user", content: "Read current value" }],
        fetchImpl: fetchImpl as typeof fetch,
        executor,
        maxToolRounds: 0,
      }),
    ).rejects.toMatchObject({ code: "tool_round_limit" });
    expect(executor).not.toHaveBeenCalled();
  });

  it("surfaces bounded upstream HTTP details", async () => {
    const fetchImpl = vi.fn(async () =>
      new Response(JSON.stringify({ error: "Upstream rejected", detail: "Invalid key" }), {
        status: 401,
      }),
    );

    await expect(
      runPlantChat({
        conversationId: "conversation-http",
        messages: [{ role: "user", content: "Hello" }],
        fetchImpl: fetchImpl as typeof fetch,
        executor: async (call) => invocation(call),
      }),
    ).rejects.toMatchObject({
      code: "http_error",
      status: 401,
      message: "Upstream rejected: Invalid key",
    });
  });

  it("cancels an active SSE reader when the caller aborts", async () => {
    const cancelled = vi.fn();
    const stream = new ReadableStream<Uint8Array>({
      pull() {
        // Deliberately remain open until AbortSignal cancels the reader.
      },
      cancel: cancelled,
    });
    const fetchImpl = vi.fn(async () =>
      new Response(stream, {
        status: 200,
        headers: { "Content-Type": "text/event-stream" },
      }),
    );
    const abort = new AbortController();
    const pending = runPlantChat({
      conversationId: "conversation-abort",
      messages: [{ role: "user", content: "Read current value" }],
      fetchImpl: fetchImpl as typeof fetch,
      executor: async (call) => invocation(call),
      signal: abort.signal,
    });
    await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledOnce());

    abort.abort(new DOMException("Test cancel", "AbortError"));

    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect(cancelled).toHaveBeenCalledOnce();
  });
});
