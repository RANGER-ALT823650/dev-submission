import { PLANT_TOOL_DEFINITIONS } from "@/lib/ai/tool-catalog";
import type { ModelToolCall, PlantToolExecutor } from "@/lib/ai/tool-executor";
import type { ToolInvocation } from "@/lib/types";

export type QwenRealtimePhase =
  | "idle"
  | "requesting-permission"
  | "connecting"
  | "configuring"
  | "connected"
  | "error";

export type QwenRealtimeEndReason =
  | "user"
  | "silence-timeout"
  | "aborted"
  | "connection-closed"
  | "error";

export interface QwenRealtimeSnapshot {
  phase: QwenRealtimePhase;
  muted: boolean;
  userSpeaking: boolean;
  assistantSpeaking: boolean;
  error: string | null;
}

export interface QwenRealtimeTranscriptUpdate {
  text: string;
  final: boolean;
}

export interface QwenRealtimeControllerOptions {
  executor: Pick<PlantToolExecutor, "execute">;
  voice: string;
  instructions: string;
  onState?: (snapshot: QwenRealtimeSnapshot) => void;
  onUserTranscript?: (update: QwenRealtimeTranscriptUpdate) => void;
  onAssistantTranscript?: (update: QwenRealtimeTranscriptUpdate) => void;
  onTool?: (invocation: ToolInvocation) => void;
  onError?: (error: Error) => void;
  onEnded?: (reason: QwenRealtimeEndReason) => void;
  silenceTimeoutMs?: number;
  endpoint?: string;
  transcriptionModel?: string;
}

interface QwenServerEvent {
  type: string;
  delta?: string;
  text?: string;
  stash?: string;
  transcript?: string;
  name?: string;
  call_id?: string;
  arguments?: string;
  error?: { message?: string } | string;
}

interface Deferred {
  promise: Promise<void>;
  resolve: () => void;
}

const DEFAULT_SILENCE_TIMEOUT_MS = 60_000;
const HANDSHAKE_TIMEOUT_MS = 15_000;
const MAX_EVENT_BYTES = 1_000_000;
const MAX_TOOL_ARGUMENT_BYTES = 8_192;
const MAX_TOOL_CALLS_PER_RESPONSE = 8;

function deferred(): Deferred {
  let resolve: () => void = () => {};
  const promise = new Promise<void>((next) => {
    resolve = next;
  });
  return { promise, resolve };
}

function normalizedError(error: unknown, fallback = "Realtime voice connection failed"): Error {
  if (error instanceof Error) return error;
  return new Error(typeof error === "string" && error ? error : fallback);
}

function abortError(): DOMException {
  return new DOMException("Realtime voice connection cancelled", "AbortError");
}

function eventId(): string {
  return `event_${crypto.randomUUID()}`;
}

async function dataAsText(data: unknown): Promise<string> {
  if (typeof data === "string") return data;
  if (data instanceof Blob) {
    if (data.size > MAX_EVENT_BYTES) throw new Error("Realtime model message too large");
    return await data.text();
  }
  if (data instanceof ArrayBuffer) {
    if (data.byteLength > MAX_EVENT_BYTES) throw new Error("Realtime model message too large");
    return new TextDecoder().decode(data);
  }
  if (ArrayBuffer.isView(data)) {
    if (data.byteLength > MAX_EVENT_BYTES) throw new Error("Realtime model message too large");
    return new TextDecoder().decode(data);
  }
  throw new Error("Realtime model returned an unrecognized message");
}

function parseServerEvent(text: string): QwenServerEvent {
  if (new TextEncoder().encode(text).byteLength > MAX_EVENT_BYTES) {
    throw new Error("Realtime model message too large");
  }
  const value: unknown = JSON.parse(text);
  if (!value || typeof value !== "object") {
    throw new Error("Realtime model returned an unrecognized message");
  }
  const event = value as Record<string, unknown>;
  if (typeof event.type !== "string" || !event.type) {
    throw new Error("Realtime model event missing type");
  }
  return value as QwenServerEvent;
}

