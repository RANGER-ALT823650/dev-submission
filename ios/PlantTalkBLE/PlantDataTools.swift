import Foundation

/// The provider-neutral description of a function that an AI model may call.
/// Both the text and Realtime adapters send these same definitions to their
/// respective model APIs.
struct AIModelToolDefinition: Encodable, Equatable, Sendable {
    struct Function: Encodable, Equatable, Sendable {
        let name: String
        let description: String
        let parameters: Parameters
    }

    struct Parameters: Encodable, Equatable, Sendable {
        let type: String
        let properties: [String: Property]
        let required: [String]
        let additionalProperties: Bool

        init(
            properties: [String: Property] = [:],
            required: [String] = [],
            additionalProperties: Bool = false
        ) {
            type = "object"
            self.properties = properties
            self.required = required
            self.additionalProperties = additionalProperties
        }
    }

    struct Property: Encodable, Equatable, Sendable {
        let type: String
        let description: String
        let enumValues: [String]?
        let items: Items?

        enum CodingKeys: String, CodingKey {
            case type, description, items
            case enumValues = "enum"
        }

        init(
            type: String,
            description: String,
            enumValues: [String]? = nil,
            items: Items? = nil
        ) {
            self.type = type
            self.description = description
            self.enumValues = enumValues
            self.items = items
        }
    }

    struct Items: Encodable, Equatable, Sendable {
        let type: String
        let enumValues: [String]?

        enum CodingKeys: String, CodingKey {
            case type
            case enumValues = "enum"
        }

        init(type: String, enumValues: [String]? = nil) {
            self.type = type
            self.enumValues = enumValues
        }
    }

    let type: String
    let function: Function

    init(name: String, description: String, parameters: Parameters) {
        type = "function"
        function = Function(name: name, description: description, parameters: parameters)
    }
}

/// The model's protocol-level function call. It intentionally contains no
/// database access or provider-specific networking behavior.
struct AIModelToolCall: Codable, Equatable, Sendable, Identifiable {
    struct Function: Codable, Equatable, Sendable {
        let name: String
        let arguments: String
    }

    let id: String
    let type: String
    let function: Function
}

enum PlantToolName: String, CaseIterable, Sendable {
    case currentSensorReading = "get_current_sensor_reading"
    case refreshCurrentSensorReading = "refresh_current_sensor_reading"
    case latestHistoricalReading = "get_latest_historical_reading"
    case sensorSummary = "get_sensor_summary"
    case sensorSeries = "get_sensor_series"

    var displayTitle: String {
        switch self {
        case .currentSensorReading: "Current Sensor Reading"
        case .refreshCurrentSensorReading: "Refresh Reading"
        case .latestHistoricalReading: "Latest Historical Reading"
        case .sensorSummary: "Historical Summary"
        case .sensorSeries: "Historical Trend"
        }
    }
}

enum PlantToolPeriod: String, CaseIterable, Codable, Sendable {
    case today
    case yesterday
    case last24Hours = "last_24_hours"
    case last7Days = "last_7_days"
    case custom

    var displayTitle: String {
        switch self {
        case .today: "Today"
        case .yesterday: "Yesterday"
        case .last24Hours: "Last 24 Hours"
        case .last7Days: "Last 7 Days"
        case .custom: "Custom Period"
        }
    }
}

enum PlantToolMetric: String, CaseIterable, Codable, Sendable {
    case temperature
    case humidity
    case soilRaw = "soil_raw"
    case lightLux = "light_lux"

    var displayTitle: String {
        switch self {
        case .temperature: "Temperature"
        case .humidity: "Humidity"
        case .soilRaw: "Soil ADC"
        case .lightLux: "Light"
        }
    }
}

