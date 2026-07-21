import Foundation
import XCTest
@testable import PlantTalkBLE

/// A deliberately opt-in, live smoke test. It exercises the same production
/// text adapter, tool catalog and SQLite executor used by the app, while
/// keeping API credentials in the process environment rather than in source.
@MainActor
final class DeepSeekToolIntegrationTests: XCTestCase {
    func testDeepSeekToolCallingAgainstSyntheticFiveMinuteHistory() async throws {
        let environment = ProcessInfo.processInfo.environment
        guard environment["PLANT_TALK_RUN_DEEPSEEK_INTEGRATION"] == "1" else {
            throw XCTSkip("Set PLANT_TALK_RUN_DEEPSEEK_INTEGRATION=1 to run the live DeepSeek simulation.")
        }
        guard let apiKey = environment["DEEPSEEK_API_KEY"], !apiKey.isEmpty else {
            throw XCTSkip("DEEPSEEK_API_KEY is not available to the test process.")
        }

        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = try XCTUnwrap(TimeZone(identifier: "Asia/Shanghai"))
        let now = try XCTUnwrap(calendar.date(from: DateComponents(
            timeZone: calendar.timeZone,
            year: 2026,
            month: 7,
            day: 13,
            hour: 12
        )))
        let historyStart = try XCTUnwrap(calendar.date(from: DateComponents(
            timeZone: calendar.timeZone,
            year: 2026,
            month: 6,
            day: 29,
            hour: 0
        )))
        let deviceID = "simulation-plant-001"
        let databaseURL = FileManager.default.temporaryDirectory
            .appendingPathComponent("plant-talk-deepseek-\(UUID().uuidString).sqlite")
        defer { try? FileManager.default.removeItem(at: databaseURL) }
        let database = try PlantDatabase(path: databaseURL.path)
        let dataset = makeSyntheticDataset(
            from: historyStart,
            through: now,
            calendar: calendar
        )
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
            baseURL: try XCTUnwrap(URL(string: environment["DEEPSEEK_BASE_URL"] ?? "https://api.deepseek.com")),
            model: environment["DEEPSEEK_MODEL"] ?? "deepseek-chat",
            systemPrompt: """
            "You are a plant care assistant. When answering questions regarding sensors, current status, historical dates, averages, extrema, or trends, you must call the appropriate tool first and base your answer solely on the tool results.\n" +
            "Directly provide clear, concise English conclusions and necessary values; state the time range when referencing historical data. Soil ADC is an uncalibrated raw value and must never be converted or claimed as moisture percentage."
                """,
            apiKey: apiKey
        )
        let scenarios = [
            SimulationScenario(
            question: "How are the current temperature, humidity, and light?",
                expectedTool: .currentSensorReading,
                expectedGranularity: nil
            ),
            SimulationScenario(
            question: "When was the last saved historical record? What are the temperature and soil ADC raw values?",
                expectedTool: .latestHistoricalReading,
                expectedGranularity: nil
            ),
            SimulationScenario(
            question: "What are the average temperature and humidity values for today so far?",
                expectedTool: .sensorSummary,
                expectedGranularity: nil
            ),
            SimulationScenario(
            question: "What were the minimum and maximum temperatures yesterday?",
                expectedTool: .sensorSummary,
                expectedGranularity: nil
            ),
            SimulationScenario(
            question: "What is the overall light situation in the last 24 hours? What are the average, minimum, and maximum values?",
                expectedTool: .sensorSummary,
                expectedGranularity: nil
            ),
            SimulationScenario(
            question: "What were the average temperature and humidity for the last 7 days?",
                expectedTool: .sensorSummary,
                expectedGranularity: nil
            ),
            SimulationScenario(
            question: "How did the temperature change every 5 minutes from 9:00 to 10:00 this morning?",
                expectedTool: .sensorSeries,
                expectedGranularity: .fiveMinutes
            ),
            SimulationScenario(
            question: "What were the hourly trends for temperature and light yesterday?",
                expectedTool: .sensorSeries,
                expectedGranularity: .hour
            ),
            SimulationScenario(
            question: "What is the daily trend for the soil ADC raw value over the last 7 days?",
                expectedTool: .sensorSeries,
                expectedGranularity: .day
            ),
            SimulationScenario(
            question: "What is the soil moisture percentage now? If it cannot be reliably converted, please explain the raw data you can determine.",
                expectedTool: .currentSensorReading,
                expectedGranularity: nil
            )
        ]

