import { z } from "zod";
import { getHistoryReadings, getLatestReading } from "@/lib/db/plant-db";
import { isAllowedToolName, type PlantToolName } from "@/lib/ai/tool-catalog";
import type {
  HistoryReading,
  HistorySummary,
  LiveReading,
  MetricKey,
  MetricStatistics,
  SeriesPoint,
  ToolInvocation,
} from "@/lib/types";

export interface ModelToolCall {
  id: string;
  type: string;
  function: { name: string; arguments: string };
}

const metricSchema = z.enum(["temperature", "humidity", "soil_raw", "light_lux"]);
const periodSchema = z.enum(["today", "yesterday", "last_24_hours", "last_7_days", "custom"]);
const rangeSchema = z
  .object({
    period: periodSchema,
    start: z.string().max(80).optional(),
    end: z.string().max(80).optional(),
    metrics: z.array(metricSchema).min(1).max(4),
  })
  .strict();
const seriesSchema = rangeSchema.extend({
  granularity: z.enum(["five_minutes", "hour", "day"]),
});
const emptySchema = z.object({}).strict();

type MetricArgument = z.infer<typeof metricSchema>;
type Granularity = z.infer<typeof seriesSchema>["granularity"];

const metricMap: Record<MetricArgument, MetricKey> = {
  temperature: "temperature",
  humidity: "humidity",
  soil_raw: "soilRaw",
  light_lux: "lightLux",
};

const metricLabels: Record<MetricArgument, string> = {
  temperature: "Temperature",
  humidity: "Humidity",
  soil_raw: "Soil ADC",
  light_lux: "Light",
};

export interface ToolExecutorDependencies {
  deviceId: () => string | null;
  liveReading: () => LiveReading | null;
  requestImmediateReading: () => Promise<LiveReading>;
  isImmediateRequestAuthorized: () => boolean;
  now?: () => Date;
}

function localIso(date: Date): string {
  const offset = -date.getTimezoneOffset();
  const sign = offset >= 0 ? "+" : "-";
  const hh = String(Math.floor(Math.abs(offset) / 60)).padStart(2, "0");
  const mm = String(Math.abs(offset) % 60).padStart(2, "0");
  const local = new Date(date.getTime() - date.getTimezoneOffset() * 60_000)
    .toISOString()
    .replace("Z", "");
  return `${local}${sign}${hh}:${mm}`;
}

function displayDate(timestamp: number): string {
  return new Intl.DateTimeFormat("en-US", {
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  }).format(timestamp);
}

function parseJson(text: string): unknown {
  if (text.length > 8_192) throw new Error("Tool parameters too long");
  return JSON.parse(text || "{}");
}

function resolveRange(args: z.infer<typeof rangeSchema>, now: Date) {
  const today = new Date(now);
  today.setHours(0, 0, 0, 0);
  let start: Date;
  let end: Date;
  switch (args.period) {
    case "today":
      start = today;
      end = now;
      break;
    case "yesterday":
      end = today;
      start = new Date(today);
      start.setDate(start.getDate() - 1);
      break;
    case "last_24_hours":
      end = now;
      start = new Date(now.getTime() - 24 * 60 * 60 * 1000);
      break;
    case "last_7_days":
      end = now;
      start = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
      break;
    case "custom": {
      if (!args.start || !args.end) throw new Error("custom period requires start and end");
      start = new Date(args.start);
      end = new Date(args.end);
      break;
    }
  }
  if (!Number.isFinite(start.getTime()) || !Number.isFinite(end.getTime()) || start >= end) {
    throw new Error("Invalid time range");
  }
  return { start: start.getTime(), end: end.getTime() };
}

function statistics(values: Array<number | null>): MetricStatistics {
  const valid = values.filter((value): value is number => value !== null && Number.isFinite(value));
  if (valid.length === 0) return { average: null, minimum: null, maximum: null };
  return {
    average: valid.reduce((total, value) => total + value, 0) / valid.length,
    minimum: Math.min(...valid),
    maximum: Math.max(...valid),
  };
}

function summarize(readings: HistoryReading[]): HistorySummary {
  const chronological = [...readings].sort((a, b) => a.recordedAt - b.recordedAt);
  return {
    readingCount: chronological.length,
    estimatedTimestampCount: chronological.filter((reading) => reading.timestampEstimated).length,
    firstReading: chronological[0] ?? null,
    lastReading: chronological.at(-1) ?? null,
    metrics: {
      temperature: statistics(chronological.map((reading) => reading.temperature)),
      humidity: statistics(chronological.map((reading) => reading.humidity)),
      soilRaw: statistics(chronological.map((reading) => reading.soilRaw)),
      lightLux: statistics(chronological.map((reading) => reading.lightLux)),
    },
  };
}

function bucketStart(timestamp: number, granularity: Granularity): number {
  const date = new Date(timestamp);
  if (granularity === "five_minutes") {
    date.setMinutes(Math.floor(date.getMinutes() / 5) * 5, 0, 0);
  } else if (granularity === "hour") {
    date.setMinutes(0, 0, 0);
  } else {
    date.setHours(0, 0, 0, 0);
  }
  return date.getTime();
}

