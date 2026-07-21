import Foundation
import Observation

@MainActor
@Observable
final class PlantMockDataGenerator {
    static let shared = PlantMockDataGenerator()
    static let mockDeviceID = "MOCK-PLANT-001"

    private static let currentPlantDeviceIDKey = "plantTalk.currentPlantDeviceID"
    private static let mockDataActiveKey = "plantTalk.isMockDataActive"

    private(set) var isSimulating = false
    private var simulationTask: Task<Void, Never>?
    private var lastReading: PlantReading?
    private var currentSequence: UInt32 = 0

    private init() {}

    /// Performs the initial one-time mock data injection (7 days of history)
    /// and starts the 5-minute periodic live simulator.
    func importMockData(database: PlantDatabase, bluetooth: PlantBluetoothManager) async {
        guard !isSimulating else { return }

        // 1. Generate 7 days of realistic history
        let endDate = Date()
        let (historyReadings, lastSeq) = generate7DayHistory(endingAt: endDate)
        self.currentSequence = lastSeq

        do {
            _ = try await database.saveHistoryBatch(
                historyReadings,
                deviceID: Self.mockDeviceID,
                acknowledgedThrough: lastSeq
            )
        } catch {
            print("[MockDataGenerator] Failed to save initial history batch: \(error)")
        }

        // 2. Set mock device ID as current plant in preferences
        UserDefaults.standard.set(Self.mockDeviceID, forKey: Self.currentPlantDeviceIDKey)
        UserDefaults.standard.set(true, forKey: Self.mockDataActiveKey)

        // 3. Set initial live reading from the latest history point
        if let lastHistory = historyReadings.last {
            let initialReading = PlantReading(
                temperature: lastHistory.temperature.map { Float($0) },
                humidity: lastHistory.humidity.map { Float($0) },
                soilRaw: lastHistory.soilRaw,
                lightLux: lastHistory.lightLux.map { Float($0) },
                receivedAt: Date()
            )
            self.lastReading = initialReading
            bluetooth.injectMockReading(initialReading, deviceID: Self.mockDeviceID)
        }

        // 4. Start periodic 5-minute live simulator engine
        startPeriodicSimulation(database: database, bluetooth: bluetooth)
    }

    /// Resumes periodic simulation if mock data mode was previously activated.
    func resumeIfActive(database: PlantDatabase, bluetooth: PlantBluetoothManager) {
        let isActive = UserDefaults.standard.bool(forKey: Self.mockDataActiveKey)
        guard isActive, !isSimulating else { return }

        Task {
            let lastSeq = (try? await database.lastSequence(for: Self.mockDeviceID)) ?? 0
            self.currentSequence = lastSeq

            let reading = self.generateNextReading(at: Date())
            self.lastReading = reading
            bluetooth.injectMockReading(reading, deviceID: Self.mockDeviceID)

            self.startPeriodicSimulation(database: database, bluetooth: bluetooth)
        }
    }

    /// Stops the 5-minute periodic simulator engine.
    func stopSimulation() {
        simulationTask?.cancel()
        simulationTask = nil
        isSimulating = false
    }

    // MARK: - Internal Simulation Logic

    private func startPeriodicSimulation(database: PlantDatabase, bluetooth: PlantBluetoothManager) {
        simulationTask?.cancel()
        isSimulating = true

        simulationTask = Task { [weak self] in
            while !Task.isCancelled {
                // Wait 5 minutes (300 seconds) between live readings
                try? await Task.sleep(nanoseconds: 300_000_000_000)
                guard !Task.isCancelled, let self else { break }

                let now = Date()
                let reading = self.generateNextReading(at: now)
                self.lastReading = reading
                self.currentSequence += 1

                bluetooth.injectMockReading(reading, deviceID: Self.mockDeviceID)

                let historyItem = HistoryReading(
                    sequence: self.currentSequence,
                    recordedAt: now,
                    timestampEstimated: false,
                    soilRaw: reading.soilRaw,
                    temperature: reading.temperature.map { Double($0) },
                    humidity: reading.humidity.map { Double($0) },
                    lightLux: reading.lightLux.map { Double($0) }
                )

                _ = try? await database.saveHistoryBatch(
                    [historyItem],
                    deviceID: Self.mockDeviceID,
                    acknowledgedThrough: self.currentSequence
                )
            }
        }
    }