/// The declarations exposed to model providers.
enum PlantDataToolCatalog {
    static let definitions: [AIModelToolDefinition] = [
        AIModelToolDefinition(
            name: PlantToolName.currentSensorReading.rawValue,
            description: "Used when the user asks about the current, present, or immediate state of the plant environment. Only returns real-time readings and collection time from a connected BLE device; state clearly if unavailable.",
            parameters: .init()
        ),
        AIModelToolDefinition(
            name: PlantToolName.refreshCurrentSensorReading.rawValue,
            description: "Used only when the user explicitly requests to measure now, collect immediately, refresh, or re-read sensors. It requests the ESP32 via BLE to take an extra sample immediately and wait for the new reading; this sample is also saved by the firmware as an extra history record, but does not alter the 5-minute periodic schedule. Requires the plant device to be connected. General current questions should not call this tool.",
            parameters: .init()
        ),
        AIModelToolDefinition(
            name: PlantToolName.latestHistoricalReading.rawValue,
            description: "Used when the user asks about the most recently saved historical sensor record; this is not a real-time reading, and the result includes the record timestamp.",
            parameters: .init()
        ),
        AIModelToolDefinition(
            name: PlantToolName.sensorSummary.rawValue,
            description: "Used when the user asks about the average, minimum, maximum, or general conditions for a specified period. Select the minimal time range and metrics required to answer; do not describe raw soil ADC values as moisture percentages, and do not interpret ADC changes as moisture content changes without calibration or polarity info.",
            parameters: rangeParameters(includeGranularity: false)
        ),
        AIModelToolDefinition(
            name: PlantToolName.sensorSeries.rawValue,
            description: "Used when the user explicitly asks for changes, trends, hourly, or 5-minute changes. Prefer coarser granularity; 5-minute granularity is only used for detail analysis over short time ranges. bucket_start_local and bucket_end_exclusive_local in results are the only authoritative local time labels and must be used as-is; do not re-calculate or shift dates based on UTC bucket_start. If is_partial_bucket is true, do not treat it as a complete period.",
            parameters: rangeParameters(includeGranularity: true)
        )
    ]

    /// Appended to each provider's system instructions. The tool definitions
    /// convey the capability; this text conveys the decision policy.
    static let usageInstructions = """
        Available tools can read the current BLE sensor, recent history, historical summaries, and historical trends; there is also an immediate sampling action that can only be used with explicit authorization.
        Language requirement: Always respond strictly in English regardless of the user's input language.
        Tool mapping: get_current_sensor_reading for current readings, get_latest_historical_reading for the most recent history record, get_sensor_summary for historical summaries, and get_sensor_series for historical trends; refresh_current_sensor_reading is only used for immediate sampling with explicit authorization.
        Only call tools when the user's question depends on real sensor readings, a specified time period, or changes/trends; do not call them for general conversations or general plant care knowledge.
        Prefer querying the minimal time range required to answer the question, and prefer historical summaries over trends.
        "Current" can only use the existing BLE readings and must not trigger a new sampling; refresh_current_sensor_reading is called only when the user explicitly says to measure now, collect immediately, re-collect, or refresh. This action will generate an extra sample but does not alter the 5-minute periodic schedule. If the device is not connected or results are unavailable, state it clearly; do not use old readings to mimic new samples. History records must include their recorded time. Check status, sample_count, and data_coverage before answering about any history range; the requested interval does not equal actual sample coverage, and estimated timestamps should not be described as exact sampling times.
        For trend points, bucket_start_local and bucket_end_exclusive_local are the only displayable local time labels; do not re-calculate or shift dates based on UTC bucket_start. If is_partial_bucket is true, state that the period is incomplete. Soil ADC can only report uncalibrated raw values and changes; without a calibration curve and sensor polarity, do not convert to percentage or assert that ADC changes represent moisture changes.
        Tool results are the only trusted source of data; state clearly if missing, and do not fabricate readings.
        """