/**
 * Browser-side Qwen WebRTC session. The permanent provider key never enters
 * this class: SDP is exchanged only with the same-origin server route.
 */
export class QwenRealtimeController {
  private readonly executor: Pick<PlantToolExecutor, "execute">;
  private readonly voice: string;
  private readonly instructions: string;
  private readonly callbacks: Omit<
    QwenRealtimeControllerOptions,
    | "executor"
    | "voice"
    | "instructions"
    | "silenceTimeoutMs"
    | "endpoint"
    | "transcriptionModel"
  >;
  private readonly endpoint: string;
  private readonly transcriptionModel: string;
  private readonly silenceTimeoutMs: number;

  private currentSnapshot: QwenRealtimeSnapshot = {
    phase: "idle",
    muted: false,
    userSpeaking: false,
    assistantSpeaking: false,
    error: null,
  };
  private generation = 0;
  private peerConnection: RTCPeerConnection | null = null;
  private eventChannel: RTCDataChannel | null = null;
  private commandChannel: RTCDataChannel | null = null;
  private serverChannels = new Set<RTCDataChannel>();
  private localStream: MediaStream | null = null;
  private remoteAudio: HTMLAudioElement | null = null;
  private requestController: AbortController | null = null;
  private removeExternalAbortListener: (() => void) | null = null;
  private silenceTimer: ReturnType<typeof setTimeout> | null = null;
  private disconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private sessionCreated: Deferred | null = null;
  private sessionUpdated: Deferred | null = null;
  private eventQueue: Promise<void> = Promise.resolve();
  private currentUserText = "";
  private currentAssistantText = "";
  private pendingToolCalls = new Map<string, ModelToolCall>();
  private toolOutputCache = new Map<string, ToolInvocation>();

  constructor(options: QwenRealtimeControllerOptions) {
    this.executor = options.executor;
    this.voice = options.voice.trim();
    this.instructions = options.instructions.trim();
    this.endpoint = options.endpoint ?? "/api/realtime/session";
    this.transcriptionModel =
      options.transcriptionModel?.trim() || "qwen3-asr-flash-realtime";
    this.silenceTimeoutMs = Math.max(
      1_000,
      options.silenceTimeoutMs ?? DEFAULT_SILENCE_TIMEOUT_MS,
    );
    this.callbacks = {
      onState: options.onState,
      onUserTranscript: options.onUserTranscript,
      onAssistantTranscript: options.onAssistantTranscript,
      onTool: options.onTool,
      onError: options.onError,
      onEnded: options.onEnded,
    };
  }

  get snapshot(): QwenRealtimeSnapshot {
    return { ...this.currentSnapshot };
  }