function nextBucket(start: number, granularity: Granularity): number {
  const date = new Date(start);
  if (granularity === "five_minutes") date.setMinutes(date.getMinutes() + 5);
  else if (granularity === "hour") date.setHours(date.getHours() + 1);
  else date.setDate(date.getDate() + 1);
  return date.getTime();
}

function makeSeries(
  readings: HistoryReading[],
  granularity: Granularity,
  range: { start: number; end: number },
): SeriesPoint[] {
  const groups = new Map<number, HistoryReading[]>();
  for (const reading of readings) {
    const key = bucketStart(reading.recordedAt, granularity);
    groups.set(key, [...(groups.get(key) ?? []), reading]);
  }
  return [...groups.entries()]
    .sort(([a], [b]) => a - b)
    .map(([start, values]) => {
      const end = nextBucket(start, granularity);
      const summary = summarize(values);
      return {
        bucketStart: start,
        bucketEnd: end,
        partial: start < range.start || end > range.end,
        readingCount: summary.readingCount,
        estimatedTimestampCount: summary.estimatedTimestampCount,
        metrics: summary.metrics,
      };
    });
}

function historyReadingPayload(reading: HistoryReading) {
  return {
    sequence: reading.sequence,
    recorded_at: new Date(reading.recordedAt).toISOString(),
    recorded_at_local: localIso(new Date(reading.recordedAt)),
    timestamp_estimated: reading.timestampEstimated,
    temperature_celsius: reading.temperature,
    humidity_percent: reading.humidity,
    soil_adc_raw: reading.soilRaw,
    light_lux: reading.lightLux,
  };
}

export class PlantToolExecutor {
  private readonly now: () => Date;

  constructor(private readonly dependencies: ToolExecutorDependencies) {
    this.now = dependencies.now ?? (() => new Date());
  }

  async execute(call: ModelToolCall): Promise<ToolInvocation> {
    const executedAt = this.now();
    if (!isAllowedToolName(call.function.name)) {
      return this.invocation(call, "Unsupported data query", {
        status: "error",
        error: `Unknown tool: ${call.function.name}`,
      });
    }
    try {
      switch (call.function.name) {
        case "get_current_sensor_reading":
          emptySchema.parse(parseJson(call.function.arguments));
          return this.current(call, executedAt);
        case "refresh_current_sensor_reading":
          emptySchema.parse(parseJson(call.function.arguments));
          return await this.refresh(call, executedAt);
        case "get_latest_historical_reading":
          emptySchema.parse(parseJson(call.function.arguments));
          return await this.latest(call);
        case "get_sensor_summary":
          return await this.summary(call, executedAt);
        case "get_sensor_series":
          return await this.series(call, executedAt);
      }
    } catch (error) {
      return this.invocation(call, "Query incomplete", {
        status: "error",
        error: error instanceof Error ? error.message : "Unknown error",
      });
    }
  }

  private current(call: ModelToolCall, now: Date): ToolInvocation {
    const reading = this.dependencies.liveReading();
    if (!reading || now.getTime() - reading.receivedAt > 10 * 60 * 1000) {
      return this.invocation(call, "Current BLE reading unavailable", {
        status: "unavailable",
        source: "live_bluetooth",
        reason: "No BLE real-time reading received within 10 minutes",
        maximum_age_seconds: 600,
      });
    }
    return this.invocation(call, `Current BLE reading · ${displayDate(reading.receivedAt)}`, {
      status: "ok",
      source: "live_bluetooth",
      collected_at: new Date(reading.receivedAt).toISOString(),
      collected_at_local: localIso(new Date(reading.receivedAt)),
      temperature_celsius: reading.temperature,
      humidity_percent: reading.humidity,
      soil_adc_raw: reading.soilRaw,
      light_lux: reading.lightLux,
    });
  }

  private async refresh(call: ModelToolCall, now: Date): Promise<ToolInvocation> {
    if (!this.dependencies.isImmediateRequestAuthorized()) {
      throw new Error("Immediate sampling requires explicit user authorization in the current message");
    }
    const reading = await this.dependencies.requestImmediateReading();
    return this.invocation(call, `On-demand reading · ${displayDate(reading.receivedAt)}`, {
      status: "ok",
      source: "on_demand_bluetooth",
      acquisition: "manual_extra_sample",
      sampling_schedule: "unchanged_five_minute_cadence",
      history_recording: "firmware_appends_extra_sample",
      requested_at: now.toISOString(),
      collected_at: new Date(reading.receivedAt).toISOString(),
      collected_at_local: localIso(new Date(reading.receivedAt)),
      temperature_celsius: reading.temperature,
      humidity_percent: reading.humidity,
      soil_adc_raw: reading.soilRaw,
      light_lux: reading.lightLux,
    });
  }