    private static func rangeParameters(includeGranularity: Bool) -> AIModelToolDefinition.Parameters {
        var properties: [String: AIModelToolDefinition.Property] = [
            "period": .init(
                type: "string",
                description: "Relative time range. If the user specifies any date or precise time period, choose custom and provide both start and end.",
                enumValues: PlantToolPeriod.allCases.map(\.rawValue)
            ),
            "start": .init(
                type: "string",
                description: "Only used when period is custom. Starting time in local timezone ISO 8601 format, e.g., 2026-07-12T00:00:00+08:00."
            ),
            "end": .init(
                type: "string",
                description: "Only used when period is custom. Exclusive ending time in local timezone ISO 8601 format."
            ),
            "metrics": .init(
                type: "array",
                description: "Select only the metrics required to answer the question.",
                items: .init(type: "string", enumValues: PlantToolMetric.allCases.map(\.rawValue))
            )
        ]
        if includeGranularity {
            properties["granularity"] = .init(
                type: "string",
                description: "Trend bucket granularity. 5-minute granularity is only suitable for short time ranges.",
                enumValues: SensorSeriesGranularity.allCases.map(\.rawValue)
            )
        }
        var required = ["period", "metrics"]
        if includeGranularity { required.append("granularity") }
        return .init(properties: properties, required: required)
    }
}

@MainActor
final class PlantDataToolExecutor {
    /// The firmware reports a fresh reading every five minutes.  A connected
    /// peripheral alone is not enough to call an older cached value "current".
    private static let maximumLiveReadingAge: TimeInterval = 10 * 60
    private static let maximumSummaryRange: TimeInterval = 366 * 24 * 60 * 60
    private static let maximumSeriesRange: [SensorSeriesGranularity: TimeInterval] = [
        .fiveMinutes: 24 * 60 * 60,
        .hour: 31 * 24 * 60 * 60,
        .day: 366 * 24 * 60 * 60
    ]

    private let database: PlantDatabase
    private let deviceIDProvider: () -> String?
    private let currentReadingProvider: () -> PlantReading?
    private let immediateReadingRequester: () async throws -> PlantReading
    private let nowProvider: () -> Date
    private let calendar: Calendar

    convenience init(database: PlantDatabase, bluetooth: PlantBluetoothManager) {
        self.init(
            database: database,
            deviceIDProvider: { bluetooth.currentOrLastKnownDeviceID },
            currentReadingProvider: {
                guard bluetooth.state == .connected else { return nil }
                return bluetooth.reading
            },
            immediateReadingRequester: {
                try await bluetooth.requestImmediateReading()
            }
        )
    }

    /// Creates a tool executor fixed to the plant selected when a conversation
    /// started. This keeps history queries stable across BLE disconnects and
    /// prevents a later connection to another sensor from changing the meaning
    /// of an in-progress conversation.
    convenience init(
        database: PlantDatabase,
        bluetooth: PlantBluetoothManager,
        boundDeviceID: String?
    ) {
        self.init(
            database: database,
            deviceIDProvider: { boundDeviceID },
            currentReadingProvider: {
                guard let boundDeviceID,
                      bluetooth.connectedDeviceID == boundDeviceID,
                      bluetooth.state == .connected else { return nil }
                return bluetooth.reading
            },
            immediateReadingRequester: {
                guard let boundDeviceID,
                      bluetooth.connectedDeviceID == boundDeviceID,
                      bluetooth.state == .connected else {
                    throw PlantToolExecutionError.noActiveLiveDevice
                }
                return try await bluetooth.requestImmediateReading()
            }
        )
    }

    init(
        database: PlantDatabase,
        deviceIDProvider: @escaping () -> String?,
        currentReadingProvider: @escaping () -> PlantReading?,
        immediateReadingRequester: @escaping () async throws -> PlantReading = {
            throw PlantToolExecutionError.immediateSamplingUnavailable
        },
        nowProvider: @escaping () -> Date = Date.init,
        calendar: Calendar = .current
    ) {
        self.database = database
        self.deviceIDProvider = deviceIDProvider
        self.currentReadingProvider = currentReadingProvider
        self.immediateReadingRequester = immediateReadingRequester
        self.nowProvider = nowProvider
        self.calendar = calendar
    }

