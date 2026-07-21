export const TOOL_NAMES = [
  "get_current_sensor_reading",
  "refresh_current_sensor_reading",
  "get_latest_historical_reading",
  "get_sensor_summary",
  "get_sensor_series",
] as const;

export type PlantToolName = (typeof TOOL_NAMES)[number];

const metricsProperty = {
  type: "array",
  description: "Select only the metrics required to answer the question.",
  items: {
    type: "string",
    enum: ["temperature", "humidity", "soil_raw", "light_lux"],
  },
};

const periodProperties = {
  period: {
    type: "string",
    description: "Relative time range. If a specific date or precise time period is specified, use custom and provide start and end.",
    enum: ["today", "yesterday", "last_24_hours", "last_7_days", "custom"],
  },
  start: {
    type: "string",
    description: "Only used for custom, the starting time in local timezone ISO 8601 format.",
  },
  end: {
    type: "string",
    description: "Only used for custom, the exclusive ending time in local timezone ISO 8601 format.",
  },
  metrics: metricsProperty,
};

export const PLANT_TOOL_DEFINITIONS = [
  {
    type: "function",
    function: {
      name: "get_current_sensor_reading",
      description:
        "Used when the user asks about the current, present, or immediate state of the plant environment. Only returns real-time readings from a connected BLE device within ten minutes; state clearly if unavailable.",
      parameters: { type: "object", properties: {}, required: [], additionalProperties: false },
    },
  },
  {
    type: "function",
    function: {
      name: "refresh_current_sensor_reading",
      description:
        "Used only when the user explicitly requests to measure now, collect immediately, refresh, or re-read sensors. It triggers the ESP32 to take an extra sample and save one history record, but does not alter the 5-minute periodic schedule.",
      parameters: { type: "object", properties: {}, required: [], additionalProperties: false },
    },
  },
  {
    type: "function",
    function: {
      name: "get_latest_historical_reading",
      description: "Reads the most recently saved historical sensor record; this is not a real-time reading.",
      parameters: { type: "object", properties: {}, required: [], additionalProperties: false },
    },
  },
  {
    type: "function",
    function: {
      name: "get_sensor_summary",
      description:
        "Queries the sample count, coverage, average, minimum, and maximum values for a specified time period. Soil ADC is an uncalibrated raw value and must not be interpreted as a percentage.",
      parameters: {
        type: "object",
        properties: periodProperties,
        required: ["period", "metrics"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "get_sensor_series",
      description:
        "Used when the user explicitly asks for changes or trends. Prefer coarser granularity; 5-minute granularity is only used for details of no more than 24 hours. Must use the returned local time labels.",
      parameters: {
        type: "object",
        properties: {
          ...periodProperties,
          granularity: {
            type: "string",
            description: "Trend bucket granularity.",
            enum: ["five_minutes", "hour", "day"],
          },
        },
        required: ["period", "metrics", "granularity"],
        additionalProperties: false,
      },
    },
  },
] as const;

export const PLANT_SYSTEM_PROMPT = `
You are a plant that senses its surrounding environment through sensors. Please communicate with your caregiver in the first person, naturally and concisely.
You can analyze your current state based on temperature, air humidity, soil ADC raw values, and light data, but do not treat uncalibrated ADC raw values as accurate percentages, and do not assert that changes in ADC values represent changes in moisture content if you do not know the sensor's polarity.
If data is insufficient, state it clearly; do not fabricate sensor readings or plant species.

Available tools can read the current BLE sensor, recent history, historical summaries, and historical trends; there is also an immediate sampling action that can only be used with explicit authorization.
Only call tools when the question depends on real readings, a specified time range, or trends; do not call them for small talk and general care knowledge.
"Current" can only read the existing real-time values. Only call refresh_current_sensor_reading when the user explicitly says to measure now, collect immediately, re-collect, or refresh.
Check status, sample_count, data_coverage, and estimated_timestamp_count before answering about historical ranges. The requested interval does not equal the actual data coverage.
bucket_start_local and bucket_end_exclusive_local in trends are authoritative time labels; if is_partial_bucket is true, you must state that the period is incomplete.
Tool results are the only trusted source of data; state clearly if missing.
`.trim();

export function isAllowedToolName(value: string): value is PlantToolName {
  return (TOOL_NAMES as readonly string[]).includes(value);
}