    private func generateNextReading(at date: Date) -> PlantReading {
        let calendar = Calendar.current
        let components = calendar.dateComponents([.hour, .minute], from: date)
        let timeOfDay = Double(components.hour ?? 12) + Double(components.minute ?? 0) / 60.0

        let baseTemp = 22.5 + 3.5 * sin((timeOfDay - 9.0) * .pi / 12.0)
        let prevTemp = lastReading?.temperature.map { Double($0) } ?? baseTemp
        let tempNoise = Double.random(in: -0.3...0.3)
        let newTemp = Float(min(32.0, max(18.0, prevTemp * 0.7 + (baseTemp + tempNoise) * 0.3)))

        let baseHum = 62.0 - 12.0 * sin((timeOfDay - 9.0) * .pi / 12.0)
        let prevHum = lastReading?.humidity.map { Double($0) } ?? baseHum
        let humNoise = Double.random(in: -0.6...0.6)
        let newHum = Float(min(85.0, max(35.0, prevHum * 0.7 + (baseHum + humNoise) * 0.3)))

        let lightLux: Float
        if timeOfDay < 6.0 || timeOfDay > 19.0 {
            lightLux = 0.0
        } else {
            let peakLux = 3800.0 + Double.random(in: -200...200)
            let baseLux = max(0.0, peakLux * sin((timeOfDay - 6.0) * .pi / 13.0))
            lightLux = Float(baseLux)
        }

        let prevSoil = lastReading?.soilRaw ?? 2100
        let newSoil: UInt16
        if prevSoil >= 2550 {
            newSoil = 1750
        } else {
            let increment = UInt16(Int.random(in: 1...4))
            newSoil = min(2600, prevSoil + increment)
        }

        return PlantReading(
            temperature: newTemp,
            humidity: newHum,
            soilRaw: newSoil,
            lightLux: lightLux,
            receivedAt: date
        )
    }

    private func generate7DayHistory(endingAt endDate: Date) -> ([HistoryReading], UInt32) {
        var readings: [HistoryReading] = []
        let totalPoints = 7 * 24 * 12 // 5-minute intervals for 7 days (2016 points)
        let interval: TimeInterval = 5 * 60

        let calendar = Calendar.current
        var sequence: UInt32 = 0

        var soilRawValue: Double = 1750.0

        for i in (0..<totalPoints).reversed() {
            sequence += 1
            let date = endDate.addingTimeInterval(-Double(i) * interval)
            let components = calendar.dateComponents([.hour, .minute, .day], from: date)
            let timeOfDay = Double(components.hour ?? 12) + Double(components.minute ?? 0) / 60.0

            let tempBase = 22.0 + 3.5 * sin((timeOfDay - 9.0) * .pi / 12.0)
            let tempNoise = Double.random(in: -0.3...0.3)
            let temp = max(18.0, min(32.0, tempBase + tempNoise))

            let humBase = 60.0 - 11.0 * sin((timeOfDay - 9.0) * .pi / 12.0)
            let humNoise = Double.random(in: -0.8...0.8)
            let hum = max(35.0, min(85.0, humBase + humNoise))

            let lightLux: Double
            if timeOfDay < 6.0 || timeOfDay > 19.0 {
                lightLux = 0.0
            } else {
                let peakLux = 3600.0 + Double.random(in: -400...400)
                lightLux = max(0.0, peakLux * sin((timeOfDay - 6.0) * .pi / 13.0))
            }

            soilRawValue += 0.38
            if soilRawValue >= 2520 {
                soilRawValue = 1750.0
            }
            let finalSoil = UInt16(clamping: Int(soilRawValue + Double.random(in: -4...4)))

            let item = HistoryReading(
                sequence: sequence,
                recordedAt: date,
                timestampEstimated: false,
                soilRaw: finalSoil,
                temperature: temp,
                humidity: hum,
                lightLux: lightLux
            )
            readings.append(item)
        }

        return (readings, sequence)
    }
}
