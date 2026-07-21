export type ConnectionPhase =
  | "idle"
  | "requesting"
  | "connecting"
  | "connected"
  | "syncing"
  | "disconnecting"
  | "error";

export type MetricKey = "temperature" | "humidity" | "soilRaw" | "lightLux";

export interface LiveReading {
  deviceId: string;
  temperature: number | null;
  humidity: number | null;
  soilRaw: number;
  lightLux: number | null;
  receivedAt: number;
}

export interface HistoryReading {
  key: string;
  deviceId: string;
  sequence: number;
  recordedAt: number;
  timestampEstimated: boolean;
  soilRaw: number;
  temperature: number | null;
  humidity: number | null;
  lightLux: number | null;
}

export interface DeviceSyncState {
  deviceId: string;
  displayName: string;
  lastSequence: number;
  readingCount: number;
  lastSyncedAt: number;
}

export interface SyncProgress {
  phase: "idle" | "preparing" | "downloading" | "saving" | "complete" | "error";
  receivedInBatch: number;
  savedTotal: number;
  remaining: number | null;
  newestSequence: number | null;
  message: string;
}

export interface ToolInvocation {
  id: string;
  providerCallId: string;
  toolName: string;
  summary: string;
  argumentsJson: string;
  resultJson: string;
  executedAt: number;
}

export type ChatRole = "user" | "assistant";

export interface ChatMessage {
  id: string;
  role: ChatRole;
  text: string;
  createdAt: number;
  toolInvocations: ToolInvocation[];
  pending?: boolean;
  error?: boolean;
}

export interface ConversationRecord {
  id: string;
  kind: "text" | "voice";
  deviceId: string | null;
  title: string;
  createdAt: number;
  updatedAt: number;
  messages: ChatMessage[];
}

export interface MetricStatistics {
  average: number | null;
  minimum: number | null;
  maximum: number | null;
}

export interface HistorySummary {
  readingCount: number;
  estimatedTimestampCount: number;
  firstReading: HistoryReading | null;
  lastReading: HistoryReading | null;
  metrics: Record<MetricKey, MetricStatistics>;
}

export interface SeriesPoint {
  bucketStart: number;
  bucketEnd: number;
  partial: boolean;
  readingCount: number;
  estimatedTimestampCount: number;
  metrics: Record<MetricKey, MetricStatistics>;
}

export interface ModelAvailability {
  chat: {
    configured: boolean;
    model: string;
    providerLabel: string;
  };
  realtime: {
    configured: boolean;
    model: string;
    providerLabel: string;
    voice: string;
    configurationError?: string;
  };
}