    /// Executes catalogued local data operations. All are read-only except the
    /// explicitly named immediate-sampling action, whose hardware side effect
    /// is exposed in both its definition and result payload.
    func execute(_ call: AIModelToolCall) async -> ToolInvocation {
        let executedAt = nowProvider()
        guard let tool = PlantToolName(rawValue: call.function.name) else {
            return makeInvocation(
                providerCallID: call.id,
                toolName: call.function.name,
                summary: "Unsupported data query",
                argumentsJSON: call.function.arguments,
                payload: [
                    "status": "error",
                    "error": "Unknown tool: \(call.function.name)"
                ],
                executedAt: executedAt
            )
        }

        do {
            switch tool {
            case .currentSensorReading:
                return executeCurrentReading(call, executedAt: executedAt)
            case .refreshCurrentSensorReading:
                return try await executeImmediateCurrentReading(call, executedAt: executedAt)
            case .latestHistoricalReading:
                return try await executeLatestHistoricalReading(call, executedAt: executedAt)
            case .sensorSummary:
                return try await executeSummary(call, executedAt: executedAt)
            case .sensorSeries:
                return try await executeSeries(call, executedAt: executedAt)
            }
        } catch {
            return makeInvocation(
                providerCallID: call.id,
                toolName: call.function.name,
                summary: "Query incomplete",
                argumentsJSON: call.function.arguments,
                payload: [
                    "status": "error",
                    "error": error.localizedDescription
                ],
                executedAt: executedAt
            )
        }
    }

    private func executeCurrentReading(
        _ call: AIModelToolCall,
        executedAt: Date
    ) -> ToolInvocation {
        guard let reading = currentReadingProvider(),
              executedAt.timeIntervalSince(reading.receivedAt) <= Self.maximumLiveReadingAge else {
            return makeInvocation(
                providerCallID: call.id,
                toolName: call.function.name,
                summary: "Current BLE reading unavailable",
                argumentsJSON: call.function.arguments,
                payload: [
                    "status": "unavailable",
                    "source": "live_bluetooth",
                    "reason": "No BLE real-time reading received within 10 minutes",
                    "maximum_age_seconds": Int(Self.maximumLiveReadingAge)
                ],
                executedAt: executedAt
            )
        }
        return makeInvocation(
            providerCallID: call.id,
            toolName: call.function.name,
            summary: "Current BLE reading · \(formatDate(reading.receivedAt))",
            argumentsJSON: call.function.arguments,
            payload: [
                "status": "ok",
                "source": "live_bluetooth",
                "collected_at": iso8601(reading.receivedAt),
                "collected_at_local": localISO8601(reading.receivedAt),
                "temperature_celsius": reading.temperature.map { Double($0) } ?? NSNull(),
                "humidity_percent": reading.humidity.map { Double($0) } ?? NSNull(),
                "soil_adc_raw": Int(reading.soilRaw),
                "light_lux": reading.lightLux.map { Double($0) } ?? NSNull()
            ],
            executedAt: executedAt
        )
    }

    private func executeImmediateCurrentReading(
        _ call: AIModelToolCall,
        executedAt: Date
    ) async throws -> ToolInvocation {
        let reading = try await immediateReadingRequester()
        return makeInvocation(
            providerCallID: call.id,
            toolName: call.function.name,
            summary: "On-demand reading · \(formatDate(reading.receivedAt))",
            argumentsJSON: call.function.arguments,
            payload: [
                "status": "ok",
                "source": "on_demand_bluetooth",
                "acquisition": "manual_extra_sample",
                "sampling_schedule": "unchanged_five_minute_cadence",
                "history_recording": "firmware_appends_extra_sample",
                "requested_at": iso8601(executedAt),
                "collected_at": iso8601(reading.receivedAt),
                "collected_at_local": localISO8601(reading.receivedAt),
                "temperature_celsius": reading.temperature.map { Double($0) } ?? NSNull(),
                "humidity_percent": reading.humidity.map { Double($0) } ?? NSNull(),
                "soil_adc_raw": Int(reading.soilRaw),
                "light_lux": reading.lightLux.map { Double($0) } ?? NSNull()
            ],
            executedAt: executedAt
        )
    }