  private async latest(call: ModelToolCall): Promise<ToolInvocation> {
    const deviceId = this.requireDevice();
    const reading = await getLatestReading(deviceId);
    if (!reading) {
      return this.invocation(call, "No saved history records", {
        status: "unavailable",
        source: "local_history",
        device_id: deviceId,
      });
    }
    return this.invocation(call, `Latest history record · ${displayDate(reading.recordedAt)}`, {
      status: "ok",
      source: "local_history",
      device_id: deviceId,
      reading: historyReadingPayload(reading),
    });
  }

  private async summary(call: ModelToolCall, now: Date): Promise<ToolInvocation> {
    const deviceId = this.requireDevice();
    const args = rangeSchema.parse(parseJson(call.function.arguments));
    const range = resolveRange(args, now);
    if (range.end - range.start > 366 * 24 * 60 * 60 * 1000) {
      throw new Error("Summary range cannot exceed 366 days");
    }
    const readings = await getHistoryReadings(deviceId, {
      start: range.start,
      end: range.end,
      newestFirst: false,
    });
    const summary = summarize(readings);
    const selected = [...new Set(args.metrics)];
    return this.invocation(
      call,
      summary.readingCount
        ? `${selected.map((metric) => metricLabels[metric]).join(", ")} · ${args.period}`
        : `No saved history records during this period · ${args.period}`,
      {
        status: summary.readingCount ? "ok" : "unavailable",
        source: "local_history",
        device_id: deviceId,
        time_range: {
          requested_start: new Date(range.start).toISOString(),
          requested_start_local: localIso(new Date(range.start)),
          requested_end_exclusive: new Date(range.end).toISOString(),
          requested_end_exclusive_local: localIso(new Date(range.end)),
        },
        sample_count: summary.readingCount,
        estimated_timestamp_count: summary.estimatedTimestampCount,
        data_coverage: {
          first: summary.firstReading ? historyReadingPayload(summary.firstReading) : null,
          last: summary.lastReading ? historyReadingPayload(summary.lastReading) : null,
        },
        metrics: Object.fromEntries(
          selected.map((argument) => [argument, summary.metrics[metricMap[argument]]]),
        ),
      },
    );
  }

  private async series(call: ModelToolCall, now: Date): Promise<ToolInvocation> {
    const deviceId = this.requireDevice();
    const args = seriesSchema.parse(parseJson(call.function.arguments));
    const range = resolveRange(args, now);
    const maximum = {
      five_minutes: 24 * 60 * 60 * 1000,
      hour: 31 * 24 * 60 * 60 * 1000,
      day: 366 * 24 * 60 * 60 * 1000,
    }[args.granularity];
    if (range.end - range.start > maximum) {
      throw new Error(`Query range too large for selected ${args.granularity} granularity`);
    }
    const readings = await getHistoryReadings(deviceId, {
      start: range.start,
      end: range.end,
      newestFirst: false,
    });
    const selected = [...new Set(args.metrics)];
    const points = makeSeries(readings, args.granularity, range);
    return this.invocation(call, `${args.granularity} Trend · ${selected.map((m) => metricLabels[m]).join(", ")}`, {
      status: points.length ? "ok" : "unavailable",
      source: "local_history",
      device_id: deviceId,
      granularity: args.granularity,
      bucket_timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      bucket_count: points.length,
      points: points.map((point) => ({
        bucket_start: new Date(point.bucketStart).toISOString(),
        bucket_start_local: localIso(new Date(point.bucketStart)),
        bucket_end_exclusive_local: localIso(new Date(point.bucketEnd)),
        is_partial_bucket: point.partial,
        sample_count: point.readingCount,
        estimated_timestamp_count: point.estimatedTimestampCount,
        metrics: Object.fromEntries(
          selected.map((argument) => [argument, point.metrics[metricMap[argument]]]),
        ),
      })),
    });
  }

  private requireDevice(): string {
    const deviceId = this.dependencies.deviceId();
    if (!deviceId) throw new Error("No plant device connected or identified");
    return deviceId;
  }

  private invocation(call: ModelToolCall, summary: string, payload: unknown): ToolInvocation {
    return {
      id: crypto.randomUUID(),
      providerCallId: call.id,
      toolName: call.function.name,
      summary,
      argumentsJson: call.function.arguments,
      resultJson: JSON.stringify(payload),
      executedAt: Date.now(),
    };
  }
}

export function containsExplicitImmediateSampleRequest(text: string): boolean {
  return /\b(measure|collect|read|take)\b.*\b(now|immediately)\b|\b(refresh|re-read|re-collect)\b/i.test(text);
}

export function toolDisplayName(toolName: string): string {
  const labels: Record<PlantToolName, string> = {
    get_current_sensor_reading: "Current Sensor Reading",
    refresh_current_sensor_reading: "Refresh Reading",
    get_latest_historical_reading: "Latest Historical Reading",
    get_sensor_summary: "Historical Summary",
    get_sensor_series: "Historical Trend",
  };
  return isAllowedToolName(toolName) ? labels[toolName] : toolName;
}
