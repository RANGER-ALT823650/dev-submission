import type { HistoryReading, MetricKey } from "@/lib/types";

const metricMeta: Record<MetricKey, { label: string; unit: string; color: string }> = {
  temperature: { label: "Temperature", unit: "°C", color: "var(--temperature)" },
  humidity: { label: "Humidity", unit: "%", color: "var(--humidity)" },
  soilRaw: { label: "Soil ADC", unit: "", color: "var(--soil)" },
  lightLux: { label: "Light", unit: " lux", color: "var(--light)" },
};

function valueFor(reading: HistoryReading, metric: MetricKey): number | null {
  return reading[metric];
}

function formatValue(value: number, metric: MetricKey): string {
  if (metric === "soilRaw") return Math.round(value).toString();
  if (metric === "lightLux") return `${Math.round(value)}`;
  return value.toFixed(1);
}

export function TrendChart({
  readings,
  metric,
}: {
  readings: HistoryReading[];
  metric: MetricKey;
}) {
  const meta = metricMeta[metric];
  const values = [...readings]
    .sort((a, b) => a.recordedAt - b.recordedAt)
    .slice(-72)
    .map((reading) => ({ reading, value: valueFor(reading, metric) }))
    .filter((entry): entry is { reading: HistoryReading; value: number } => entry.value !== null);

  if (values.length < 2) {
    return (
      <div className="chart-empty" role="status">
        <span>Not enough historical {meta.label.toLowerCase()} data</span>
        <small>Trends will gradually appear here after connecting to ESP32.</small>
      </div>
    );
  }

  const minimum = Math.min(...values.map(({ value }) => value));
  const maximum = Math.max(...values.map(({ value }) => value));
  const spread = maximum - minimum || Math.max(Math.abs(maximum) * 0.08, 1);
  const paddedMin = minimum - spread * 0.12;
  const paddedMax = maximum + spread * 0.12;
  const width = 720;
  const height = 230;
  const inset = { left: 16, right: 16, top: 18, bottom: 28 };
  const x = (index: number) =>
    inset.left + (index / Math.max(1, values.length - 1)) * (width - inset.left - inset.right);
  const y = (value: number) =>
    inset.top +
    ((paddedMax - value) / (paddedMax - paddedMin)) * (height - inset.top - inset.bottom);
  const points = values.map(({ value }, index) => `${x(index)},${y(value)}`).join(" ");
  const area = `${inset.left},${height - inset.bottom} ${points} ${width - inset.right},${height - inset.bottom}`;
  const first = values[0].reading.recordedAt;
  const last = values.at(-1)!.reading.recordedAt;
  const label = new Intl.DateTimeFormat("en-US", {
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });

  return (
    <div className="trend-chart">
      <div className="chart-summary">
        <span>{label.format(first)}</span>
        <span>
          {formatValue(minimum, metric)}–{formatValue(maximum, metric)}{meta.unit}
        </span>
        <span>{label.format(last)}</span>
      </div>
      <svg
        viewBox={`0 0 ${width} ${height}`}
        role="img"
        aria-label={`${meta.label} trend, ${values.length} samples, min ${formatValue(minimum, metric)}${meta.unit}, max ${formatValue(maximum, metric)}${meta.unit}`}
        preserveAspectRatio="none"
      >
        {[0.25, 0.5, 0.75].map((ratio) => (
          <line
            key={ratio}
            x1={inset.left}
            x2={width - inset.right}
            y1={inset.top + ratio * (height - inset.top - inset.bottom)}
            y2={inset.top + ratio * (height - inset.top - inset.bottom)}
            className="chart-grid"
          />
        ))}
        <polygon points={area} fill={meta.color} className="chart-area" />
        <polyline points={points} fill="none" stroke={meta.color} className="chart-line" />
        {values.map(({ reading, value }, index) => (
          <circle
            key={reading.key}
            cx={x(index)}
            cy={y(value)}
            r={index === values.length - 1 ? 4.5 : 2.25}
            fill={meta.color}
            className="chart-point"
          >
            <title>
              {label.format(reading.recordedAt)} · {formatValue(value, metric)}{meta.unit}
            </title>
          </circle>
        ))}
      </svg>
      <details className="chart-data-disclosure">
        <summary>View chart data summary</summary>
        <p>
          Last {values.length} valid samples; {meta.label.toLowerCase()} minimum {formatValue(minimum, metric)}{meta.unit},
          maximum {formatValue(maximum, metric)}{meta.unit}. Soil data represents uncalibrated raw ADC values.
        </p>
      </details>
    </div>
  );
}
