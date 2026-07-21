import { afterEach, describe, expect, it, vi } from "vitest";
import {
  QwenRealtimeController,
  type QwenRealtimeSnapshot,
  type QwenRealtimeTranscriptUpdate,
} from "@/lib/ai/realtime-qwen";
import type { ToolInvocation } from "@/lib/types";

class FakeDataChannel extends EventTarget {
  readonly sent: Array<Record<string, unknown>> = [];
  readyState: RTCDataChannelState;

  constructor(
    initialState: RTCDataChannelState = "open",
    private readonly onSend?: (event: Record<string, unknown>) => void,
  ) {
    super();
    this.readyState = initialState;
  }

  send(data: string): void {
    const event = JSON.parse(data) as Record<string, unknown>;
    this.sent.push(event);
    this.onSend?.(event);
  }

  close(): void {
    this.readyState = "closed";
  }
}

class FakeMediaTrack {
  readonly kind = "audio";
  enabled = true;
  stopped = false;

  stop(): void {
    this.stopped = true;
  }
}

class FakeMediaStream {
  readonly track = new FakeMediaTrack();

  getTracks(): FakeMediaTrack[] {
    return [this.track];
  }

  getAudioTracks(): FakeMediaTrack[] {
    return [this.track];
  }
}

function message(data: Record<string, unknown>): Event {
  return Object.assign(new Event("message"), { data: JSON.stringify(data) });
}

class FakePeerConnection extends EventTarget {
  static latest: FakePeerConnection | null = null;

  ontrack: ((event: RTCTrackEvent) => void) | null = null;
  ondatachannel: ((event: RTCDataChannelEvent) => void) | null = null;
  onconnectionstatechange: (() => void) | null = null;
  readonly iceGatheringState = "complete" as RTCIceGatheringState;
  connectionState = "new" as RTCPeerConnectionState;
  localDescription: RTCSessionDescription | null = null;
  readonly localChannel = new FakeDataChannel("connecting");
  readonly remoteChannel = new FakeDataChannel("open", (event) => {
    if (event.type === "session.update") {
      queueMicrotask(() => {
        this.remoteChannel.dispatchEvent(message({ type: "session.updated" }));
      });
    }
  });
  closed = false;

  constructor() {
    super();
    FakePeerConnection.latest = this;
  }

  addTrack(): RTCRtpSender {
    return {} as RTCRtpSender;
  }

  createDataChannel(): RTCDataChannel {
    return channel(this.localChannel);
  }

  async createOffer(): Promise<RTCSessionDescriptionInit> {
    return { type: "offer", sdp: "v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n" };
  }

  async setLocalDescription(description: RTCLocalSessionDescriptionInit): Promise<void> {
    this.localDescription = description as RTCSessionDescription;
  }

  async setRemoteDescription(): Promise<void> {
    this.ondatachannel?.({ channel: channel(this.remoteChannel) } as RTCDataChannelEvent);
    queueMicrotask(() => {
      this.remoteChannel.dispatchEvent(message({ type: "session.created" }));
    });
  }

  getSenders(): RTCRtpSender[] {
    return [];
  }

  getReceivers(): RTCRtpReceiver[] {
    return [];
  }

  close(): void {
    this.closed = true;
    this.connectionState = "closed";
  }
}

interface RealtimeInternals {
  generation: number;
  commandChannel: RTCDataChannel | null;
  handleServerEvent(
    event: Record<string, unknown>,
    generation: number,
    channel: RTCDataChannel,
  ): Promise<void>;
}

function invocation(callId: string): ToolInvocation {
  return {
    id: `invocation-${callId}`,
    providerCallId: callId,
    toolName: "get_current_sensor_reading",
    summary: "Current Sensor Reading",
    argumentsJson: "{}",
    resultJson: JSON.stringify({ status: "ok", humidity_percent: 62 }),
    executedAt: Date.parse("2026-07-14T04:00:00.000Z"),
  };
}

function internals(controller: QwenRealtimeController): RealtimeInternals {
  return controller as unknown as RealtimeInternals;
}

function channel(value: FakeDataChannel): RTCDataChannel {
  return value as unknown as RTCDataChannel;
}

afterEach(() => {
  vi.unstubAllGlobals();
  FakePeerConnection.latest = null;
});

