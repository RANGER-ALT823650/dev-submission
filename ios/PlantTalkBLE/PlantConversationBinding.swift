import Foundation

/// The plant scope fixed when a text or realtime conversation begins.
///
/// A binding is intentionally independent of a live BLE connection: historical
/// data remains queryable after the sensor goes out of range or the app relaunches.
struct PlantConversationBinding: Equatable, Sendable {
    enum Source: Equatable, Sendable {
        case connectedBluetooth
        case savedCurrentPlant
        case onlyHistoricalPlant
        case noKnownPlant
        case multipleHistoricalPlantsNeedSelection
    }

    static let currentPlantDisplayName = "Current Plant"

    let plantDisplayName: String
    let deviceID: String?
    let source: Source

    static func bound(deviceID: String, source: Source) -> PlantConversationBinding {
        PlantConversationBinding(
            plantDisplayName: currentPlantDisplayName,
            deviceID: deviceID,
            source: source
        )
    }

    static func unbound(source: Source) -> PlantConversationBinding {
        PlantConversationBinding(
            plantDisplayName: currentPlantDisplayName,
            deviceID: nil,
            source: source
        )
    }

    /// Injected into both text and realtime model instructions. The actual tool
    /// executor is also fixed to `deviceID`, so this is context, not an access
    /// control boundary by itself.
    var modelInstructions: String {
        if let deviceID {
            return """
                Conversation scope: This session is bound to "\(plantDisplayName)" (ESP32 Device ID: \(deviceID)).
                Language requirement: Always answer strictly in English.
                Unless the user explicitly specifies another object, descriptions like "it", "this plant", "temperature", "humidity", "soil", "light", and "history" all refer to this plant; do not ask the user to clarify which plant they are referring to.
                Local sensor tools are fixed to this ESP32 device ID. Call tools as needed for data questions; do not guess, substitute, or mix data from other devices.
                When a tool returns `error` or `unavailable`, describe its limitations accurately; specifically, do not misrepresent "unbound device" as "no historical data".
                """
        }

        let reason: String
        switch source {
        case .multipleHistoricalPlantsNeedSelection:
            reason = "There are history records for multiple plants on this machine, but the current plant has not been selected."
        default:
            reason = "No bindable ESP32 Device ID has been found or saved yet."
        }
        return """
            Conversation scope: The user is talking to "\(plantDisplayName)". \(reason)
            Do not assume the database is empty; if sensor data is involved, call tools as needed and report results truthfully. In the future, if selecting a plant is required, prompt the user for clarification.
            """
    }
}

/// Resolves the plant selected by the current app entry point. A live BLE
/// device wins; otherwise the last selected device survives an app relaunch.
/// During the current single-plant product phase, exactly one historical device
/// is adopted automatically. Once several plants exist, an explicit entry-point
/// selection can replace that last fallback without changing the model adapters.
@MainActor
final class PlantConversationBindingResolver {
    private static let savedCurrentPlantDeviceIDKey = "plantTalk.currentPlantDeviceID"

    private let database: PlantDatabase
    private let currentDeviceIDProvider: () -> String?
    private let preferences: UserDefaults

    init(
        database: PlantDatabase,
        currentDeviceIDProvider: @escaping () -> String?,
        preferences: UserDefaults = .standard
    ) {
        self.database = database
        self.currentDeviceIDProvider = currentDeviceIDProvider
        self.preferences = preferences
    }

    func bindCurrentPlant() async throws -> PlantConversationBinding {
        if let liveDeviceID = normalizedDeviceID(currentDeviceIDProvider()) {
            saveCurrentPlantDeviceID(liveDeviceID)
            return .bound(deviceID: liveDeviceID, source: .connectedBluetooth)
        }

        if let savedDeviceID = normalizedDeviceID(
            preferences.string(forKey: Self.savedCurrentPlantDeviceIDKey)
        ) {
            return .bound(deviceID: savedDeviceID, source: .savedCurrentPlant)
        }

        let historicalDeviceIDs = try await database.historyDeviceIDs()
        if let onlyDeviceID = historicalDeviceIDs.only {
            saveCurrentPlantDeviceID(onlyDeviceID)
            return .bound(deviceID: onlyDeviceID, source: .onlyHistoricalPlant)
        }

        return .unbound(source: historicalDeviceIDs.isEmpty
            ? .noKnownPlant
            : .multipleHistoricalPlantsNeedSelection)
    }

    private func saveCurrentPlantDeviceID(_ deviceID: String) {
        preferences.set(deviceID, forKey: Self.savedCurrentPlantDeviceIDKey)
    }

    private func normalizedDeviceID(_ value: String?) -> String? {
        guard let value else { return nil }
        let trimmed = value.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? nil : trimmed
    }
}

private extension Collection {
    var only: Element? {
        count == 1 ? first : nil
    }
}
