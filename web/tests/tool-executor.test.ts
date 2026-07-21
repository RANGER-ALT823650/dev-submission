import { beforeEach, describe, expect, it, vi } from "vitest";
import type { HistoryReading, LiveReading } from "@/lib/types";

const dbMocks = vi.hoisted(() => ({
  getHistoryReadings: vi.fn(),
  getLatestReading: vi.fn(),
}));

vi.mock("@/lib/db/plant-db", () => dbMocks);

import {
  PlantToolExecutor,
  type ModelToolCall,
  type ToolExecutorDependencies,
} from "@/lib/ai/tool-executor";

const NOW = new Date("2026-07-14T04:00:00.000Z");

function call(name: string, argumentsJson = "{}"): ModelToolCall {
  return {
    id: `call-${name}`,
    type: "function",
    function: { name, arguments: argumentsJson },
  };
}

function live(overrides: Partial<LiveReading> = {}): LiveReading {
  return {
    deviceId: "plant-a",
    temperature: 24.5,
    humidity: 63,
    soilRaw: 2870,
    lightLux: 520,
    receivedAt: NOW.getTime() - 60_000,
    ...overrides,
  };
}

function history(
  sequence: number,
  recordedAt: number,
  overrides: Partial<HistoryReading> = {},
): HistoryReading {
  return {
    key: `plant-a:${sequence.toString(16).padStart(8, "0")}`,
    deviceId: "plant-a",
    sequence,
    recordedAt,
    timestampEstimated: false,
    temperature: 24,
    humidity: 60,
    soilRaw: 2000,
    lightLux: 400,
    ...overrides,
  };
}

function dependencies(overrides: Partial<ToolExecutorDependencies> = {}): ToolExecutorDependencies {
  return {
    deviceId: () => "plant-a",
    liveReading: () => live(),
    requestImmediateReading: async () => live({ receivedAt: NOW.getTime() }),
    isImmediateRequestAuthorized: () => false,
    now: () => NOW,
    ...overrides,
  };
}

function payload(resultJson: string): Record<string, unknown> {
  return JSON.parse(resultJson) as Record<string, unknown>;
}

beforeEach(() => {
  dbMocks.getHistoryReadings.mockReset().mockResolvedValue([]);
  dbMocks.getLatestReading.mockReset().mockResolvedValue(null);
});

describe("PlantToolExecutor safety boundaries", () => {
  it("reports soil only as raw ADC and never invents a percentage", async () => {
    const executor = new PlantToolExecutor(dependencies());
    const result = await executor.execute(call("get_current_sensor_reading"));
    const body = payload(result.resultJson);

    expect(body).toMatchObject({ status: "ok", soil_adc_raw: 2870 });
    expect(Object.keys(body).filter((key) => key.includes("soil"))).toEqual(["soil_adc_raw"]);
  });

  it("does not return a stale live value beyond the ten-minute maximum age", async () => {
    const executor = new PlantToolExecutor(
      dependencies({ liveReading: () => live({ receivedAt: NOW.getTime() - 600_001 }) }),
    );
    const result = await executor.execute(call("get_current_sensor_reading"));

    expect(payload(result.resultJson)).toMatchObject({
      status: "unavailable",
      maximum_age_seconds: 600,
    });
  });

  it("keeps historical lookup scoped to the currently selected device", async () => {
    dbMocks.getLatestReading.mockResolvedValue(history(7, NOW.getTime() - 300_000));
    const executor = new PlantToolExecutor(dependencies());
    const result = await executor.execute(call("get_latest_historical_reading"));

    expect(dbMocks.getLatestReading).toHaveBeenCalledOnce();
    expect(dbMocks.getLatestReading).toHaveBeenCalledWith("plant-a");
    expect(payload(result.resultJson)).toMatchObject({ status: "ok", device_id: "plant-a" });
  });

  it("rejects an attempted device override instead of querying another device", async () => {
    const executor = new PlantToolExecutor(dependencies());
    const result = await executor.execute(
      call("get_latest_historical_reading", JSON.stringify({ deviceId: "plant-b" })),
    );

    expect(payload(result.resultJson)).toMatchObject({ status: "error" });
    expect(dbMocks.getLatestReading).not.toHaveBeenCalled();
  });

  it("requires explicit authorization before asking firmware for an extra sample", async () => {
    const requestImmediateReading = vi.fn(async () => live());
    const executor = new PlantToolExecutor(dependencies({ requestImmediateReading }));
    const result = await executor.execute(call("refresh_current_sensor_reading"));

    expect(payload(result.resultJson)).toMatchObject({
      status: "error",
      error: "Immediate sampling requires explicit user authorization in the current message",
    });
    expect(requestImmediateReading).not.toHaveBeenCalled();
  });

  it("rejects oversized and non-strict arguments", async () => {
    const executor = new PlantToolExecutor(dependencies());
    const oversized = await executor.execute(
      call("get_current_sensor_reading", `{"padding":"${"x".repeat(8_193)}"}`),
    );
    const extraProperty = await executor.execute(
      call("get_current_sensor_reading", JSON.stringify({ deviceId: "plant-b" })),
    );

    expect(payload(oversized.resultJson)).toMatchObject({ status: "error", error: "Tool parameters too long" });
    expect(payload(extraProperty.resultJson)).toMatchObject({ status: "error" });
  });
});

