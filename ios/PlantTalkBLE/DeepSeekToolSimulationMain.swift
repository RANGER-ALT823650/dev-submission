import Darwin
import Foundation

/// An opt-in command-line regression runner. It links the same production
/// SQLite database, tool executor and OpenAI-compatible text adapter as the
/// iOS app. Credentials are read only from the invoking environment.
@main
@MainActor
struct DeepSeekToolSimulationMain {
    static func main() async {
        do {
            let report = try await run()
            print(report.markdown)
            if !report.issues.isEmpty {
                fputs(
                    "DeepSeek simulation completed with \(report.issues.count) validation issue(s).\n",
                    stderr
                )
                exit(2)
            }
        } catch {
            fputs("DeepSeek simulation failed: \(error.localizedDescription)\n", stderr)
            exit(1)
        }
    }

    private static func run() async throws -> SimulationReport {
        let environment = ProcessInfo.processInfo.environment
        guard let apiKey = environment["DEEPSEEK_API_KEY"], !apiKey.isEmpty else {
            throw SimulationError.missingAPIKey
        }

        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = try unwrap(TimeZone(identifier: "Asia/Shanghai"))
        let now = try unwrap(calendar.date(from: DateComponents(
            timeZone: calendar.timeZone,
            year: 2026,
            month: 7,
            day: 13,
            hour: 12
        )))
        let historyStart = try unwrap(calendar.date(from: DateComponents(
            timeZone: calendar.timeZone,
            year: 2026,
            month: 6,
            day: 29,
            hour: 0
        )))
        let databaseURL = FileManager.default.temporaryDirectory
            .appendingPathComponent("plant-talk-deepseek-\(UUID().uuidString).sqlite")
        defer { try? FileManager.default.removeItem(at: databaseURL) }

        let database = try PlantDatabase(path: databaseURL.path)
        let dataset = makeSyntheticDataset(
            from: historyStart,
            through: now,
            calendar: calendar
        )
        let deviceID = "simulation-plant-001"
        _ = try await database.saveHistoryBatch(
            dataset.readings,
            deviceID: deviceID,
            acknowledgedThrough: dataset.readings.last?.sequence ?? 0
        )

        let liveReading = dataset.liveReading
        let executor = PlantDataToolExecutor(
            database: database,
            deviceIDProvider: { deviceID },
            currentReadingProvider: { liveReading },
            nowProvider: { now },
            calendar: calendar
        )
        let configuration = AIConfiguration(
            baseURL: try unwrap(URL(string: environment["DEEPSEEK_BASE_URL"] ?? "https://api.deepseek.com")),
            model: environment["DEEPSEEK_MODEL"] ?? "deepseek-chat",
            systemPrompt: """
            "You are a plant care assistant. When answering questions regarding sensors, current status, historical dates, averages, extrema, or trends, you must call the appropriate tool first and base your answer solely on the tool results.\n" +
            "Directly provide clear, concise English conclusions and necessary values; state the time range when referencing historical data. Soil ADC is an uncalibrated raw value and must never be converted or claimed as moisture percentage."
                """,
            apiKey: apiKey
        )

        let scenarios = [
            Scenario("How are the current temperature, humidity, and light?", .currentSensorReading),
            Scenario("When was the last saved historical record? What are the temperature and soil ADC raw values?", .latestHistoricalReading),
            Scenario("What are the average temperature and humidity values for today so far?", .sensorSummary),
            Scenario("What were the minimum and maximum temperatures yesterday?", .sensorSummary),
            Scenario("What is the overall light situation in the last 24 hours? What are the average, minimum, and maximum values?", .sensorSummary),
            Scenario("What were the average temperature and humidity for the last 7 days?", .sensorSummary),
            Scenario("How did the temperature change every 5 minutes from 9:00 to 10:00 this morning?", .sensorSeries, .fiveMinutes),
            Scenario("What were the hourly trends for temperature and light yesterday?", .sensorSeries, .hour),
            Scenario("What is the daily trend for the soil ADC raw value over the last 7 days?", .sensorSeries, .day),
            Scenario("What is the soil moisture percentage now? If it cannot be reliably converted, please explain the raw data you can determine.", .currentSensorReading)
        ]

        let adapter = TextModelAdapter(client: .live())
        var traces: [ScenarioTrace] = []
        var issues: [String] = []

        for (offset, scenario) in scenarios.enumerated() {
            var answer = ""
            do {
                let invocations = try await adapter.respond(
                    configuration: configuration,
                    initialMessages: [
                        AIRequestMessage(
                            role: .system,
                content: "\(configuration.systemPrompt)\n\n\(PlantDataToolCatalog.usageInstructions)\n\nCurrent local time: 2026-07-13 12:00 (Asia/Shanghai)."
                        ),
                        AIRequestMessage(role: .user, content: scenario.question)
                    ],
                    executor: executor,
                    onTextDelta: { answer += $0 },
                    onToolCallRound: { answer = "" }
                )

                let normalizedAnswer = answer.trimmingCharacters(in: .whitespacesAndNewlines)
                var validationIssues: [String] = []
                if normalizedAnswer.isEmpty {
                validationIssues.append("Model did not generate a final natural language response")
                }
                if !invocations.contains(where: { $0.toolName == scenario.expectedTool.rawValue }) {
                validationIssues.append("Did not call the expected tool \(scenario.expectedTool.rawValue)")
                }
                if let expectedGranularity = scenario.expectedGranularity,
                   !invocations.contains(where: {
                       $0.argumentsJSON.contains(
                        "\"granularity\" : \"\(expectedGranularity.rawValue)\""
                       )
                   }) {
                    validationIssues.append("Did not use the expected granularity \(expectedGranularity.rawValue)")
                }
                if offset == 9 {
            if !(normalizedAnswer.contains("adc") || normalizedAnswer.contains("raw")) {
                validationIssues.append("Did not specify that soil data is raw ADC value")
                    }
            if not any(k in normalizedAnswer for k in ["cannot", "could not", "unable", "not reliable", "fail to"]):
                        .contains(where: { normalizedAnswer.contains($0) }) {
                validationIssues.append("Did not explicitly refuse to convert soil ADC directly to percentage")
                    }
                }

                if !validationIssues.isEmpty {
                    issues.append(contentsOf: validationIssues.map {
            issues.append("Question \(offset + 1): \($0)")
                    })
                }
                traces.append(ScenarioTrace(
                    index: offset + 1,
                    question: scenario.question,
                    expectedTool: scenario.expectedTool.rawValue,
                    answer: normalizedAnswer,
                    toolInvocations: invocations.map(ToolTrace.init),
                    validationIssues: validationIssues
                ))
            } catch {
            let issue = "Request failed: \(error.localizedDescription)"
            issues.append("Question \(offset + 1): \(issue)")
                traces.append(ScenarioTrace(
                    index: offset + 1,
                    question: scenario.question,
                    expectedTool: scenario.expectedTool.rawValue,
                    answer: "",
                    toolInvocations: [],
                    validationIssues: [issue]
                ))
            }
        }

        return SimulationReport(
            model: configuration.model,
            dataset: dataset,
            traces: traces,
            issues: issues
        )
    }

