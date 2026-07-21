"use client";

import {
  AudioLines,
  Bluetooth,
  Bot,
  ChevronRight,
  Database,
  History,
  Leaf,
  LoaderCircle,
  MessageCircle,
  Mic,
  PanelRightClose,
  Plus,
  RefreshCw,
  Send,
  Settings2,
  Square,
  Unplug,
  Volume2,
  VolumeX,
  X,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { TrendChart } from "@/components/trend-chart";
import {
  runPlantChat,
  type ChatProtocolMessage,
} from "@/lib/ai/chat-client";
import {
  QwenRealtimeController,
  type QwenRealtimeSnapshot,
} from "@/lib/ai/realtime-qwen";
import { PLANT_SYSTEM_PROMPT } from "@/lib/ai/tool-catalog";
import {
  containsExplicitImmediateSampleRequest,
  PlantToolExecutor,
  toolDisplayName,
} from "@/lib/ai/tool-executor";
import {
  PlantBluetoothController,
  type BluetoothSnapshot,
  type SyncAudit,
} from "@/lib/ble/web-bluetooth";
import {
  commitHistoryBatch,
  getConversations,
  getHistoryReadings,
  saveConversation,
  deleteConversation,
} from "@/lib/db/plant-db";
import type {
  ChatMessage,
  ConversationRecord,
  HistoryReading,
  LiveReading,
  MetricKey,
  ModelAvailability,
  ToolInvocation,
} from "@/lib/types";

type WorkspaceSection = "overview" | "readings" | "textHistory" | "voiceHistory";
type AssistantMode = "text" | "voice";

const initialBluetoothSnapshot: BluetoothSnapshot = {
  phase: "idle",
  deviceId: null,
  deviceName: null,
  liveReading: null,
  sync: {
    phase: "idle",
    receivedInBatch: 0,
    savedTotal: 0,
    remaining: null,
    newestSequence: null,
    message: "Waiting for connection",
  },
  audit: null,
  error: null,
};

const initialVoiceSnapshot: QwenRealtimeSnapshot = {
  phase: "idle",
  muted: false,
  userSpeaking: false,
  assistantSpeaking: false,
  error: null,
};

const metricMeta: Record<
  MetricKey,
  { label: string; shortLabel: string; unit: string; className: string }
> = {
  temperature: { label: "Temperature", shortLabel: "Temp", unit: "°C", className: "temperature" },
  humidity: { label: "Humidity", shortLabel: "Humidity", unit: "%", className: "humidity" },
  soilRaw: { label: "Soil ADC", shortLabel: "Soil", unit: "", className: "soil" },
  lightLux: { label: "Light", shortLabel: "Light", unit: " lux", className: "light" },
};

function createId(): string {
  return crypto.randomUUID();
}

function formatMetric(value: number | null | undefined, metric: MetricKey): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return "—";
  if (metric === "soilRaw" || metric === "lightLux") return Math.round(value).toLocaleString("en-US");
  return value.toFixed(1);
}

function formatDate(timestamp: number, includeDate = false): string {
  return new Intl.DateTimeFormat("en-US", {
    ...(includeDate ? { month: "numeric", day: "numeric" } : {}),
    hour: "2-digit",
    minute: "2-digit",
  }).format(timestamp);
}