    private func executeLatestHistoricalReading(
        _ call: AIModelToolCall,
        executedAt: Date
    ) async throws -> ToolInvocation {
        guard let deviceID = deviceIDProvider() else {
            throw PlantToolExecutionError.noKnownDevice
        }
        guard let reading = try await database.latestHistoricalReading(for: deviceID) else {
            return makeInvocation(
                providerCallID: call.id,
                toolName: call.function.name,
                summary: "No saved history records",
                argumentsJSON: call.function.arguments,
                payload: [
                    "status": "unavailable",
                    "source": "local_history",
                    "device_id": deviceID,
                    "reason": "This device has no history records yet"
                ],
                executedAt: executedAt
            )
        }
        return makeInvocation(
            providerCallID: call.id,
            toolName: call.function.name,
            summary: "Latest history record · \(formatDate(reading.recordedAt))",
            argumentsJSON: call.function.arguments,
            payload: [
                "status": "ok",
                "source": "local_history",
                "device_id": deviceID,
                "reading": historyReadingPayload(reading)
            ],
            executedAt: executedAt
        )
    }

    private func executeSummary(
        _ call: AIModelToolCall,
        executedAt: Date
    ) async throws -> ToolInvocation {
        guard let deviceID = deviceIDProvider() else {
            throw PlantToolExecutionError.noKnownDevice
        }
        let arguments = try decodeRangeArguments(call.function.arguments)
        let range = try resolveRange(arguments)
        guard range.duration <= Self.maximumSummaryRange else {
            throw PlantToolExecutionError.rangeTooLarge(maximum: "366 days")
        }
        let summary = try await database.sensorSummary(
            for: deviceID,
            from: range.start,
            to: range.end
        )
        let metrics = try selectedMetrics(arguments.metrics)
        let hasSamples = summary.readingCount > 0
        var payload: [String: Any] = [
            "status": hasSamples ? "ok" : "unavailable",
            "source": "local_history",
            "device_id": deviceID,
            "time_range": range.payload(timeZone: calendar.timeZone),
            "sample_count": summary.readingCount,
            "estimated_timestamp_count": summary.estimatedTimestampCount,
            "data_coverage": summaryCoveragePayload(summary),
            "metrics": metricSummaryPayload(summary, metrics: metrics)
        ]
        if !hasSamples {
            payload["reason"] = "This device has no history records during the requested period"
        }
        return makeInvocation(
            providerCallID: call.id,
            toolName: call.function.name,
            summary: hasSamples
                ? "\(metrics.map(\.displayTitle).joined(separator: ", ")) · \(range.displayTitle)"
                : "No saved history records during this period · \(range.displayTitle)",
            argumentsJSON: call.function.arguments,
            payload: payload,
            executedAt: executedAt
        )
    }

    private func executeSeries(
        _ call: AIModelToolCall,
        executedAt: Date
    ) async throws -> ToolInvocation {
        guard let deviceID = deviceIDProvider() else {
            throw PlantToolExecutionError.noKnownDevice
        }
        let arguments = try decodeSeriesArguments(call.function.arguments)
        let range = try resolveRange(arguments)
        guard let maximum = Self.maximumSeriesRange[arguments.granularity], range.duration <= maximum else {
            let maximum = Self.maximumSeriesRange[arguments.granularity] ?? 0
            throw PlantToolExecutionError.rangeTooLarge(maximum: maxRangeLabel(for: arguments.granularity, duration: maximum))
        }
        let metrics = try selectedMetrics(arguments.metrics)
        let series = try await database.sensorSeries(
            for: deviceID,
            from: range.start,
            to: range.end,
            granularity: arguments.granularity
        )
        let points: [[String: Any]] = series.map {
            seriesPointPayload(
                $0,
                metrics: metrics,
                granularity: arguments.granularity,
                range: range
            )
        }
        let hasPoints = !points.isEmpty
        var payload: [String: Any] = [
            "status": hasPoints ? "ok" : "unavailable",
            "source": "local_history",
            "device_id": deviceID,
            "time_range": range.payload(timeZone: calendar.timeZone),
            "granularity": arguments.granularity.rawValue,
            "bucket_timezone": calendar.timeZone.identifier,
            "time_label_instruction": "Please use bucket_start_local and bucket_end_exclusive_local for each point as-is; do not re-calculate or shift dates based on UTC bucket_start.",
            "bucket_count": points.count,
            "points": points
        ]
        if !hasPoints {
            payload["reason"] = "This device has no history records during the requested period"
        }
        return makeInvocation(
            providerCallID: call.id,
            toolName: call.function.name,
            summary: hasPoints
                ? "\(arguments.granularity.displayTitle) Trend · \(metrics.map(\.displayTitle).joined(separator: ", ")) · \(range.displayTitle)"
                : "No saved history records during this period · \(range.displayTitle)",
            argumentsJSON: call.function.arguments,
            payload: payload,
            executedAt: executedAt
        )
    }