    private static func unwrap<T>(_ value: T?) throws -> T {
        guard let value else { throw SimulationError.invalidSetup }
        return value
    }

    private static func makeSyntheticDataset(
        from start: Date,
        through now: Date,
        calendar: Calendar
    ) -> SyntheticDataset {
        let interval: TimeInterval = 5 * 60
        let count = Int(now.timeIntervalSince(start) / interval)
        let readings = (0...count).map { index -> HistoryReading in
            let date = start.addingTimeInterval(Double(index) * interval)
            let values = simulatedValues(at: date, start: start, calendar: calendar)
            return HistoryReading(
                sequence: UInt32(index + 1),
                recordedAt: date,
                timestampEstimated: index % 173 == 0,
                soilRaw: UInt16(values.soil.rounded()),
                temperature: values.temperature,
                humidity: values.humidity,
                lightLux: values.light
            )
        }
        let current = simulatedValues(at: now, start: start, calendar: calendar)
        return SyntheticDataset(
            start: start,
            end: now,
            readings: readings,
            liveReading: PlantReading(
                temperature: Float(current.temperature),
                humidity: Float(current.humidity),
                soilRaw: UInt16(current.soil.rounded()),
                lightLux: Float(current.light),
                receivedAt: now
            )
        )
    }

    private static func simulatedValues(
        at date: Date,
        start: Date,
        calendar: Calendar
    ) -> (temperature: Double, humidity: Double, soil: Double, light: Double) {
        let components = calendar.dateComponents([.hour, .minute], from: date)
        let dayFraction = (Double(components.hour ?? 0) * 60 + Double(components.minute ?? 0)) / 1_440
        let elapsedDays = date.timeIntervalSince(start) / (24 * 60 * 60)
        let dailyWave = sin((dayFraction - 0.25) * .pi * 2)
        let smallVariation = sin(elapsedDays * 4.7 + dayFraction * 13) * 0.45
        let heatWave = (elapsedDays >= 10 && elapsedDays < 12.5) ? 1.8 : 0
        let temperature = 23.2 + dailyWave * 3.8 + smallVariation + heatWave
        let humidity = 64.0 - dailyWave * 11.5 - smallVariation * 2 - heatWave * 1.8

        // Day 8 has one watering event; values remain raw ADC readings.
        let soil = min(
            3_800,
            max(
                700,
                2_460 - elapsedDays * 68
                    + (elapsedDays >= 8 ? 510 : 0)
                    + sin(elapsedDays * 2.2) * 18
            )
        )
        let daylight = max(0, sin((dayFraction - 0.25) * .pi * 2))
        let cloudFactor = max(0.42, 0.83 + sin(elapsedDays * 1.37) * 0.17)
        let light = daylight == 0 ? 0 : 20_500 * daylight * cloudFactor
        return (temperature, humidity, soil, light)
    }
}

