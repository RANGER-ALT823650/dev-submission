import { chatConfiguration, realtimeConfiguration } from "@/lib/server/model-config";
import { noStoreHeaders } from "@/lib/server/request-security";

export const runtime = "edge";

export async function GET() {
  try {
    const chat = chatConfiguration();
    const realtime = realtimeConfiguration();
    return Response.json(
      {
        chat: {
          configured: Boolean(chat.apiKey),
          model: chat.model,
          providerLabel: chat.providerLabel,
        },
        realtime: {
          configured: Boolean(realtime.apiKey && realtime.baseURL && !realtime.configurationError),
          model: realtime.model,
          providerLabel: realtime.providerLabel,
          voice: realtime.voice,
          configurationError: realtime.configurationError || undefined,
        },
      },
      { headers: noStoreHeaders },
    );
  } catch (error) {
    return Response.json(
      { error: error instanceof Error ? error.message : "Invalid model configuration" },
      { status: 500, headers: noStoreHeaders },
    );
  }
}
