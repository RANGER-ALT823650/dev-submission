import { describe, expect, it } from "vitest";
import { qwenRealtimeWebRTCURL } from "@/lib/server/model-config";

describe("Qwen Realtime WebRTC configuration", () => {
  it("builds the Beijing workspace endpoint", () => {
    expect(qwenRealtimeWebRTCURL("workspace-123", "cn-beijing").toString()).toBe(
      "https://workspace-123.cn-beijing.maas.aliyuncs.com/api/v1/webrtc/realtime",
    );
  });

  it("builds the Singapore workspace endpoint", () => {
    expect(qwenRealtimeWebRTCURL("workspace_123", "ap-southeast-1").toString()).toBe(
      "https://workspace_123.ap-southeast-1.maas.aliyuncs.com/api/v1/webrtc/realtime",
    );
  });

  it("rejects malformed workspace IDs and unsupported regions", () => {
    expect(() => qwenRealtimeWebRTCURL("workspace.example.com", "cn-beijing")).toThrow(
      "PLANTTALK_REALTIME_WORKSPACE_ID is invalid",
    );
    expect(() => qwenRealtimeWebRTCURL("workspace-123", "cn-shanghai")).toThrow(
      "PLANTTALK_REALTIME_REGION",
    );
  });
});