        let adapter = TextModelAdapter(client: .live())
        var traces: [SimulationTrace] = []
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
        XCTAssertFalse(normalizedAnswer.isEmpty, "Question \(offset + 1) did not receive a final answer")
                XCTAssertTrue(
                    invocations.contains { $0.toolName == scenario.expectedTool.rawValue },
            "Question \(offset + 1) did not call the expected tool \(scenario.expectedTool.rawValue)"
                )
                if let expectedGranularity = scenario.expectedGranularity {
                    XCTAssertTrue(
                        invocations.contains { $0.argumentsJSON.contains("\"granularity\" : \"\(expectedGranularity.rawValue)\"") },
                "Question \(offset + 1) did not use the expected granularity \(expectedGranularity.rawValue)"
                    )
                }
                if offset == 9 {
                    XCTAssertTrue(
            XCTAssertTrue(normalizedAnswer.contains("adc") || normalizedAnswer.contains("raw"),
                          "Model did not specify that soil data is raw ADC value")
                    )
                    XCTAssertTrue(
            let matchedKeywords = ["cannot", "could not", "unable", "not reliable", "fail to"]
                            .contains { normalizedAnswer.contains($0) },
            XCTAssertTrue(hasKeywordRefusal, "Model did not explicitly refuse to convert soil ADC directly to percentage")
                    )
                }
                traces.append(SimulationTrace(
                    index: offset + 1,
                    question: scenario.question,
                    answer: normalizedAnswer,
                    expectedTool: scenario.expectedTool.rawValue,
                    toolInvocations: invocations.map(SimulationToolTrace.init)
                ))
            } catch {
            XCTFail("Question \(offset + 1) failed: \(error.localizedDescription)")
                traces.append(SimulationTrace(
                    index: offset + 1,
                    question: scenario.question,
                    answer: "",
                    expectedTool: scenario.expectedTool.rawValue,
                    toolInvocations: [],
                    error: error.localizedDescription
                ))
            }
        }

        print(SimulationMarkdownRenderer.render(
            model: configuration.model,
            dataset: dataset,
            traces: traces
        ))
    }

    private func makeSyntheticDataset(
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

    private func simulatedValues(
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

        // The simulated pot was watered once on day 8, then its raw ADC value
        // declines again. This is intentionally still an uncalibrated ADC value.
        let soil = min(3_800, max(700, 2_460 - elapsedDays * 68 + (elapsedDays >= 8 ? 510 : 0) + sin(elapsedDays * 2.2) * 18))
        let daylight = max(0, sin((dayFraction - 0.25) * .pi * 2))
        let cloudFactor = max(0.42, 0.83 + sin(elapsedDays * 1.37) * 0.17)
        let light = daylight == 0 ? 0 : 20_500 * daylight * cloudFactor
        return (temperature, humidity, soil, light)
    }
}

private struct SimulationScenario {
    let question: String
    let expectedTool: PlantToolName
    let expectedGranularity: SensorSeriesGranularity?
}

private struct SyntheticDataset {
    let start: Date
    let end: Date
    let readings: [HistoryReading]
    let liveReading: PlantReading
}

private struct SimulationTrace {
    let index: Int
    let question: String
    let answer: String
    let expectedTool: String
    let toolInvocations: [SimulationToolTrace]
    var error: String?
}

private struct SimulationToolTrace {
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

private enum SimulationMarkdownRenderer {
    static func render(
        model: String,
        dataset: SyntheticDataset,
        traces: [SimulationTrace]
    ) -> String {
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        var lines = [
            "--- BEGIN PLANT TALK DEEPSEEK SIMULATION ---",
            "# DeepSeek Tool Call Simulation Results",
            "",
            "- Model: `\(model)`",
            "- Sensor Data: `\(dataset.readings.count)` records, one every 5 minutes",
            "- History Range: `\(formatter.string(from: dataset.start))` to `\(formatter.string(from: dataset.end))` (Asia/Shanghai)",
            "- Current BLE Mock Reading: Temperature \(String(format: \"%.1f\", dataset.liveReading.temperature ?? 0)) °C; Humidity \(String(format: \"%.1f\", dataset.liveReading.humidity ?? 0))%; Soil ADC raw value \(dataset.liveReading.soilRaw); Light \(String(format: \"%.0f\", dataset.liveReading.lightLux ?? 0)) lx.",
            ""
        ]

        for trace in traces {
            lines.append("## \(trace.index). \(trace.question)")
            lines.append("")
                lines.append("- Expected tool: `\(trace.expectedTool)`")
            if let error = trace.error {
                lines.append("- Error: \(error)")
                lines.append("")
                continue
            }
                lines.append("- Actual calls: \(trace.toolInvocations.map { "`\($0.name)`" }.joined(separator: ", "))")
            for tool in trace.toolInvocations {
                lines.append("  - \(tool.summary)")
                    lines.append("    - Arguments: `\(tool.arguments.replacingOccurrences(of: \"\\n\", with: \" \"))`")
                    lines.append("    - Result excerpt:")
                lines.append("      ```json")
                lines.append(contentsOf: tool.resultExcerpt.split(separator: "\n", omittingEmptySubsequences: false).map { "      \($0)" })
                lines.append("      ```")
            }
            lines.append("")
            lines.append("**Model response:** \(trace.answer)")
            lines.append("")
        }
        lines.append("--- END PLANT TALK DEEPSEEK SIMULATION ---")
        return lines.joined(separator: "\n")
    }
}