describe("PlantToolExecutor history range boundaries", () => {
  it("allows exactly 366 days for a summary and passes the active device to storage", async () => {
    dbMocks.getHistoryReadings.mockResolvedValue([
      history(1, Date.parse("2025-01-01T00:00:00.000Z"), { soilRaw: 1800 }),
      history(2, Date.parse("2026-01-01T00:00:00.000Z"), { soilRaw: 2200 }),
    ]);
    const executor = new PlantToolExecutor(dependencies());
    const result = await executor.execute(
      call(
        "get_sensor_summary",
        JSON.stringify({
          period: "custom",
          start: "2025-01-01T00:00:00.000Z",
          end: "2026-01-02T00:00:00.000Z",
          metrics: ["soil_raw"],
        }),
      ),
    );
    const body = payload(result.resultJson);

    expect(dbMocks.getHistoryReadings).toHaveBeenCalledWith("plant-a", {
      start: Date.parse("2025-01-01T00:00:00.000Z"),
      end: Date.parse("2026-01-02T00:00:00.000Z"),
      newestFirst: false,
    });
    expect(body).toMatchObject({ status: "ok", device_id: "plant-a", sample_count: 2 });
    expect(body.metrics).toEqual({
      soil_raw: { average: 2000, minimum: 1800, maximum: 2200 },
    });
  });

  it("rejects a summary longer than 366 days before touching storage", async () => {
    const executor = new PlantToolExecutor(dependencies());
    const result = await executor.execute(
      call(
        "get_sensor_summary",
        JSON.stringify({
          period: "custom",
          start: "2025-01-01T00:00:00.000Z",
          end: "2026-01-02T00:00:00.001Z",
          metrics: ["temperature"],
        }),
      ),
    );

    expect(payload(result.resultJson)).toMatchObject({
      status: "error",
      error: "Summary range cannot exceed 366 days",
    });
    expect(dbMocks.getHistoryReadings).not.toHaveBeenCalled();
  });

  it("allows exactly 24 hours at five-minute granularity but rejects one millisecond more", async () => {
    const executor = new PlantToolExecutor(dependencies());
    const exactly24Hours = JSON.stringify({
      period: "custom",
      start: "2026-07-13T04:00:00.000Z",
      end: "2026-07-14T04:00:00.000Z",
      metrics: ["temperature"],
      granularity: "five_minutes",
    });
    const tooLong = JSON.stringify({
      period: "custom",
      start: "2026-07-13T03:59:59.999Z",
      end: "2026-07-14T04:00:00.000Z",
      metrics: ["temperature"],
      granularity: "five_minutes",
    });

    const accepted = await executor.execute(call("get_sensor_series", exactly24Hours));
    const rejected = await executor.execute(call("get_sensor_series", tooLong));

    expect(payload(accepted.resultJson)).toMatchObject({ status: "unavailable" });
    expect(payload(rejected.resultJson)).toMatchObject({ status: "error" });
    expect(dbMocks.getHistoryReadings).toHaveBeenCalledTimes(1);
  });
});