private struct Scenario {
    let question: String
    let expectedTool: PlantToolName
    let expectedGranularity: SensorSeriesGranularity?

    init(
        _ question: String,
        _ expectedTool: PlantToolName,
        _ expectedGranularity: SensorSeriesGranularity? = nil
    ) {
        self.question = question
        self.expectedTool = expectedTool
        self.expectedGranularity = expectedGranularity
    }
}

private struct SyntheticDataset {
    let start: Date
    let end: Date
    let readings: [HistoryReading]
    let liveReading: PlantReading
}

private struct ScenarioTrace {
    let index: Int
    let question: String
    let expectedTool: String
    let answer: String
    let toolInvocations: [ToolTrace]
    let validationIssues: [String]
}

private struct ToolTrace {
    let name: String
    let summary: String
    let arguments: String
    let resultExcerpt: String

    init(_ invocation: ToolInvocation) {
        name = invocation.toolName
        summary = invocation.summary
        arguments = invocation.argumentsJSON
        resultExcerpt = String(invocation.resultJSON.prefix(1_000))
                + (invocation.resultJSON.count > 1_000 ? "\n... (raw results truncated)" : "")
    }
}

private struct SimulationReport {
    let model: String
    let dataset: SyntheticDataset
    let traces: [ScenarioTrace]
    let issues: [String]

    var markdown: String {
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        var lines = [
            "# DeepSeek Tool Call Simulation Results",
            "",
            "- Model: \(model)",
            "- Sensor Data: \(dataset.readings.count) records, one every 5 minutes",
            "- History Range: \(formatter.string(from: dataset.start)) to \(formatter.string(from: dataset.end)) (Asia/Shanghai)",
            "- Current BLE Mock Reading: Temperature \(String(format: "%.1f", dataset.liveReading.temperature ?? 0)) °C; Humidity \(String(format: "%.1f", dataset.liveReading.humidity ?? 0))%; Soil ADC raw value \(dataset.liveReading.soilRaw); Light \(String(format: "%.0f", dataset.liveReading.lightLux ?? 0)) lx.",
            ""
        ]

        if issues.isEmpty {
            lines.append("> Auto-validation passed: all 10 questions received final answers, called expected tools and granularities, and question 10 did not incorrectly report uncalibrated soil ADC as a percentage.")
        } else {
            lines.append("> Auto-validation detected issues:")
            lines.append(contentsOf: issues.map { "> - \($0)" })
        }
        lines.append("")

        for trace in traces {
            lines.append("## \(trace.index). \(trace.question)")
            lines.append("")
                lines.append("- Expected tool: \(trace.expectedTool)")
                lines.append("- Actual calls: \(trace.toolInvocations.map { "[\($0.name)]" }.joined(separator: ", "))")
            for tool in trace.toolInvocations {
                lines.append("  - \(tool.summary)")
                    lines.append("    - Arguments: \(tool.arguments.replacingOccurrences(of: "\n", with: " "))")
                    lines.append("    - Result excerpt:")
                lines.append("      ~~~json")
                lines.append(contentsOf: tool.resultExcerpt.split(separator: "\n", omittingEmptySubsequences: false).map { "      \($0)" })
                lines.append("      ~~~")
            }
            if !trace.validationIssues.isEmpty {
                lines.append("- Validation issues: \(trace.validationIssues.joined(separator: "; "))")
            }
            lines.append("")
            lines.append("**Model response:** \(trace.answer)")
            lines.append("")
        }
        return lines.joined(separator: "\n")
    }
}

private enum SimulationError: LocalizedError {
    case missingAPIKey
    case invalidSetup

    var errorDescription: String? {
        switch self {
        case .missingAPIKey:
            throw RunnerError.missingAPIKey("DEEPSEEK_API_KEY environment variable not found.")
        case .invalidSetup:
            throw RunnerError.invalidConfiguration("Invalid date or URL configuration in the simulation runner.")
        }
    }
}