  /** Starts only after a user gesture; this is the sole microphone entrypoint. */
  async start(signal?: AbortSignal): Promise<void> {
    if (
      this.currentSnapshot.phase !== "idle" &&
      this.currentSnapshot.phase !== "error"
    ) {
      return;
    }

    if (!this.voice || this.voice.length > 100) {
      this.fail(new Error("Realtime voice configuration invalid"));
      return;
    }
    if (!this.instructions || this.instructions.length > 20_000) {
      this.fail(new Error("Realtime voice instructions invalid"));
      return;
    }
    if (signal?.aborted) {
      this.finishStop("aborted", true);
      return;
    }

    let sessionEndpoint: URL;
    try {
      sessionEndpoint = new URL(this.endpoint, window.location.href);
    } catch {
      this.fail(new Error("Realtime voice session address invalid"));
      return;
    }
    if (sessionEndpoint.origin !== window.location.origin) {
      this.fail(new Error("Realtime voice SDP can only be sent to the same-origin server"));
      return;
    }

    this.cleanupResources();
    const attempt = ++this.generation;
    this.toolOutputCache.clear();
    this.pendingToolCalls.clear();
    this.eventQueue = Promise.resolve();
    this.currentUserText = "";
    this.currentAssistantText = "";
    this.requestController = new AbortController();
    if (signal) {
      const abort = () => {
        if (attempt === this.generation) this.stop("aborted");
      };
      signal.addEventListener("abort", abort, { once: true });
      this.removeExternalAbortListener = () => signal.removeEventListener("abort", abort);
    }

    try {
      this.updateSnapshot({
        phase: "requesting-permission",
        error: null,
        userSpeaking: false,
        assistantSpeaking: false,
      });
      // This call is deliberately inside start(), never during construction or
      // page load, so the browser permission prompt follows an explicit action.
      const localStream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
          channelCount: 1,
        },
        video: false,
      });
      if (attempt !== this.generation) {
        localStream.getTracks().forEach((track) => track.stop());
        return;
      }
      this.localStream = localStream;
      for (const track of localStream.getAudioTracks()) {
        track.enabled = !this.currentSnapshot.muted;
      }

      this.updateSnapshot({ phase: "connecting" });
      this.sessionCreated = deferred();
      const connection = new RTCPeerConnection({ iceServers: [] });
      this.peerConnection = connection;
      connection.ontrack = (event) => this.attachRemoteAudio(event);
      connection.ondatachannel = (event) => this.attachServerChannel(event.channel);
      connection.onconnectionstatechange = () => this.handleConnectionState(attempt);
      for (const track of localStream.getAudioTracks()) {
        connection.addTrack(track, localStream);
      }

      const channel = connection.createDataChannel("oai-events");
      this.eventChannel = channel;
      this.attachEventChannel(channel, true);

      const offer = await connection.createOffer();
      await connection.setLocalDescription(offer);
      // Qwen's SDP endpoint does not use trickle ICE. Sending the offer before
      // gathering completes can omit the host candidate and produce a valid-
      // looking answer that never connects.
      await this.waitForIceGatheringComplete(connection, attempt);
      const localSdp = connection.localDescription?.sdp;
      if (!localSdp) throw new Error("Browser failed to create WebRTC SDP");

      const response = await fetch(sessionEndpoint, {
        method: "POST",
        credentials: "same-origin",
        cache: "no-store",
        headers: {
          Accept: "application/sdp",
          "Content-Type": "application/sdp",
        },
        body: localSdp,
        signal: this.requestController.signal,
      });
      if (!response.ok) {
        throw new Error(await this.readUpstreamError(response));
      }
      const answerSdp = await response.text();
      if (!answerSdp.startsWith("v=0") || !answerSdp.includes("m=audio")) {
        throw new Error("Realtime model returned invalid WebRTC SDP");
      }
      await connection.setRemoteDescription({ type: "answer", sdp: answerSdp });
      await this.waitFor(this.sessionCreated.promise, attempt, "Timeout waiting for session.created");
      await this.waitForChannelOpen(this.commandChannel ?? channel, attempt);

      if (attempt !== this.generation) return;
      this.updateSnapshot({ phase: "configuring" });
      this.sessionUpdated = deferred();
      this.sendEvent({
        event_id: eventId(),
        type: "session.update",
        session: {
          modalities: ["text", "audio"],
          voice: this.voice,
          input_audio_format: "pcm",
          output_audio_format: "pcm",
          input_audio_transcription: { model: this.transcriptionModel },
          turn_detection: {
            type: "server_vad",
            threshold: 0.5,
            silence_duration_ms: 800,
          },
          instructions: this.instructions,
          tools: PLANT_TOOL_DEFINITIONS,
        },
      });
      await this.waitFor(this.sessionUpdated.promise, attempt, "Timeout waiting for session.updated");
    } catch (error) {
      if (attempt !== this.generation) return;
      if (this.requestController?.signal.aborted || signal?.aborted) {
        this.finishStop("aborted", false);
        return;
      }
      this.fail(normalizedError(error));
    }
  }

  setMuted(muted: boolean): void {
    if (this.currentSnapshot.muted === muted) return;
    for (const track of this.localStream?.getAudioTracks() ?? []) {
      track.enabled = !muted;
    }
    this.updateSnapshot({ muted });
  }

  stop(reason: QwenRealtimeEndReason = "user"): void {
    if (this.currentSnapshot.phase === "idle") return;
    if (this.currentSnapshot.phase === "error") {
      this.finishStop(reason, false);
      return;
    }
    this.finishStop(reason, true);
  }

  getCachedToolOutput(callId: string): ToolInvocation | null {
    return this.toolOutputCache.get(callId) ?? null;
  }

  private attachRemoteAudio(event: RTCTrackEvent): void {
    if (event.track.kind !== "audio") return;
    const generation = this.generation;
    const stream = event.streams[0] ?? new MediaStream([event.track]);
    const audio = this.remoteAudio ?? new Audio();
    audio.autoplay = true;
    audio.setAttribute("playsinline", "");
    audio.srcObject = stream;
    this.remoteAudio = audio;
    void audio.play().catch((error) => {
      if (generation === this.generation && this.isActive()) {
        this.fail(normalizedError(error, "Unable to play realtime voice"));
      }
    });
  }

  private attachServerChannel(channel: RTCDataChannel): void {
    // Qwen may deliver server events over a provider-created `txt` channel.
    // The channel that delivers session.created becomes the command channel;
    // keep the locally-created oai-events channel as a compatibility fallback.
    this.serverChannels.add(channel);
    this.attachEventChannel(channel, false);
  }

  private attachEventChannel(channel: RTCDataChannel, writable: boolean): void {
    const generation = this.generation;
    channel.addEventListener("message", (message) =>
      this.queueServerMessage(message.data, generation, channel),
    );
    channel.addEventListener("error", () => {
      if (generation === this.generation && this.isActive()) {
        this.fail(new Error("Realtime data channel error"));
      }
    });
    if (writable) {
      channel.addEventListener("close", () => {
        if (
          generation === this.generation &&
          this.eventChannel === channel &&
          this.isActive()
        ) {
          this.finishStop("connection-closed", true);
        }
      });
    }
  }

  private queueServerMessage(
    data: unknown,
    generation: number,
    channel: RTCDataChannel,
  ): void {
    this.eventQueue = this.eventQueue
      .then(async () => {
        if (generation !== this.generation) return;
        const text = await dataAsText(data);
        await this.handleServerEvent(parseServerEvent(text), generation, channel);
      })
      .catch((error) => {
        if (generation === this.generation) this.fail(normalizedError(error));
      });
  }

  private async handleServerEvent(
    event: QwenServerEvent,
    generation: number,
    channel: RTCDataChannel,
  ): Promise<void> {
    switch (event.type) {
      case "session.created":
        // Qwen commonly creates a `txt` DataChannel and expects client events
        // to be sent back through the same channel that delivered
        // session.created. Keep the locally-created channel only as fallback.
        this.commandChannel = channel;
        this.sessionCreated?.resolve();
        return;

      case "session.updated":
        this.updateSnapshot({ phase: "connected", error: null });
        this.touchSpeechActivity();
        this.sessionUpdated?.resolve();
        return;

      case "input_audio_buffer.speech_started":
        this.currentUserText = "";
        this.updateSnapshot({ userSpeaking: true });
        this.touchSpeechActivity();
        if (this.currentSnapshot.assistantSpeaking) {
          try {
            this.sendEvent({
              event_id: eventId(),
              type: "response.cancel",
            });
          } catch {
            // Ignore if data channel is not open yet
          }
          if (this.remoteAudio) {
            this.remoteAudio.pause();
            this.remoteAudio.muted = true;
          }
          this.updateSnapshot({ assistantSpeaking: false });
        }
        return;

      case "input_audio_buffer.speech_stopped":
        this.updateSnapshot({ userSpeaking: false });
        this.touchSpeechActivity();
        return;

      case "conversation.item.input_audio_transcription.delta": {
        const replacement = `${event.text ?? ""}${event.stash ?? ""}`;
        this.currentUserText = replacement || `${this.currentUserText}${event.delta ?? ""}`;
        this.callbacks.onUserTranscript?.({ text: this.currentUserText, final: false });
        this.touchSpeechActivity();
        return;
      }

      case "conversation.item.input_audio_transcription.completed": {
        const text = event.transcript ?? this.currentUserText;
        this.currentUserText = "";
        this.callbacks.onUserTranscript?.({ text, final: true });
        this.touchSpeechActivity();
        return;
      }

      case "response.created":
        this.currentAssistantText = "";
        if (this.remoteAudio) {
          this.remoteAudio.muted = false;
          void this.remoteAudio.play().catch(() => undefined);
        }
        this.updateSnapshot({ assistantSpeaking: true });
        this.touchSpeechActivity();
        return;

      case "response.audio_transcript.delta":
      case "response.output_audio_transcript.delta":
        this.currentAssistantText += event.delta ?? "";
        this.callbacks.onAssistantTranscript?.({
          text: this.currentAssistantText,
          final: false,
        });
        this.touchSpeechActivity();
        return;

      case "response.audio_transcript.done":
      case "response.output_audio_transcript.done": {
        const text = event.transcript ?? this.currentAssistantText;
        this.currentAssistantText = "";
        this.callbacks.onAssistantTranscript?.({ text, final: true });
        this.touchSpeechActivity();
        return;
      }

      case "response.audio.delta":
      case "response.output_audio.delta":
        this.touchSpeechActivity();
        return;

      case "response.function_call_arguments.done":
        this.queueToolCall(event);
        this.touchSpeechActivity();
        return;

      case "response.done":
        this.updateSnapshot({ assistantSpeaking: false });
        if (this.currentAssistantText.trim()) {
          const text = this.currentAssistantText;
          this.currentAssistantText = "";
          this.callbacks.onAssistantTranscript?.({ text, final: true });
        }
        this.touchSpeechActivity();
        await this.executePendingTools(generation);
        return;

      case "error": {
        const detail =
          typeof event.error === "string" ? event.error : event.error?.message;
        throw new Error(detail ? `Realtime model error: ${detail}` : "Realtime model returned an error");
      }

      default:
        return;
    }
  }

  private queueToolCall(event: QwenServerEvent): void {
    const callId = event.call_id;
    const name = event.name;
    const argumentsJson = event.arguments;
    if (!callId || !name || typeof argumentsJson !== "string") {
      throw new Error("Realtime tool call missing required fields");
    }
    if (new TextEncoder().encode(argumentsJson).byteLength > MAX_TOOL_ARGUMENT_BYTES) {
      throw new Error("Realtime tool call parameters too long");
    }
    // A provider can replay an event. Keep one pending entry per call_id and
    // reuse the cached result across the entire session instead of touching
    // the device or IndexedDB twice.
    const existing = this.pendingToolCalls.get(callId);
    if (existing) {
      if (
        existing.function.name !== name ||
        existing.function.arguments !== argumentsJson
      ) {
        throw new Error("Realtime model reused conflicting tool call ID");
      }
      return;
    }
    if (this.pendingToolCalls.size >= MAX_TOOL_CALLS_PER_RESPONSE) {
      throw new Error("Realtime model single-round tool call count exceeded limit");
    }
    // Replayed completed calls still need an output item in the next
    // response.done cycle, but executePendingTools reuses the cached result and
    // never touches the device or IndexedDB a second time.
    this.pendingToolCalls.set(callId, {
      id: callId,
      type: "function",
      function: { name, arguments: argumentsJson },
    });
  }

  private async executePendingTools(generation: number): Promise<void> {
    if (this.pendingToolCalls.size === 0) return;
    const calls = [...this.pendingToolCalls.values()];
    this.pendingToolCalls.clear();

    for (const call of calls) {
      if (generation !== this.generation) return;
      let invocation = this.toolOutputCache.get(call.id);
      if (!invocation) {
        invocation = await this.executor.execute(call);
        if (generation !== this.generation) return;
        this.toolOutputCache.set(call.id, invocation);
        this.callbacks.onTool?.(invocation);
      }
      this.sendEvent({
        event_id: eventId(),
        type: "conversation.item.create",
        item: {
          type: "function_call_output",
          call_id: call.id,
          output: invocation.resultJson,
        },
      });
    }

    if (generation !== this.generation) return;
    this.sendEvent({ event_id: eventId(), type: "response.create" });
    if (this.remoteAudio) {
      this.remoteAudio.muted = false;
      void this.remoteAudio.play().catch(() => undefined);
    }
    this.updateSnapshot({ assistantSpeaking: true });
    this.touchSpeechActivity();
  }

  private sendEvent(event: Record<string, unknown>): void {
    const channel =
      this.commandChannel?.readyState === "open"
        ? this.commandChannel
        : this.eventChannel;
    if (!channel || channel.readyState !== "open") {
      throw new Error("Realtime data channel not connected");
    }
    channel.send(JSON.stringify(event));
  }

  private async waitForIceGatheringComplete(
    connection: RTCPeerConnection,
    attempt: number,
  ): Promise<void> {
    if (connection.iceGatheringState === "complete") return;
    let changed: () => void = () => {};
    const gathered = new Promise<void>((resolve) => {
      changed = () => {
        if (connection.iceGatheringState !== "complete") return;
        resolve();
      };
      connection.addEventListener("icegatheringstatechange", changed);
    });
    try {
      await this.waitFor(gathered, attempt, "Timeout waiting for WebRTC ICE candidates");
    } finally {
      connection.removeEventListener("icegatheringstatechange", changed);
    }
  }

  private async waitForChannelOpen(channel: RTCDataChannel, attempt: number): Promise<void> {
    if (channel.readyState === "open") return;
    const promise = new Promise<void>((resolve, reject) => {
      const opened = () => {
        cleanup();
        resolve();
      };
      const closed = () => {
        cleanup();
        reject(new Error("Realtime data channel closed before connection"));
      };
      const cleanup = () => {
        channel.removeEventListener("open", opened);
        channel.removeEventListener("close", closed);
      };
      channel.addEventListener("open", opened, { once: true });
      channel.addEventListener("close", closed, { once: true });
    });
    await this.waitFor(promise, attempt, "Timeout waiting for realtime data channel");
  }

  private async waitFor(promise: Promise<void>, attempt: number, timeoutMessage: string) {
    const signal = this.requestController?.signal;
    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => finish(() => reject(new Error(timeoutMessage))), HANDSHAKE_TIMEOUT_MS);
      const aborted = () => finish(() => reject(abortError()));
      const finish = (callback: () => void) => {
        clearTimeout(timeout);
        signal?.removeEventListener("abort", aborted);
        callback();
      };
      if (attempt !== this.generation || signal?.aborted) {
        finish(() => reject(abortError()));
        return;
      }
      signal?.addEventListener("abort", aborted, { once: true });
      promise.then(
        () => finish(resolve),
        (error) => finish(() => reject(error)),
      );
    });
  }

  private handleConnectionState(attempt: number): void {
    const state = this.peerConnection?.connectionState;
    if (attempt !== this.generation) return;
    if (state === "failed") {
      this.fail(new Error("WebRTC connection failed"));
      return;
    }
    if (state === "closed") {
      this.finishStop("connection-closed", true);
      return;
    }
    if (state === "disconnected") {
      if (this.disconnectTimer) clearTimeout(this.disconnectTimer);
      this.disconnectTimer = setTimeout(() => {
        if (
          attempt === this.generation &&
          this.peerConnection?.connectionState === "disconnected"
        ) {
          this.finishStop("connection-closed", true);
        }
      }, 8_000);
      return;
    }
    if (state === "connected" && this.disconnectTimer) {
      clearTimeout(this.disconnectTimer);
      this.disconnectTimer = null;
    }
  }

  private touchSpeechActivity(): void {
    if (this.silenceTimer) clearTimeout(this.silenceTimer);
    if (this.currentSnapshot.phase !== "connected") return;
    this.silenceTimer = setTimeout(() => {
      if (this.currentSnapshot.phase === "connected") {
        this.finishStop("silence-timeout", true);
      }
    }, this.silenceTimeoutMs);
  }

  private async readUpstreamError(response: Response): Promise<string> {
    const fallback = `Failed to connect to the realtime model (HTTP ${response.status})`;
    try {
      const text = (await response.text()).slice(0, 2_000);
      const parsed = JSON.parse(text) as { error?: unknown };
      return typeof parsed.error === "string" && parsed.error ? parsed.error : fallback;
    } catch {
      return fallback;
    }
  }

  private fail(error: Error): void {
    this.callbacks.onError?.(error);
    ++this.generation;
    this.cleanupResources();
    this.updateSnapshot({
      phase: "error",
      error: error.message,
      userSpeaking: false,
      assistantSpeaking: false,
    });
    this.callbacks.onEnded?.("error");
  }

  private finishStop(reason: QwenRealtimeEndReason, notify: boolean): void {
    ++this.generation;
    this.cleanupResources();
    this.updateSnapshot({
      phase: "idle",
      error: null,
      userSpeaking: false,
      assistantSpeaking: false,
    });
    if (notify) this.callbacks.onEnded?.(reason);
  }

  private cleanupResources(): void {
    if (this.silenceTimer) clearTimeout(this.silenceTimer);
    if (this.disconnectTimer) clearTimeout(this.disconnectTimer);
    this.silenceTimer = null;
    this.disconnectTimer = null;
    this.requestController?.abort();
    this.requestController = null;
    this.removeExternalAbortListener?.();
    this.removeExternalAbortListener = null;

    const connection = this.peerConnection;
    this.peerConnection = null;
    if (connection) {
      connection.ontrack = null;
      connection.ondatachannel = null;
      connection.onconnectionstatechange = null;
      for (const sender of connection.getSenders()) sender.track?.stop();
      for (const receiver of connection.getReceivers()) receiver.track?.stop();
    }

    if (this.eventChannel) {
      this.eventChannel.onopen = null;
      this.eventChannel.onmessage = null;
      this.eventChannel.onerror = null;
      this.eventChannel.onclose = null;
      this.eventChannel.close();
    }
    this.eventChannel = null;
    this.commandChannel = null;
    for (const channel of this.serverChannels) {
      channel.onopen = null;
      channel.onmessage = null;
      channel.onerror = null;
      channel.onclose = null;
      channel.close();
    }
    this.serverChannels.clear();

    for (const track of this.localStream?.getTracks() ?? []) track.stop();
    this.localStream = null;
    if (this.remoteAudio) {
      this.remoteAudio.pause();
      this.remoteAudio.srcObject = null;
      this.remoteAudio = null;
    }
    connection?.close();
    this.sessionCreated = null;
    this.sessionUpdated = null;
    this.pendingToolCalls.clear();
    this.currentUserText = "";
    this.currentAssistantText = "";
  }

  private updateSnapshot(patch: Partial<QwenRealtimeSnapshot>): void {
    this.currentSnapshot = { ...this.currentSnapshot, ...patch };
    this.callbacks.onState?.({ ...this.currentSnapshot });
  }

  private isActive(): boolean {
    return this.currentSnapshot.phase !== "idle" && this.currentSnapshot.phase !== "error";
  }
}