function relativeTime(timestamp: number): string {
  const seconds = Math.max(0, Math.round((Date.now() - timestamp) / 1000));
  if (seconds < 10) return "Just now";
  if (seconds < 60) return `${seconds}s ago`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ago`;
  if (seconds < 86_400) return `${Math.floor(seconds / 3600)}h ago`;
  return formatDate(timestamp, true);
}

function demoHistory(): HistoryReading[] {
  const end = Date.now();
  return Array.from({ length: 48 }, (_, index) => {
    const angle = index / 6;
    const sequence = index + 1;
    return {
      key: `demo-device:${sequence.toString(16).padStart(8, "0")}`,
      deviceId: "demo-device",
      sequence,
      recordedAt: end - (47 - index) * 5 * 60_000,
      timestampEstimated: false,
      temperature: 23.7 + Math.sin(angle) * 1.3,
      humidity: 61 + Math.cos(angle * 0.8) * 4.2,
      soilRaw: Math.round(2135 + Math.sin(angle * 0.42) * 80),
      lightLux: Math.max(18, Math.round(360 + Math.sin(angle - 1.8) * 310)),
    };
  });
}

class ToolRuntimeContext {
  private demoMode = false;
  private demoReading: LiveReading | null = null;
  private onDemoReading: ((reading: LiveReading) => void) | null = null;
  immediateAuthorized = false;

  constructor(private readonly bluetooth: PlantBluetoothController) {}

  updateDemo(
    enabled: boolean,
    reading: LiveReading | null,
    onReading: (reading: LiveReading) => void,
  ) {
    this.demoMode = enabled;
    this.demoReading = reading;
    this.onDemoReading = onReading;
  }

  setImmediateAuthorized(allowed: boolean) {
    this.immediateAuthorized = allowed;
  }

  deviceId(): string | null {
    return this.demoMode ? "demo-device" : this.bluetooth.currentSnapshot.deviceId;
  }

  liveReading(): LiveReading | null {
    return this.demoMode ? this.demoReading : this.bluetooth.currentSnapshot.liveReading;
  }

  async requestImmediateReading(): Promise<LiveReading> {
    if (!this.demoMode) return this.bluetooth.requestImmediateReading();
    const current = this.demoReading;
    const next: LiveReading = {
      deviceId: "demo-device",
      temperature: (current?.temperature ?? 24) + 0.1,
      humidity: current?.humidity ?? 62,
      soilRaw: current?.soilRaw ?? 2140,
      lightLux: current?.lightLux ?? 410,
      receivedAt: Date.now(),
    };
    this.demoReading = next;
    this.onDemoReading?.(next);
    return next;
  }
}

function protocolMessages(messages: ChatMessage[]): ChatProtocolMessage[] {
  const groups: ChatProtocolMessage[][] = [];
  // Keep a bounded recent window while preserving complete tool-call/result
  // groups. The local conversation itself remains fully persisted.
  for (const message of messages.filter((item) => !item.pending).slice(-24)) {
    if (message.role === "user") {
      groups.push([{ role: "user", content: message.text }]);
      continue;
    }
    const group: ChatProtocolMessage[] = [];
    if (message.toolInvocations.length > 0) {
      group.push({
        role: "assistant",
        content: null,
        tool_calls: message.toolInvocations.map((invocation) => ({
          id: invocation.providerCallId,
          type: "function",
          function: {
            name: invocation.toolName,
            arguments: invocation.argumentsJson,
          },
        })),
      });
      for (const invocation of message.toolInvocations) {
        group.push({
          role: "tool",
          tool_call_id: invocation.providerCallId,
          content: invocation.resultJson,
        });
      }
    }
    if (message.text.trim()) group.push({ role: "assistant", content: message.text });
    if (group.length > 0) groups.push(group);
  }
  while (groups.reduce((count, group) => count + group.length, 0) > 72) groups.shift();
  return groups.flat();
}

function PlantIllustration({ connected }: { connected: boolean }) {
  return (
    <div className="plant-illustration" aria-label="Illustration of a green plant by the window" role="img">
      <div className="plant-aura" />
      <svg viewBox="0 0 260 330" aria-hidden="true">
        <defs>
          <linearGradient id="leaf-main" x1="0" y1="0" x2="1" y2="1">
            <stop offset="0" stopColor="#8ad2a4" />
            <stop offset="1" stopColor="#347a55" />
          </linearGradient>
          <linearGradient id="pot-main" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0" stopColor="#d5a076" />
            <stop offset="1" stopColor="#a86c4d" />
          </linearGradient>
        </defs>
        <path d="M130 250 C128 196 130 142 126 74" className="plant-stem" />
        <path d="M127 184 C101 158 76 139 48 128" className="plant-stem thin" />
        <path d="M130 157 C152 129 178 109 207 101" className="plant-stem thin" />
        <path d="M126 121 C103 101 88 79 76 51" className="plant-stem thin" />
        <path d="M128 102 C151 83 168 60 178 34" className="plant-stem thin" />
        <path d="M47 128 C46 91 73 75 105 88 C105 118 84 139 47 128Z" fill="url(#leaf-main)" />
        <path d="M207 101 C205 65 180 53 151 69 C153 98 176 115 207 101Z" fill="url(#leaf-main)" />
        <path d="M77 51 C84 19 112 15 132 37 C122 64 100 72 77 51Z" fill="url(#leaf-main)" />
        <path d="M178 34 C173 8 148 -3 127 13 C132 40 151 51 178 34Z" fill="url(#leaf-main)" />
        <path d="M128 184 C154 160 183 157 207 174 C198 207 165 216 128 184Z" fill="url(#leaf-main)" />
        <ellipse cx="130" cy="251" rx="57" ry="15" fill="#7f4d3a" opacity=".35" />
        <path d="M76 250 H184 L171 313 Q130 326 89 313Z" fill="url(#pot-main)" />
        <path d="M70 245 Q130 231 190 245 L184 263 Q130 277 76 263Z" fill="#cf9167" />
      </svg>
      <span className={`plant-connection-orbit ${connected ? "is-connected" : ""}`}>
        <Bluetooth size={14} /> {connected ? "Sensor Online" : "Waiting for Sensor"}
      </span>
    </div>
  );
}

function ToolDisclosure({ invocation }: { invocation: ToolInvocation }) {
  let result: unknown = invocation.resultJson;
  try {
    result = JSON.parse(invocation.resultJson);
  } catch {
    // Keep a malformed provider response visible as plain text.
  }
  return (
    <details className="tool-disclosure">
      <summary>
        <Bot size={14} /> Queried: {toolDisplayName(invocation.toolName)}
        <ChevronRight size={13} className="disclosure-chevron" />
      </summary>
      <div className="tool-detail">
        <strong>{invocation.summary}</strong>
        <pre>{JSON.stringify(result, null, 2)}</pre>
      </div>
    </details>
  );
}

function SyncAuditPanel({ audit }: { audit: SyncAudit }) {
  const items = [
    ["Requested Cursor", audit.requestedCursor.toLocaleString("en-US")],
    ["First Retained Sequence", audit.firstRetainedSequence?.toLocaleString("en-US") ?? "No records"],
    ["ESP32 Newest Sequence", audit.newestSequence?.toLocaleString("en-US") ?? "—"],
    ["Durable Final Sequence", audit.durableFinalSequence.toLocaleString("en-US")],
    ["New Unique Records Committed", audit.committedUniqueRecordCount.toLocaleString("en-US")],
    ["Inferred Sequence Gaps", audit.inferredSequenceGaps.toLocaleString("en-US")],
    ["CRC Failures", audit.crcFailures.toLocaleString("en-US")],
    ["Terminal Remaining", audit.terminalRemainingCount?.toLocaleString("en-US") ?? "—"],
  ];
  return (
    <section className="audit-panel" aria-label="History Sync Audit Results">
      <div className="section-heading compact">
        <div>
          <span className="eyebrow">Sync Evidence</span>
          <h3>{audit.requestedCursor === 0 ? "ESP32 Full Records Audit" : "Incremental Sync Audit"}</h3>
        </div>
        <span className="verified-pill">ACK after Commit</span>
      </div>
      <dl className="audit-grid">
        {items.map(([label, value]) => (
          <div key={label}>
            <dt>{label}</dt>
            <dd>{value}</dd>
          </div>
        ))}
      </dl>
    </section>
  );
}

export function PlantWorkspace() {
  const controller = useMemo(() => new PlantBluetoothController(), []);
  const [bluetooth, setBluetooth] = useState<BluetoothSnapshot>(initialBluetoothSnapshot);
  const [demo, setDemo] = useState(false);
  const [demoLive, setDemoLive] = useState<LiveReading | null>(null);
  const [history, setHistory] = useState<HistoryReading[]>([]);
  const [section, setSection] = useState<WorkspaceSection>("overview");
  const [assistantMode, setAssistantMode] = useState<AssistantMode>("text");
  const [assistantDrawer, setAssistantDrawer] = useState(false);
  const [selectedMetric, setSelectedMetric] = useState<MetricKey>("temperature");
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [operationError, setOperationError] = useState<string | null>(null);
  const [availability, setAvailability] = useState<ModelAvailability | null>(null);
  const [conversations, setConversations] = useState<ConversationRecord[]>([]);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const messagesRef = useRef<ChatMessage[]>([]);
  const [conversationId, setConversationId] = useState("");
  const [conversationCreatedAt, setConversationCreatedAt] = useState(0);
  const [input, setInput] = useState("");
  const [sending, setSending] = useState(false);
  const [voiceSnapshot, setVoiceSnapshot] = useState(initialVoiceSnapshot);
  const [voiceMessages, setVoiceMessages] = useState<ChatMessage[]>([]);
  const [voiceTools, setVoiceTools] = useState<ToolInvocation[]>([]);
  const voiceMessagesRef = useRef<ChatMessage[]>([]);
  const voiceToolsRef = useRef<ToolInvocation[]>([]);
  const [voiceController, setVoiceController] = useState<QwenRealtimeController | null>(null);
  const sendAbort = useRef<AbortController | null>(null);
  const effectiveLive = demo ? demoLive : bluetooth.liveReading;
  const effectiveConnected = demo || ["connected", "syncing"].includes(bluetooth.phase);
  const toolRuntime = useMemo(() => new ToolRuntimeContext(controller), [controller]);

  const executor = useMemo(
    () =>
      new PlantToolExecutor({
        deviceId: () => toolRuntime.deviceId(),
        liveReading: () => toolRuntime.liveReading(),
        isImmediateRequestAuthorized: () => toolRuntime.immediateAuthorized,
        requestImmediateReading: () => toolRuntime.requestImmediateReading(),
      }),
    [toolRuntime],
  );

  const refreshConversations = useCallback(async () => {
    try {
      setConversations(await getConversations());
    } catch {
      // IndexedDB history is helpful but should never make the dashboard fail.
    }
  }, []);

  const loadHistory = useCallback(async (deviceId: string) => {
    const rows = await getHistoryReadings(deviceId, {
      newestFirst: false,
      limit: 100_000,
    });
    setHistory(rows);
  }, []);

  useEffect(() => {
    toolRuntime.updateDemo(demo, demoLive, setDemoLive);
  }, [demo, demoLive, toolRuntime]);

  useEffect(() => {
    const unsubscribe = controller.subscribe(setBluetooth);
    void fetch("/api/config", { cache: "no-store" })
      .then(async (response) => {
        if (!response.ok) throw new Error("Failed to read configuration");
        return (await response.json()) as ModelAvailability;
      })
      .then(setAvailability)
      .catch(() => setAvailability(null));
    queueMicrotask(() => {
      void refreshConversations();
      const params = new URLSearchParams(window.location.search);
      if (params.get("demo") === "1") {
        const rows = demoHistory();
        const latest = rows.at(-1)!;
        setDemo(true);
        setHistory(rows);
        setDemoLive({
          deviceId: "demo-device",
          temperature: latest.temperature,
          humidity: latest.humidity,
          soilRaw: latest.soilRaw,
          lightLux: latest.lightLux,
          receivedAt: Date.now(),
        });
        void commitHistoryBatch("demo-device", "Demo Sensor", rows, latest.sequence);
      }
    });

    return () => {
      unsubscribe();
      sendAbort.current?.abort();
      voiceController?.stop("user");
      void controller.disconnect();
    };
    // The voice controller is explicitly stopped when replaced; including it
    // here would disconnect an active session on every transcript render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [controller, refreshConversations]);

  useEffect(() => {
    if (demo || !bluetooth.deviceId) return;
    if (bluetooth.sync.phase === "complete" || bluetooth.phase === "connected") {
      queueMicrotask(() => {
        void loadHistory(bluetooth.deviceId!).catch((error) =>
          setOperationError(error instanceof Error ? error.message : "Failed to read history records"),
        );
      });
    }
  }, [bluetooth.deviceId, bluetooth.phase, bluetooth.sync.phase, demo, loadHistory]);

  useEffect(() => {
    return () => voiceController?.stop("user");
  }, [voiceController]);

  const replaceMessage = useCallback((id: string, patch: Partial<ChatMessage>) => {
    setMessages((current) => {
      const next = current.map((message) =>
        message.id === id ? { ...message, ...patch } : message,
      );
      messagesRef.current = next;
      return next;
    });
  }, []);

  const persistTextConversation = useCallback(
    async (nextMessages: ChatMessage[], id: string, createdAt: number) => {
      const firstUser = nextMessages.find((message) => message.role === "user")?.text.trim();
      await saveConversation({
        id,
        kind: "text",
        deviceId: toolRuntime.deviceId(),
        title: firstUser ? firstUser.slice(0, 28) : "New Conversation",
        createdAt,
        updatedAt: Date.now(),
        messages: nextMessages,
      });
      await refreshConversations();
    },
    [refreshConversations, toolRuntime],
  );

  const connect = async () => {
    if (demo) {
      window.location.href = "/";
      return;
    }
    setBusy(true);
    setOperationError(null);
    try {
      const audit = await controller.connectAndSync();
      if (controller.currentSnapshot.deviceId) await loadHistory(controller.currentSnapshot.deviceId);
      if (audit.crcFailures > 0) setOperationError("Sync complete, but CRC failures were detected in records");
    } catch (error) {
      setOperationError(error instanceof Error ? error.message : "ESP32 connection failed");
    } finally {
      setBusy(false);
    }
  };

  const disconnect = async () => {
    setBusy(true);
    voiceController?.stop("user");
    await controller.disconnect();
    setHistory([]);
    setBusy(false);
  };

  const syncHistory = async (fromZero: boolean) => {
    if (!effectiveConnected || demo) return;
    setBusy(true);
    setOperationError(null);
    try {
      await controller.synchronizeHistory(fromZero);
      if (controller.currentSnapshot.deviceId) await loadHistory(controller.currentSnapshot.deviceId);
    } catch (error) {
      setOperationError(error instanceof Error ? error.message : "History sync failed");
    } finally {
      setBusy(false);
    }
  };

  const newTextConversation = () => {
    sendAbort.current?.abort();
    const id = createId();
    setConversationId(id);
    setConversationCreatedAt(Date.now());
    setMessages([]);
    messagesRef.current = [];
    setAssistantMode("text");
    setAssistantDrawer(true);
  };

  const sendText = async () => {
    const text = input.trim();
    if (!text || sending) return;
    const id = conversationId || createId();
    const createdAt = conversationCreatedAt || Date.now();
    if (!conversationId) setConversationId(id);
    if (!conversationCreatedAt) setConversationCreatedAt(createdAt);
    const userMessage: ChatMessage = {
      id: createId(),
      role: "user",
      text,
      createdAt: Date.now(),
      toolInvocations: [],
    };
    const assistantId = createId();
    const pending: ChatMessage = {
      id: assistantId,
      role: "assistant",
      text: "",
      createdAt: Date.now(),
      toolInvocations: [],
      pending: true,
    };
    const baseMessages = [...messagesRef.current, userMessage];
    const visible = [...baseMessages, pending];
    setInput("");
    setMessages(visible);
    messagesRef.current = visible;
    setSending(true);
    toolRuntime.setImmediateAuthorized(containsExplicitImmediateSampleRequest(text));
    const abort = new AbortController();
    sendAbort.current = abort;
    void persistTextConversation(baseMessages, id, createdAt);

    try {
      const result = await runPlantChat({
        conversationId: id,
        messages: protocolMessages(baseMessages),
        executor,
        signal: abort.signal,
        onText: (draft) => replaceMessage(assistantId, { text: draft }),
        onToolInvocations: (tools) =>
          replaceMessage(assistantId, { toolInvocations: [...tools] }),
      });
      replaceMessage(assistantId, {
        text: result.finalText,
        toolInvocations: result.toolInvocations,
        pending: false,
        error: false,
      });
      const finalMessages = messagesRef.current.map((message) =>
        message.id === assistantId
          ? {
              ...message,
              text: result.finalText,
              toolInvocations: result.toolInvocations,
              pending: false,
              error: false,
            }
          : message,
      );
      setMessages(finalMessages);
      messagesRef.current = finalMessages;
      await persistTextConversation(finalMessages, id, createdAt);
    } catch (error) {
      const aborted = error instanceof DOMException && error.name === "AbortError";
      const partial = messagesRef.current.find((message) => message.id === assistantId)?.text.trim();
      
      if (aborted && !partial) {
        const finalMessages = messagesRef.current.filter(
          (message) => message.id !== assistantId && message.id !== userMessage.id
        );
        setMessages(finalMessages);
        messagesRef.current = finalMessages;
        if (finalMessages.length === 0) {
          await deleteConversation(id);
          setConversationId("");
          setConversationCreatedAt(0);
          await refreshConversations();
        } else {
          await persistTextConversation(finalMessages, id, createdAt);
        }
      } else {
        replaceMessage(assistantId, {
          text: partial || (aborted ? "Stopped this response." : "Could not connect to the model. Please check your local configuration and try again."),
          pending: false,
          error: !aborted,
        });
        const finalMessages = messagesRef.current.map((message) =>
          message.id === assistantId
            ? {
                ...message,
                text:
                  partial ||
                  (aborted ? "Stopped this response." : "Could not connect to the model. Please check your local configuration and try again."),
                pending: false,
                error: !aborted,
              }
            : message,
        );
        setMessages(finalMessages);
        messagesRef.current = finalMessages;
        await persistTextConversation(finalMessages, id, createdAt);
        if (!aborted) setOperationError(error instanceof Error ? error.message : "Model request failed");
      }
    } finally {
      setSending(false);
      toolRuntime.setImmediateAuthorized(false);
      sendAbort.current = null;
    }
  };

  const startVoice = async () => {
    if (voiceController && voiceSnapshot.phase !== "idle" && voiceSnapshot.phase !== "error") {
      setAssistantDrawer(true);
      return;
    }
    if (!availability?.realtime.configured) {
      setOperationError(
        availability?.realtime.configurationError || "Local service realtime voice API Key is not configured",
      );
      return;
    }
    setVoiceMessages([]);
    setVoiceTools([]);
    voiceMessagesRef.current = [];
    voiceToolsRef.current = [];
    const voiceConversationId = createId();
    const voiceCreatedAt = Date.now();
    const controllerInstance = new QwenRealtimeController({
      executor,
      voice: availability.realtime.voice,
      instructions: PLANT_SYSTEM_PROMPT,
      onState: setVoiceSnapshot,
      onUserTranscript: ({ text, final }) => {
        setVoiceMessages((current) => {
          const draftId = "voice-user-draft";
          const withoutDraft = current.filter((message) => message.id !== draftId);
          if (!text.trim()) {
            voiceMessagesRef.current = withoutDraft;
            return withoutDraft;
          }
          const transcriptMessage: ChatMessage = {
            id: final ? createId() : draftId,
            role: "user",
            text,
            createdAt: Date.now(),
            toolInvocations: [],
            pending: !final,
          };
          const next = [...withoutDraft, transcriptMessage];
          voiceMessagesRef.current = next;
          return next;
        });
      },
      onAssistantTranscript: ({ text, final }) => {
        setVoiceMessages((current) => {
          const draftId = "voice-assistant-draft";
          const withoutDraft = current.filter((message) => message.id !== draftId);
          if (!text.trim()) {
            voiceMessagesRef.current = withoutDraft;
            return withoutDraft;
          }
          const transcriptMessage: ChatMessage = {
            id: final ? createId() : draftId,
            role: "assistant",
            text,
            createdAt: Date.now(),
            toolInvocations: [],
            pending: !final,
          };
          const next = [...withoutDraft, transcriptMessage];
          voiceMessagesRef.current = next;
          return next;
        });
      },
      onTool: (tool) =>
        setVoiceTools((current) => {
          const next = [...current, tool];
          voiceToolsRef.current = next;
          return next;
        }),
      onError: (error) => setOperationError(error.message),
      onEnded: () => {
        setVoiceSnapshot(initialVoiceSnapshot);
        const completed = voiceMessagesRef.current.filter((message) => !message.pending);
        if (completed.length === 0) return;
        const tools = voiceToolsRef.current;
        let attached = tools.length === 0;
        const persisted = completed.map((message) => {
          if (!attached && message.role === "assistant") {
            attached = true;
            return { ...message, toolInvocations: tools };
          }
          return message;
        });
        if (!attached) {
          persisted.push({
            id: createId(),
            role: "assistant",
            text: "",
            createdAt: Date.now(),
            toolInvocations: tools,
          });
        }
        const firstUser = persisted.find((message) => message.role === "user")?.text.trim();
        void saveConversation({
          id: voiceConversationId,
          kind: "voice",
          deviceId: toolRuntime.deviceId(),
          title: firstUser ? firstUser.slice(0, 28) : "Realtime Voice Conversation",
          createdAt: voiceCreatedAt,
          updatedAt: Date.now(),
          messages: persisted,
        }).then(refreshConversations);
      },
    });
    setVoiceController(controllerInstance);
    setAssistantMode("voice");
    setAssistantDrawer(true);
    await controllerInstance.start();
  };

  const loadConversation = (conversation: ConversationRecord) => {
    if (conversation.kind === "text") {
      setConversationId(conversation.id);
      setConversationCreatedAt(conversation.createdAt);
      setMessages(conversation.messages);
      messagesRef.current = conversation.messages;
      setAssistantMode("text");
    } else {
      setVoiceMessages(conversation.messages);
      setAssistantMode("voice");
    }
    setAssistantDrawer(true);
  };

  const chooseSection = (next: WorkspaceSection) => {
    setSection(next);
    if (next === "textHistory") {
      setAssistantMode("text");
      setAssistantDrawer(true);
    }
    if (next === "voiceHistory") {
      setAssistantMode("voice");
      setAssistantDrawer(true);
    }
  };

  const sync = demo
    ? {
        ...initialBluetoothSnapshot.sync,
        phase: "complete" as const,
        savedTotal: history.length,
        remaining: 0,
        newestSequence: history.at(-1)?.sequence ?? 0,
        message: "Demo data is ready",
      }
    : bluetooth.sync;
  const audit = demo
    ? ({
        requestedCursor: 0,
        firstRetainedSequence: 1,
        newestSequence: history.at(-1)?.sequence ?? 0,
        durableFinalSequence: history.at(-1)?.sequence ?? 0,
        committedUniqueRecordCount: history.length,
        inferredSequenceGaps: 0,
        crcFailures: 0,
        terminalRemainingCount: 0,
      } satisfies SyncAudit)
    : bluetooth.audit;
  const newlySyncedCount = demo ? 0 : (audit?.committedUniqueRecordCount ?? 0);
  const existingDbCount = Math.max(0, sync.savedTotal - newlySyncedCount);
  const remainingCount = sync.remaining ?? 0;
  const totalEstimatedAfterSync = existingDbCount + newlySyncedCount + remainingCount;

  const existingRatio = totalEstimatedAfterSync > 0 ? existingDbCount / totalEstimatedAfterSync : 0;
  const newRatio = totalEstimatedAfterSync > 0 ? newlySyncedCount / totalEstimatedAfterSync : 0;


  const activeConversations = conversations.filter((conversation) =>
    section === "voiceHistory" ? conversation.kind === "voice" : conversation.kind === "text",
  );

  return (
    <div className="app-shell">
      <nav className="side-nav" aria-label="Workspace navigation">
        <div className="brand-mark" aria-label="Plant Sensing Workspace">
          <Leaf size={22} />
        </div>
        <div className="nav-section">
          <span className="nav-label">Workspace</span>
          <button className={section === "overview" ? "active" : ""} onClick={() => chooseSection("overview")}>
            <History size={18} /> <span>Overview</span>
          </button>
        </div>
        <div className="nav-section">
          <span className="nav-label">History</span>
          <button className={section === "readings" ? "active" : ""} onClick={() => chooseSection("readings")}>
            <Database size={18} /> <span>ESP32 Data</span>
            <small>{history.length || ""}</small>
          </button>
          <button className={section === "textHistory" ? "active" : ""} onClick={() => chooseSection("textHistory")}>
            <MessageCircle size={18} /> <span>Text Chat</span>
          </button>
          <button className={section === "voiceHistory" ? "active" : ""} onClick={() => chooseSection("voiceHistory")}>
            <AudioLines size={18} /> <span>Realtime Voice</span>
          </button>
        </div>
        <div className="nav-spacer" />
        <div className="local-only-note">
          <span className="status-dot" />
          <div><strong>Local Only</strong><small>Keys do not leave server</small></div>
        </div>
      </nav>

      <main className="workspace">
        <header className="workspace-toolbar">
          <div className="plant-identity">
            <span className="eyebrow">Current Plant</span>
            <h1>Window Plant</h1>
            <span className="last-seen">
              {effectiveLive ? `Last reading ${relativeTime(effectiveLive.receivedAt)}` : "No real-time readings received yet"}
            </span>
          </div>
          <div className="toolbar-actions">
            {effectiveConnected && !demo && (
              <button className="secondary-action" disabled={busy} onClick={() => void syncHistory(false)}>
                <RefreshCw size={16} className={sync.phase === "downloading" ? "spin" : ""} />
                <span>Sync</span>
              </button>
            )}
            {effectiveConnected ? (
              <button className="connection-button connected" disabled={busy} onClick={() => void (demo ? connect() : disconnect())}>
                {demo ? <X size={17} /> : <Unplug size={17} />}
                <span>{demo ? "Exit Demo" : bluetooth.deviceName ?? "Disconnect ESP32"}</span>
              </button>
            ) : (
              <button className="connection-button" disabled={busy} onClick={() => void connect()}>
                {busy ? <LoaderCircle size={17} className="spin" /> : <Bluetooth size={17} />}
                <span>{busy ? "Connecting..." : "Connect ESP32"}</span>
              </button>
            )}
            <button className="icon-button assistant-toggle" onClick={() => setAssistantDrawer(true)} aria-label="Open Assistant">
              <MessageCircle size={18} />
            </button>
            <div className="settings-anchor">
              <button className="icon-button" onClick={() => setSettingsOpen((value) => !value)} aria-label="Settings" aria-expanded={settingsOpen}>
                <Settings2 size={18} />
              </button>
              {settingsOpen && (
                <div className="settings-popover" role="dialog" aria-label="Local model configuration">
                  <div className="popover-heading"><strong>Local Services</strong><button onClick={() => setSettingsOpen(false)} aria-label="Close Settings"><X size={16} /></button></div>
                  <p>API Keys are only read from the server environment and are not saved in the browser.</p>
                  <div className="config-row"><span>Text Model</span><strong>{availability?.chat.model ?? "Loading..."}</strong><i className={availability?.chat.configured ? "ready" : ""}>{availability?.chat.configured ? "Configured" : "Not Configured"}</i></div>
                  <div className="config-row" title={availability?.realtime.configurationError}><span>Realtime Voice</span><strong>{availability?.realtime.model ?? "Loading..."}</strong><i className={availability?.realtime.configured ? "ready" : ""}>{availability?.realtime.configured ? "Configured" : "Not Configured"}</i></div>
                  <small>Services bound to 127.0.0.1; ESP32 connection must be explicitly selected.</small>
                </div>
              )}
            </div>
          </div>
        </header>

        {(operationError || bluetooth.error) && (
          <div className="operation-banner" role="alert">
            <span>{operationError || bluetooth.error}</span>
            <button onClick={() => setOperationError(null)} aria-label="Close Alert"><X size={15} /></button>
          </div>
        )}

        {section === "overview" && (
          <div className="overview-content">
            <section className="overview-top">
              <PlantIllustration connected={effectiveConnected} />
              <div className="sensor-area">
                <div className="section-heading">
                  <div><span className="eyebrow">Realtime Environment</span><h2>Right now, I feel</h2></div>
                  <span className={`live-status ${effectiveConnected ? "online" : ""}`} role="status">
                    <span />{effectiveConnected ? "Connected" : "Disconnected"}
                  </span>
                </div>
                <div className="sensor-grid">
                  {(Object.keys(metricMeta) as MetricKey[]).map((metric) => {
                    const meta = metricMeta[metric];
                    const value = effectiveLive?.[metric] ?? null;
                    return (
                      <button key={metric} className={`sensor-card ${meta.className} ${selectedMetric === metric ? "selected" : ""}`} onClick={() => setSelectedMetric(metric)} aria-pressed={selectedMetric === metric}>
                        <span>{meta.label}</span>
                        <strong>{formatMetric(value, metric)}<small>{value === null ? "" : meta.unit}</small></strong>
                        <em>{metric === "soilRaw" ? "Uncalibrated raw value" : effectiveLive ? "Latest reading" : "No readings"}</em>
                      </button>
                    );
                  })}
                </div>
                <div className="sync-strip" role="status">
                  <div>
                    <span>{sync.message}</span>
                    <small>
                      Saved history: {existingDbCount.toLocaleString("en-US")} items
                      {newlySyncedCount > 0 && ` · This sync: ${newlySyncedCount} items`}
                      {sync.remaining !== null && sync.remaining > 0 && ` · Remaining to fetch: ${sync.remaining} items`}
                      {sync.receivedInBatch > 0 && ` (Current batch: ${sync.receivedInBatch}/64)`}
                    </small>
                  </div>
                  <div
                    className="progress-track"
                    role="progressbar"
                    aria-label="History Sync Progress"
                    aria-valuemin={0}
                    aria-valuemax={100}
                    aria-valuenow={Math.round((existingRatio + newRatio) * 100)}
                    aria-valuetext={sync.message}
                    style={{ display: "flex", gap: "2px" }}
                  >
                    {/* Historical data loaded from database */}
                    {existingDbCount > 0 && (
                      <span
                        className="existing-data-progress"
                        style={{
                          width: `${existingRatio * 100}%`,
                          height: "100%",
                          background: "var(--border-strong, #64748b)",
                          opacity: 0.6,
                          borderRadius: "999px",
                          transition: "width 220ms ease",
                        }}
                        title={`Existing history records: ${existingDbCount} items`}
                      />
                    )}
                    {/* Newly synchronized data after connecting via Bluetooth */}
                    {newlySyncedCount > 0 && (
                      <span
                        className="newly-synced-progress"
                        style={{
                          width: `${newRatio * 100}%`,
                          height: "100%",
                          background: "var(--accent)",
                          borderRadius: "999px",
                          transition: "width 220ms ease",
                        }}
                        title={`Newly synced records: ${newlySyncedCount} items`}
                      />
                    )}
                  </div>
                </div>
              </div>
            </section>
            <section className="trend-panel">
              <div className="section-heading compact">
                <div><span className="eyebrow">Recent Trend</span><h2>{metricMeta[selectedMetric].label}</h2></div>
                <span className="sample-count">Last {Math.min(history.length, 72)} samples</span>
              </div>
              <TrendChart readings={history} metric={selectedMetric} />
            </section>
            {audit && <SyncAuditPanel audit={audit} />}
          </div>
        )}

        {section === "readings" && (
          <div className="records-content">
            <div className="page-heading">
              <div><span className="eyebrow">Local IndexedDB</span><h2>ESP32 Historical Data</h2><p>Each batch of data is written atomically before acknowledging the device; disconnecting does not advance uncommitted cursors.</p></div>
              <button className="secondary-action" disabled={!effectiveConnected || busy || demo} onClick={() => void syncHistory(true)}><RefreshCw size={16} /> Audit all retained records from sequence 0</button>
            </div>
            {audit && <SyncAuditPanel audit={audit} />}
            <div className="record-table-wrap">
              <table>
                <caption>Last {Math.min(history.length, 500)} records of the current device, displayed in reverse chronological order</caption>
                <thead><tr><th>Seq</th><th>Local Time</th><th>Temperature</th><th>Humidity</th><th>Soil ADC</th><th>Light</th><th>Time Source</th></tr></thead>
                <tbody>
                  {[...history].reverse().slice(0, 500).map((row) => (
                    <tr key={row.key}><td>{row.sequence.toLocaleString("en-US")}</td><td>{formatDate(row.recordedAt, true)}</td><td>{formatMetric(row.temperature, "temperature")} °C</td><td>{formatMetric(row.humidity, "humidity")} %</td><td>{formatMetric(row.soilRaw, "soilRaw")}</td><td>{formatMetric(row.lightLux, "lightLux")} lux</td><td>{row.timestampEstimated ? "Estimated" : "Device Time"}</td></tr>
                  ))}
                  {history.length === 0 && <tr><td colSpan={7} className="empty-cell">After connecting the ESP32, all history currently readable on the device will be kept here.</td></tr>}
                </tbody>
              </table>
            </div>
          </div>
        )}

        {(section === "textHistory" || section === "voiceHistory") && (
          <div className="conversation-history-content">
            <div className="page-heading">
              <div><span className="eyebrow">Locally Saved</span><h2>{section === "voiceHistory" ? "Realtime Voice History" : "Text Chat History"}</h2><p>Each conversation is bound to the device connected when created; switching plants will not share data.</p></div>
              {section === "textHistory" && <button className="secondary-action" onClick={newTextConversation}><Plus size={16} /> New Chat</button>}
            </div>
            <div className="conversation-list">
              {activeConversations.map((conversation) => (
                <button key={conversation.id} onClick={() => loadConversation(conversation)}>
                  <span className="conversation-kind">{conversation.kind === "voice" ? <AudioLines size={17} /> : <MessageCircle size={17} />}</span>
                  <span><strong>{conversation.title}</strong><small>{conversation.messages.at(-1)?.text || "No transcription"}</small></span>
                  <time>{formatDate(conversation.updatedAt, true)}</time><ChevronRight size={16} />
                </button>
              ))}
              {activeConversations.length === 0 && <div className="empty-history"><Leaf size={28} /><strong>It's quiet here</strong><span>{section === "voiceHistory" ? "Transcription will appear here after you start a realtime voice conversation." : "Ask me a question on the right to start your first conversation."}</span></div>}
            </div>
          </div>
        )}
      </main>

      <aside className={`assistant-panel ${assistantDrawer ? "is-open" : ""}`} aria-label="Plant Assistant">
        <header className="assistant-header">
          <div className="assistant-tabs" role="tablist" aria-label="Chat Mode">
            <button role="tab" aria-selected={assistantMode === "text"} className={assistantMode === "text" ? "active" : ""} onClick={() => setAssistantMode("text")}><MessageCircle size={16} /> Text</button>
            <button role="tab" aria-selected={assistantMode === "voice"} className={assistantMode === "voice" ? "active" : ""} onClick={() => setAssistantMode("voice")}><AudioLines size={16} /> Voice</button>
          </div>
          <button className="mobile-panel-close" onClick={() => setAssistantDrawer(false)} aria-label="Close Assistant"><PanelRightClose size={18} /></button>
        </header>

        {assistantMode === "text" ? (
          <>
            <div className="assistant-title-row"><div><span className="eyebrow">Plant Assistant</span><h2>Chat with Me</h2></div><button onClick={newTextConversation} aria-label="New Text Chat"><Plus size={17} /></button></div>
            <div className="message-scroll" aria-live="polite">
              {messages.length === 0 && <div className="assistant-empty"><div className="assistant-avatar"><Leaf size={24} /></div><strong>What do you want to know?</strong><p>You can ask about current temperature/humidity, trends over a period, or general plant care. Real data is only read from the connected ESP32 and local history.</p><div className="prompt-suggestions"><button onClick={() => setInput("How is my surrounding environment right now?")}>Current environment?</button><button onClick={() => setInput("What was the temperature change in the last 24 hours?")}>Last 24h temp trend</button></div></div>}
              {messages.map((message) => (
                <article key={message.id} className={`message-row ${message.role} ${message.error ? "error" : ""}`}>
                  <div className="message-bubble">
                    {message.text && <p>{message.text}</p>}
                    {message.toolInvocations.map((tool) => <ToolDisclosure key={tool.id} invocation={tool} />)}
                    {message.pending && !message.text && <span className="thinking-dots" aria-label="Thinking"><i /><i /><i /></span>}
                    <time>{formatDate(message.createdAt)}</time>
                  </div>
                </article>
              ))}
            </div>
            <form className="composer" onSubmit={(event) => { event.preventDefault(); void sendText(); }}>
              <label htmlFor="plant-message" className="sr-only">Send a message to the plant</label>
              <textarea id="plant-message" value={input} disabled={voiceSnapshot.phase !== "idle" || sending} onChange={(event) => setInput(event.target.value.slice(0, 12_000))} onKeyDown={(event) => { if (event.key === "Enter" && !event.shiftKey) { event.preventDefault(); void sendText(); } }} rows={1} placeholder={voiceSnapshot.phase !== "idle" ? "Realtime voice in progress, text input temporarily disabled" : "Ask me how I feel right now..."} />
              {sending ? <button type="button" className="send-button stop" onClick={() => sendAbort.current?.abort()} aria-label="Stop Response"><Square size={15} /></button> : <button type="submit" className="send-button" disabled={!input.trim()} aria-label="Send Message"><Send size={17} /></button>}
              <small>Enter to send · Shift + Enter for new line</small>
            </form>
          </>
        ) : (
          <>
            <div className="assistant-title-row"><div><span className="eyebrow">Realtime Voice</span><h2>{voiceSnapshot.phase === "idle" ? "Hear Each Other" : voiceSnapshot.assistantSpeaking ? "Responding..." : voiceSnapshot.userSpeaking ? "Listening..." : "Stay Connected"}</h2></div><span className={`voice-live-dot ${voiceSnapshot.phase === "connected" ? "online" : ""}`} /></div>
            <div className="voice-session">
              <div className={`voice-orb ${voiceSnapshot.userSpeaking ? "speaking" : ""} ${voiceSnapshot.assistantSpeaking ? "responding" : ""}`}><AudioLines size={28} /></div>
              <p>{voiceSnapshot.phase === "idle" ? "Microphone permission is only requested after clicking start. Session ends automatically after 60 seconds of silence." : voiceSnapshot.phase === "requesting-permission" ? "Requesting microphone permission..." : voiceSnapshot.phase === "connecting" || voiceSnapshot.phase === "configuring" ? "Establishing a secure realtime connection..." : voiceSnapshot.muted ? "Microphone is muted, connection remains active." : "Realtime voice connected, start speaking."}</p>
              {voiceSnapshot.phase === "idle" || voiceSnapshot.phase === "error" ? <button className="start-voice-button" onClick={() => void startVoice()}><Mic size={18} /> Start Realtime Voice</button> : <div className="voice-controls"><button onClick={() => voiceController?.setMuted(!voiceSnapshot.muted)}>{voiceSnapshot.muted ? <VolumeX size={18} /> : <Volume2 size={18} />}{voiceSnapshot.muted ? "Unmute" : "Mute"}</button><button className="end" onClick={() => voiceController?.stop("user")}><Square size={16} /> End Chat</button></div>}
            </div>
            <div className="message-scroll voice-transcript" aria-live="polite">
              {voiceMessages.map((message) => <article key={message.id} className={`message-row ${message.role}`}><div className="message-bubble"><p>{message.text}</p>{message.pending && <span className="draft-label">Transcribing</span>}<time>{formatDate(message.createdAt)}</time></div></article>)}
              {voiceTools.map((tool) => <ToolDisclosure key={tool.id} invocation={tool} />)}
              {voiceMessages.length === 0 && <div className="transcript-empty">Transcription will appear here after you start speaking. Closing the panel will not end the call.</div>}
            </div>
          </>
        )}
      </aside>
    </div>
  );
}
