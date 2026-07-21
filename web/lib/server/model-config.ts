function value(name: string, fallback = ""): string {
  return (process.env[name] ?? fallback).trim();
}

export function chatConfiguration() {
  const baseURL = value("PLANTTALK_CHAT_BASE_URL", "https://api.openai.com/v1");
  const model = value("PLANTTALK_CHAT_MODEL", "gpt-4o-mini");
  const apiKey = value("PLANTTALK_CHAT_API_KEY") || value("OPENAI_API_KEY");
  let parsed: URL;
  try {
    parsed = new URL(baseURL);
  } catch {
    throw new Error("PLANTTALK_CHAT_BASE_URL is invalid");
  }
  if (parsed.protocol !== "https:" && parsed.hostname !== "127.0.0.1" && parsed.hostname !== "localhost") {
    throw new Error("Chat model URL must use HTTPS");
  }
  const providerLabel = parsed.hostname.includes("openai.com")
    ? "OpenAI"
    : parsed.hostname.includes("aliyuncs.com")
      ? "Bailian"
      : parsed.hostname.includes("deepseek.com")
        ? "DeepSeek"
        : parsed.hostname;
  return { baseURL: parsed, model, apiKey, providerLabel };
}

export function chatCompletionURL(baseURL: URL): URL {
  const path = baseURL.pathname.replace(/\/+$/, "");
  if (path.endsWith("/chat/completions")) return baseURL;
  const next = new URL(baseURL);
  next.pathname = `${path}/chat/completions`.replace(/\/+/g, "/");
  return next;
}

const qwenRealtimeRegions = ["cn-beijing", "ap-southeast-1"] as const;

export function qwenRealtimeWebRTCURL(workspaceID: string, region: string): URL {
  const normalizedWorkspaceID = workspaceID.trim();
  if (!/^[A-Za-z0-9_-]+$/.test(normalizedWorkspaceID)) {
    throw new Error("PLANTTALK_REALTIME_WORKSPACE_ID is invalid");
  }
  if (!qwenRealtimeRegions.includes(region as (typeof qwenRealtimeRegions)[number])) {
    throw new Error("PLANTTALK_REALTIME_REGION only supports cn-beijing or ap-southeast-1");
  }
  return new URL(
    `https://${normalizedWorkspaceID}.${region}.maas.aliyuncs.com/api/v1/webrtc/realtime`,
  );
}

export function realtimeConfiguration() {
  const provider = value("PLANTTALK_REALTIME_PROVIDER", "openai");
  const configuredBaseURL = value("PLANTTALK_REALTIME_BASE_URL");
  const workspaceID = value("PLANTTALK_REALTIME_WORKSPACE_ID");
  const region = value("PLANTTALK_REALTIME_REGION", "cn-beijing");
  const model = value("PLANTTALK_REALTIME_MODEL", "gpt-4o-realtime-preview");
  const voice = value("PLANTTALK_REALTIME_VOICE", "alloy");
  const apiKey =
    value("PLANTTALK_REALTIME_API_KEY") ||
    value("DASHSCOPE_API_KEY") ||
    (provider === "openai" ? value("OPENAI_API_KEY") : "");

  let baseURL: URL | null = null;
  let configurationError = "";
  if (configuredBaseURL) {
    try {
      baseURL = new URL(configuredBaseURL);
    } catch {
      throw new Error("PLANTTALK_REALTIME_BASE_URL is invalid");
    }
  } else if (provider === "qwen" && workspaceID) {
    baseURL = qwenRealtimeWebRTCURL(workspaceID, region);
  } else if (provider === "openai") {
    baseURL = new URL("https://api.openai.com/v1/realtime");
  }

  if (baseURL && baseURL.protocol !== "https:") {
    throw new Error("Realtime model URL must use HTTPS");
  }
  if (provider === "qwen" && baseURL?.hostname === "dashscope.aliyuncs.com") {
    configurationError =
      "Bailian WebRTC requires a workspace-specific address; please configure PLANTTALK_REALTIME_WORKSPACE_ID";
  } else if (provider === "qwen" && !baseURL) {
    configurationError =
      "Realtime voice is missing Bailian Workspace ID; please configure PLANTTALK_REALTIME_WORKSPACE_ID";
  } else if (!baseURL) {
    configurationError = "Realtime voice is missing PLANTTALK_REALTIME_BASE_URL";
  }

  return {
    provider,
    baseURL,
    model,
    voice,
    apiKey,
    configurationError,
    providerLabel: provider === "qwen" ? "Qwen Realtime" : "OpenAI Realtime",
  };
}