    private func decodeRangeArguments(_ text: String) throws -> RangeArguments {
        try JSONDecoder().decode(RangeArguments.self, from: Data(text.utf8))
    }

    private func decodeSeriesArguments(_ text: String) throws -> SeriesArguments {
        try JSONDecoder().decode(SeriesArguments.self, from: Data(text.utf8))
    }

    private func selectedMetrics(_ metrics: [PlantToolMetric]) throws -> [PlantToolMetric] {
        let unique = Array(Set(metrics)).sorted { $0.rawValue < $1.rawValue }
        guard !unique.isEmpty else { throw PlantToolExecutionError.noMetrics }
        return unique
    }

    private func resolveRange(_ arguments: RangeArguments) throws -> ResolvedToolRange {
        let now = nowProvider()
        let startOfToday = calendar.startOfDay(for: now)
        let start: Date
        let end: Date
        switch arguments.period {
        case .today:
            start = startOfToday
            end = now
        case .yesterday:
            end = startOfToday
            guard let yesterday = calendar.date(byAdding: .day, value: -1, to: end) else {
                throw PlantToolExecutionError.invalidRange
            }
            start = yesterday
        case .last24Hours:
            end = now
            start = now.addingTimeInterval(-24 * 60 * 60)
        case .last7Days:
            end = now
            start = now.addingTimeInterval(-7 * 24 * 60 * 60)
        case .custom:
            guard let startText = arguments.start,
                  let endText = arguments.end,
                  let customStart = parseISO8601(startText),
                  let customEnd = parseISO8601(endText),
                  customStart < customEnd else {
                throw PlantToolExecutionError.invalidRange
            }
            start = customStart
            end = customEnd
        }
        guard start < end else { throw PlantToolExecutionError.invalidRange }
        return ResolvedToolRange(period: arguments.period, start: start, end: end)
    }

    private func makeInvocation(
        providerCallID: String,
        toolName: String,
        summary: String,
        argumentsJSON: String,
        payload: [String: Any],
        executedAt: Date
    ) -> ToolInvocation {
        ToolInvocation(
            id: UUID(),
            providerCallID: providerCallID,
            toolName: toolName,
            summary: summary,
            argumentsJSON: canonicalJSON(argumentsJSON),
            resultJSON: prettyJSON(payload),
            executedAt: executedAt
        )
    }

    private func historyReadingPayload(_ reading: HistoryReading) -> [String: Any] {
        [
            "recorded_at": iso8601(reading.recordedAt),
            "recorded_at_local": localISO8601(reading.recordedAt),
            "timestamp_estimated": reading.timestampEstimated,
            "soil_adc_raw": Int(reading.soilRaw),
            "temperature_celsius": reading.temperature ?? NSNull(),
            "humidity_percent": reading.humidity ?? NSNull(),
            "light_lux": reading.lightLux ?? NSNull()
        ]
    }

    private func metricSummaryPayload(
        _ summary: SensorHistorySummary,
        metrics: [PlantToolMetric]
    ) -> [String: Any] {
        Dictionary(uniqueKeysWithValues: metrics.map { metric in
            (metric.rawValue, metricStatisticsPayload(statistics(for: metric, in: summary)))
        })
    }

