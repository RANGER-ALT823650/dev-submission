import { z } from "zod";
import { PLANT_SYSTEM_PROMPT, PLANT_TOOL_DEFINITIONS, TOOL_NAMES } from "@/lib/ai/tool-catalog";
import { chatCompletionURL, chatConfiguration } from "@/lib/server/model-config";
import {
  assertSameOrigin,
  enforceRateLimit,
  noStoreHeaders,
  readBoundedText,
} from "@/lib/server/request-security";

export const runtime = "edge";

const toolCallSchema = z
  .object({
    id: z.string().min(1).max(256),
    type: z.literal("function"),
    function: z.object({
      name: z.enum(TOOL_NAMES),
      arguments: z.string().max(8_192),
    }),
  })
  .strict();

const messageSchema = z.discriminatedUnion("role", [
  z.object({ role: z.literal("user"), content: z.string().min(1).max(12_000) }).strict(),
  z
    .object({
      role: z.literal("assistant"),
      content: z.string().max(24_000).nullable().optional(),
      tool_calls: z.array(toolCallSchema).max(8).optional(),
    })
    .strict(),
  z
    .object({
      role: z.literal("tool"),
      content: z.string().max(160_000),
      tool_call_id: z.string().min(1).max(256),
    })
    .strict(),
]);

const requestSchema = z
  .object({
    messages: z.array(messageSchema).min(1).max(80),
    conversationId: z.string().uuid(),
  })
  .strict();

export async function POST(request: Request) {
  const originFailure = assertSameOrigin(request);
  if (originFailure) return originFailure;
  const rateFailure = enforceRateLimit(request, "chat", 30);
  if (rateFailure) return rateFailure;

  try {
    const input = requestSchema.parse(JSON.parse(await readBoundedText(request, 1_000_000)));
    const config = chatConfiguration();
    if (!config.apiKey) {
      return Response.json(
        { error: "Server text model API Key not configured" },
        { status: 503, headers: noStoreHeaders },
      );
    }

    const upstream = await fetch(chatCompletionURL(config.baseURL), {
      method: "POST",
      headers: {
        Authorization: `Bearer ${config.apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: config.model,
        messages: [
          { role: "system", content: PLANT_SYSTEM_PROMPT },
          ...input.messages,
        ],
        stream: true,
        tools: PLANT_TOOL_DEFINITIONS,
        tool_choice: "auto",
      }),
      signal: request.signal,
    });

    if (!upstream.ok || !upstream.body) {
      const detail = (await upstream.text()).slice(0, 600);
      return Response.json(
        {
          error: `Model service request failed (HTTP ${upstream.status})`,
          detail: process.env.NODE_ENV === "development" ? detail : undefined,
        },
        { status: 502, headers: noStoreHeaders },
      );
    }

    return new Response(upstream.body, {
      status: 200,
      headers: {
        ...noStoreHeaders,
        "Content-Type": "text/event-stream; charset=utf-8",
        Connection: "keep-alive",
        "X-Accel-Buffering": "no",
      },
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Invalid request";
    const status = message.includes("too large") || message.includes("too large") ? 413 : 400;
    return Response.json({ error: message }, { status, headers: noStoreHeaders });
  }
}