describe("QwenRealtimeController event protocol", () => {
  it("rejects a cross-origin SDP endpoint before requesting microphone access", async () => {
    const getUserMedia = vi.fn();
    vi.stubGlobal("window", {
      location: new URL("http://localhost:3000/"),
    });
    vi.stubGlobal("navigator", { mediaDevices: { getUserMedia } });
    const onError = vi.fn();
    const onEnded = vi.fn();
    const controller = new QwenRealtimeController({
      executor: { execute: vi.fn() },
      voice: "Tina",
      instructions: "Answer concisely.",
      endpoint: "https://attacker.invalid/realtime",
      onError,
      onEnded,
    });

    await controller.start();

    expect(getUserMedia).not.toHaveBeenCalled();
    expect(controller.snapshot).toMatchObject({
      phase: "error",
      error: "Realtime voice SDP can only be sent to the same-origin server",
    });
    expect(onError).toHaveBeenCalledWith(
      expect.objectContaining({ message: "Realtime voice SDP can only be sent to the same-origin server" }),
    );
    expect(onEnded).toHaveBeenCalledWith("error");
  });

  it("completes the public handshake when only Qwen's remote txt channel is open", async () => {
    const stream = new FakeMediaStream();
    const getUserMedia = vi.fn(async () => stream as unknown as MediaStream);
    const fetchMock = vi.fn(async () =>
      new Response("v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n", {
        status: 200,
        headers: { "Content-Type": "application/sdp" },
      }),
    );
    vi.stubGlobal("window", {
      location: new URL("http://localhost:3000/"),
    });
    vi.stubGlobal("navigator", { mediaDevices: { getUserMedia } });
    vi.stubGlobal("RTCPeerConnection", FakePeerConnection);
    vi.stubGlobal("fetch", fetchMock);

    const ended = vi.fn();
    const controller = new QwenRealtimeController({
      executor: { execute: vi.fn() },
      voice: "Tina",
      instructions: "Use tools to answer sensor questions.",
      onEnded: ended,
    });

    await controller.start();

    const connection = FakePeerConnection.latest;
    expect(connection).not.toBeNull();
    expect(controller.snapshot).toMatchObject({ phase: "connected", error: null });
    expect(getUserMedia).toHaveBeenCalledWith({
      audio: {
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
        channelCount: 1,
      },
      video: false,
    });
    expect(fetchMock).toHaveBeenCalledWith(
      new URL("http://localhost:3000/api/realtime/session"),
      expect.objectContaining({
        method: "POST",
        credentials: "same-origin",
        body: "v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n",
      }),
    );
    expect(connection?.localChannel.sent).toEqual([]);
    expect(connection?.remoteChannel.sent).toHaveLength(1);
    expect(connection?.remoteChannel.sent[0]).toMatchObject({
      type: "session.update",
      session: {
        modalities: ["text", "audio"],
        voice: "Tina",
        input_audio_format: "pcm",
        output_audio_format: "pcm",
        input_audio_transcription: { model: "qwen3-asr-flash-realtime" },
      },
    });

    controller.stop("user");
    expect(stream.track.stopped).toBe(true);
    expect(connection?.closed).toBe(true);
    expect(ended).toHaveBeenCalledWith("user");
  });

  it("uses the provider-created channel for commands and deduplicates replayed tool calls", async () => {
    const execute = vi.fn(async () => invocation("call-current"));
    const onTool = vi.fn();
    const controller = new QwenRealtimeController({
      executor: { execute },
      voice: "Tina",
      instructions: "Answer using sensor tools.",
      onTool,
    });
    const target = internals(controller);
    const remote = new FakeDataChannel();

    await target.handleServerEvent(
      { type: "session.created" },
      target.generation,
      channel(remote),
    );
    expect(target.commandChannel).toBe(channel(remote));

    const toolEvent = {
      type: "response.function_call_arguments.done",
      call_id: "call-current",
      name: "get_current_sensor_reading",
      arguments: "{}",
    };
    await target.handleServerEvent(toolEvent, target.generation, channel(remote));
    await target.handleServerEvent(
      { type: "response.done" },
      target.generation,
      channel(remote),
    );

    expect(execute).toHaveBeenCalledOnce();
    expect(onTool).toHaveBeenCalledOnce();
    expect(remote.sent).toHaveLength(2);
    expect(remote.sent[0]).toMatchObject({
      type: "conversation.item.create",
      item: {
        type: "function_call_output",
        call_id: "call-current",
        output: JSON.stringify({ status: "ok", humidity_percent: 62 }),
      },
    });
    expect(remote.sent[1]).toMatchObject({ type: "response.create" });

    // Providers can replay completed events. The cached invocation must be
    // resent to the model without touching BLE or IndexedDB a second time.
    await target.handleServerEvent(toolEvent, target.generation, channel(remote));
    await target.handleServerEvent(
      { type: "response.done" },
      target.generation,
      channel(remote),
    );
    expect(execute).toHaveBeenCalledOnce();
    expect(onTool).toHaveBeenCalledOnce();
    expect(remote.sent).toHaveLength(4);

    controller.stop();
  });

  it("emits incremental and final user/assistant transcripts without duplicating a completed answer", async () => {
    const userUpdates: QwenRealtimeTranscriptUpdate[] = [];
    const assistantUpdates: QwenRealtimeTranscriptUpdate[] = [];
    const states: QwenRealtimeSnapshot[] = [];
    const controller = new QwenRealtimeController({
      executor: { execute: vi.fn() },
      voice: "Tina",
      instructions: "Answer concisely.",
      onUserTranscript: (update) => userUpdates.push(update),
      onAssistantTranscript: (update) => assistantUpdates.push(update),
      onState: (snapshot) => states.push(snapshot),
    });
    const target = internals(controller);
    const remote = new FakeDataChannel();

    await target.handleServerEvent(
      { type: "input_audio_buffer.speech_started" },
      target.generation,
      channel(remote),
    );
    await target.handleServerEvent(
      {
        type: "conversation.item.input_audio_transcription.delta",
        text: "Now",
        stash: " temperature",
      },
      target.generation,
      channel(remote),
    );
    await target.handleServerEvent(
      {
        type: "conversation.item.input_audio_transcription.completed",
        transcript: "What is the temperature now?",
      },
      target.generation,
      channel(remote),
    );
    await target.handleServerEvent(
      { type: "response.created" },
      target.generation,
      channel(remote),
    );
    await target.handleServerEvent(
      { type: "response.output_audio_transcript.delta", delta: "Now" },
      target.generation,
      channel(remote),
    );
    await target.handleServerEvent(
      { type: "response.audio_transcript.delta", delta: " it is 24°C." },
      target.generation,
      channel(remote),
    );
    await target.handleServerEvent(
      { type: "response.output_audio_transcript.done" },
      target.generation,
      channel(remote),
    );
    await target.handleServerEvent(
      { type: "response.done" },
      target.generation,
      channel(remote),
    );

    expect(userUpdates).toEqual([
      { text: "Now temperature", final: false },
      { text: "What is the temperature now?", final: true },
    ]);
    expect(assistantUpdates).toEqual([
      { text: "Now", final: false },
      { text: "Now it is 24°C.", final: false },
      { text: "Now it is 24°C.", final: true },
    ]);
    expect(states.some((state) => state.userSpeaking)).toBe(true);
    expect(states.some((state) => state.assistantSpeaking)).toBe(true);
    expect(controller.snapshot.assistantSpeaking).toBe(false);

    controller.stop();
  });

  it("rejects oversized tool arguments before invoking the executor", async () => {
    const execute = vi.fn(async () => invocation("call-large"));
    const controller = new QwenRealtimeController({
      executor: { execute },
      voice: "Tina",
      instructions: "Answer concisely.",
    });
    const target = internals(controller);
    const remote = new FakeDataChannel();

    await expect(
      target.handleServerEvent(
        {
          type: "response.function_call_arguments.done",
          call_id: "call-large",
          name: "get_sensor_summary",
          arguments: "X".repeat(8_193),
        },
        target.generation,
        channel(remote),
      ),
    ).rejects.toThrow("Realtime tool call parameters too long");
    expect(execute).not.toHaveBeenCalled();

    controller.stop();
  });

  it("rejects a ninth pending tool call before any side effect runs", async () => {
    const execute = vi.fn(async () => invocation("call-many"));
    const controller = new QwenRealtimeController({
      executor: { execute },
      voice: "Tina",
      instructions: "Answer concisely.",
    });
    const target = internals(controller);
    const remote = new FakeDataChannel();

    for (let index = 0; index < 8; index += 1) {
      await target.handleServerEvent(
        {
          type: "response.function_call_arguments.done",
          call_id: `call-${index}`,
          name: "get_current_sensor_reading",
          arguments: "{}",
        },
        target.generation,
        channel(remote),
      );
    }

    await expect(
      target.handleServerEvent(
        {
          type: "response.function_call_arguments.done",
          call_id: "call-8",
          name: "get_current_sensor_reading",
          arguments: "{}",
        },
        target.generation,
        channel(remote),
      ),
    ).rejects.toThrow("Realtime model single-round tool call count exceeded limit");
    expect(execute).not.toHaveBeenCalled();

    controller.stop();
  });
});