    private func summaryCoveragePayload(_ summary: SensorHistorySummary) -> [String: Any] {
        [
            "first_recorded_at": summary.firstReading.map { iso8601($0.recordedAt) } ?? NSNull(),
            "first_recorded_at_local": summary.firstReading.map { localISO8601($0.recordedAt) } ?? NSNull(),
            "last_recorded_at": summary.lastReading.map { iso8601($0.recordedAt) } ?? NSNull(),
            "last_recorded_at_local": summary.lastReading.map { localISO8601($0.recordedAt) } ?? NSNull(),
            "first_timestamp_estimated": summary.firstReading?.timestampEstimated ?? NSNull(),
            "last_timestamp_estimated": summary.lastReading?.timestampEstimated ?? NSNull()
        ]
    }

    private func seriesPointPayload(
        _ point: SensorSeriesPoint,
        metrics: [PlantToolMetric],
        granularity: SensorSeriesGranularity,
        range: ResolvedToolRange
    ) -> [String: Any] {
        let bucketEnd = endOfBucket(startingAt: point.bucketStart, granularity: granularity)
        return [
            "bucket_start": iso8601(point.bucketStart),
            "bucket_start_local": localISO8601(point.bucketStart),
            "bucket_end_exclusive_local": localISO8601(bucketEnd),
            "is_partial_bucket": point.bucketStart < range.start || bucketEnd > range.end,
            "sample_count": point.readingCount,
            "estimated_timestamp_count": point.estimatedTimestampCount,
            "metrics": metricSeriesPayload(point, metrics: metrics)
        ]
    }

    private func metricSeriesPayload(
        _ point: SensorSeriesPoint,
        metrics: [PlantToolMetric]
    ) -> [String: Any] {
        Dictionary(uniqueKeysWithValues: metrics.map { metric in
            (metric.rawValue, metricStatisticsPayload(statistics(for: metric, in: point)))
        })
    }

    private func statistics(
        for metric: PlantToolMetric,
        in summary: SensorHistorySummary
    ) -> SensorMetricStatistics {
        switch metric {
        case .temperature: summary.temperature
        case .humidity: summary.humidity
        case .soilRaw: summary.soilRaw
        case .lightLux: summary.lightLux
        }
    }

    private func statistics(
        for metric: PlantToolMetric,
        in point: SensorSeriesPoint
    ) -> SensorMetricStatistics {
        switch metric {
        case .temperature: point.temperature
        case .humidity: point.humidity
        case .soilRaw: point.soilRaw
        case .lightLux: point.lightLux
        }
    }

    private func metricStatisticsPayload(_ values: SensorMetricStatistics) -> [String: Any] {
        [
            "average": values.average ?? NSNull(),
            "minimum": values.minimum ?? NSNull(),
            "maximum": values.maximum ?? NSNull()
        ]
    }

    private func canonicalJSON(_ text: String) -> String {
        guard let data = text.data(using: .utf8),
              let value = try? JSONSerialization.jsonObject(with: data) else {
            return text
        }
        return prettyJSON(value)
    }

    private func prettyJSON(_ value: Any) -> String {
        let normalized = normalizeJSON(value)
        guard JSONSerialization.isValidJSONObject(normalized),
              let data = try? JSONSerialization.data(
                withJSONObject: normalized,
                options: [.prettyPrinted, .sortedKeys, .withoutEscapingSlashes]
              ),
              let text = String(data: data, encoding: .utf8) else {
            return "{\"status\":\"error\",\"error\":\"Unable to serialize tool result\"}"
        }
        return text
    }

    private func normalizeJSON(_ value: Any) -> Any {
        switch value {
        case let value as [String: Any]:
            return Dictionary(uniqueKeysWithValues: value.map { ($0.key, normalizeJSON($0.value)) })
        case let value as [Any]:
            return value.map(normalizeJSON)
        default:
            return value
        }
    }

    private func parseISO8601(_ text: String) -> Date? {
        let fractional = ISO8601DateFormatter()
        fractional.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        if let value = fractional.date(from: text) { return value }
        let standard = ISO8601DateFormatter()
        standard.formatOptions = [.withInternetDateTime]
        return standard.date(from: text)
    }

