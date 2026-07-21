import { realtimeConfiguration } from "@/lib/server/model-config";
import {
  assertSameOrigin,
  enforceRateLimit,
  noStoreHeaders,
  readBoundedText,
} from "@/lib/server/request-security";

export const runtime = "edge";

export async function POST(request: Request) {
  const originFailure = assertSameOrigin(request);
  if (originFailure) return originFailure;
  const rateFailure = enforceRateLimit(request, "realtime-session", 8);
  if (rateFailure) return rateFailure;

  try {
    if (!request.headers.get("content-type")?.startsWith("application/sdp")) {
      return Response.json(
        { error: "Content-Type must be application/sdp" },
        { status: 415, headers: noStoreHeaders },
      );
    }
    const sdp = await readBoundedText(request, 160_000);
    if (!sdp.startsWith("v=0") || !sdp.includes("m=audio")) {
      return Response.json({ error: "Invalid SDP content" }, { status: 400, headers: noStoreHeaders });
    }
    const config = realtimeConfiguration();
    if (config.provider !== "qwen" && config.provider !== "openai") {
      return Response.json(
        { error: "The WebRTC adapter on this site only supports Qwen Realtime or OpenAI Realtime" },
        { status: 501, headers: noStoreHeaders },
      );
    }
    if (!config.apiKey) {
      return Response.json(
        { error: "The server has not configured the Realtime API Key" },
        { status: 503, headers: noStoreHeaders },
      );
    }
    if (config.configurationError || !config.baseURL) {
      return Response.json(
        { error: config.configurationError || "The server has not configured the Realtime address" },
        { status: 503, headers: noStoreHeaders },
      );
    }

    const endpoint = new URL(config.baseURL);
    endpoint.searchParams.set("model", config.model);
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 15_000);
    request.signal.addEventListener("abort", () => controller.abort(), { once: true });
    try {
      const upstream = await fetch(endpoint, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${config.apiKey}`,
          "Content-Type": "application/sdp",
        },
        body: sdp,
        signal: controller.signal,
      });
      const answer = await upstream.text();
      if (!upstream.ok) {
        return Response.json(
          { error: `Failed to connect to the realtime model (HTTP ${upstream.status})` },
          { status: 502, headers: noStoreHeaders },
        );
      }
      return new Response(answer, {
        status: 200,
        headers: { ...noStoreHeaders, "Content-Type": "application/sdp" },
      });
    } finally {
      clearTimeout(timeout);
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : "Failed to create realtime session";
    const status = message.includes("too large") || message.includes("too large") ? 413 : message.includes("aborted") ? 504 : 400;
    return Response.json({ error: message }, { status, headers: noStoreHeaders });
  }
}