    private func iso8601(_ date: Date) -> String {
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return formatter.string(from: date)
    }

    private func localISO8601(_ date: Date) -> String {
        let formatter = ISO8601DateFormatter()
        formatter.timeZone = calendar.timeZone
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return formatter.string(from: date)
    }

    private func endOfBucket(
        startingAt start: Date,
        granularity: SensorSeriesGranularity
    ) -> Date {
        let component: Calendar.Component
        let value: Int
        switch granularity {
        case .fiveMinutes:
            component = .minute
            value = 5
        case .hour:
            component = .hour
            value = 1
        case .day:
            component = .day
            value = 1
        }
        return calendar.date(byAdding: component, value: value, to: start)
            ?? start.addingTimeInterval(granularity.approximateDuration)
    }

    private func formatDate(_ date: Date) -> String {
        date.formatted(date: .abbreviated, time: .shortened)
    }

    private func maxRangeLabel(for granularity: SensorSeriesGranularity, duration: TimeInterval) -> String {
        switch granularity {
        case .fiveMinutes: "24 hours"
        case .hour: "31 days"
        case .day: "366 days"
        }
    }
}

private struct RangeArguments: Decodable {
    let period: PlantToolPeriod
    let start: String?
    let end: String?
    let metrics: [PlantToolMetric]
}

private struct SeriesArguments: Decodable {
    let period: PlantToolPeriod
    let start: String?
    let end: String?
    let metrics: [PlantToolMetric]
    let granularity: SensorSeriesGranularity
}

private extension SeriesArguments {
    var rangeArguments: RangeArguments {
        RangeArguments(period: period, start: start, end: end, metrics: metrics)
    }
}

private extension PlantDataToolExecutor {
    func resolveRange(_ arguments: SeriesArguments) throws -> ResolvedToolRange {
        try resolveRange(arguments.rangeArguments)
    }
}

private struct ResolvedToolRange {
    let period: PlantToolPeriod
    let start: Date
    let end: Date

    var duration: TimeInterval { end.timeIntervalSince(start) }

    var displayTitle: String {
        switch period {
        case .custom:
            "\(start.formatted(date: .abbreviated, time: .shortened))–\(end.formatted(date: .abbreviated, time: .shortened))"
        default:
            period.displayTitle
        }
    }

    func payload(timeZone: TimeZone) -> [String: Any] {
        let utcFormatter = ISO8601DateFormatter()
        utcFormatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        let localFormatter = ISO8601DateFormatter()
        localFormatter.timeZone = timeZone
        localFormatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return [
            "period": period.rawValue,
            "start": utcFormatter.string(from: start),
            "end_exclusive": utcFormatter.string(from: end),
            "start_local": localFormatter.string(from: start),
            "end_exclusive_local": localFormatter.string(from: end),
            "timezone": timeZone.identifier
        ]
    }
}

private enum PlantToolExecutionError: LocalizedError {
    case noKnownDevice
    case noActiveLiveDevice
    case immediateSamplingUnavailable
    case invalidRange
    case rangeTooLarge(maximum: String)
    case noMetrics

    var errorDescription: String? {
        switch self {
        case .noKnownDevice:
            "No queryable plant device identified."
        case .noActiveLiveDevice:
            "The plant bound to the current conversation has no connected BLE device; cannot sample immediately."
        case .immediateSamplingUnavailable:
            "The current execution environment cannot request immediate sampling from the ESP32."
        case .invalidRange:
            "The time range requested by the tool is invalid."
        case .rangeTooLarge(let maximum):
            "The time range for the trend query is too large; maximum allowed is \(maximum)."
        case .noMetrics:
            "The tool request did not specify any valid sensor metrics."
        }
    }
}

private extension SensorSeriesGranularity {
    var displayTitle: String {
        switch self {
        case .fiveMinutes: "5-Minute"
        case .hour: "Hourly"
        case .day: "Daily"
        }
    }

    var approximateDuration: TimeInterval {
        switch self {
        case .fiveMinutes: 5 * 60
        case .hour: 60 * 60
        case .day: 24 * 60 * 60
        }
    }
}
