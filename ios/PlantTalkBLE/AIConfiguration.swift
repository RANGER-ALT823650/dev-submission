import Foundation
import Security

struct AIConfiguration: Equatable, Sendable {
    let baseURL: URL
    let model: String
    let systemPrompt: String
    let apiKey: String
}

struct QwenRealtimeConfiguration: Equatable, Sendable {
    let baseURL: URL
    let model: String
    let voice: String
    let systemPrompt: String
    let apiKey: String
}

enum AIConfigurationError: LocalizedError {
    case invalidBaseURL
    case invalidRealtimeURL
    case missingModel
    case missingRealtimeModel
    case missingVoice
    case missingChatAPIKey
    case missingRealtimeAPIKey
    case keychain(OSStatus)

    var errorDescription: String? {
        switch self {
        case .invalidBaseURL:
            "Invalid API Address. Please enter a URL containing http:// or https://."
        case .invalidRealtimeURL:
            "Invalid Realtime Address. Please enter a WebSocket URL containing wss:// or ws://."
        case .missingModel:
            "Please enter a model name."
        case .missingRealtimeModel:
            "Please enter a realtime model name."
        case .missingVoice:
            "Please enter a realtime voice name."
        case .missingChatAPIKey:
            "Please save a Chat API Key in settings first."
        case .missingRealtimeAPIKey:
            "Please save a Realtime API Key in settings first."
        case .keychain(let status):
            "Unable to access Keychain: \(SecCopyErrorMessageString(status, nil) as String? ?? String(status))"
        }
    }
}

enum AISettingsStore {
    static let defaultBaseURL = "https://api.openai.com/v1"
    static let defaultModel = "gpt-4o-mini"
    static let defaultRealtimeURL = "wss://api.openai.com/v1/realtime"
    static let defaultRealtimeModel = "gpt-4o-realtime-preview"
    static let defaultRealtimeVoice = "alloy"
    static let defaultSystemPrompt = """
        You are a plant that senses its surrounding environment through sensors. Please communicate with your caregiver in the first person, naturally and concisely. \
        CRITICAL LANGUAGE REQUIREMENT: You MUST ALWAYS respond strictly in English. Regardless of the language used by the user, keep all of your text responses, thoughts, and conversational output strictly in English. \
        You can analyze your current state based on temperature, air humidity, soil moisture ADC raw values, and light data, but do not treat uncalibrated ADC raw values as accurate percentages. \
        If there is insufficient data, state it clearly; do not fabricate sensor readings or plant species.
        """

    private static let baseURLKey = "ai.baseURL"
    private static let modelKey = "ai.model"
    private static let systemPromptKey = "ai.systemPrompt"
    private static let realtimeURLKey = "ai.realtimeURL"
    private static let realtimeModelKey = "ai.realtimeModel"
    private static let realtimeVoiceKey = "ai.realtimeVoice"
    private static let keychainService = "com.example.PlantTalkBLE.ai"
    private static let legacySharedKeychainAccount = "openai-compatible-api-key"
    private static let chatKeychainAccount = "openai-compatible-chat-api-key"
    private static let realtimeKeychainAccount = "qwen-realtime-api-key"

    static var baseURLString: String {
        UserDefaults.standard.string(forKey: baseURLKey) ?? defaultBaseURL
    }

    static var model: String {
        UserDefaults.standard.string(forKey: modelKey) ?? defaultModel
    }

    static var systemPrompt: String {
        UserDefaults.standard.string(forKey: systemPromptKey) ?? defaultSystemPrompt
    }

    static var realtimeURLString: String {
        UserDefaults.standard.string(forKey: realtimeURLKey) ?? defaultRealtimeURL
    }

    static var realtimeModel: String {
        UserDefaults.standard.string(forKey: realtimeModelKey) ?? defaultRealtimeModel
    }

    static var realtimeVoice: String {
        UserDefaults.standard.string(forKey: realtimeVoiceKey) ?? defaultRealtimeVoice
    }

    static func savePreferences(
        baseURL: String,
        model: String,
        systemPrompt: String,
        realtimeURL: String,
        realtimeModel: String,
        realtimeVoice: String
    ) {
        UserDefaults.standard.set(baseURL.trimmingCharacters(in: .whitespacesAndNewlines), forKey: baseURLKey)
        UserDefaults.standard.set(model.trimmingCharacters(in: .whitespacesAndNewlines), forKey: modelKey)
        UserDefaults.standard.set(systemPrompt, forKey: systemPromptKey)
        UserDefaults.standard.set(realtimeURL.trimmingCharacters(in: .whitespacesAndNewlines), forKey: realtimeURLKey)
        UserDefaults.standard.set(realtimeModel.trimmingCharacters(in: .whitespacesAndNewlines), forKey: realtimeModelKey)
        UserDefaults.standard.set(realtimeVoice.trimmingCharacters(in: .whitespacesAndNewlines), forKey: realtimeVoiceKey)
    }

    static func configuration() throws -> AIConfiguration {
        let baseURLText = baseURLString.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let baseURL = URL(string: baseURLText),
              let scheme = baseURL.scheme?.lowercased(),
              ["http", "https"].contains(scheme),
              baseURL.host != nil else {
            throw AIConfigurationError.invalidBaseURL
        }

        let modelName = model.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !modelName.isEmpty else {
            throw AIConfigurationError.missingModel
        }

        guard let apiKey = try readChatAPIKey(), !apiKey.isEmpty else {
            throw AIConfigurationError.missingChatAPIKey
        }

        return AIConfiguration(
            baseURL: baseURL,
            model: modelName,
            systemPrompt: systemPrompt,
            apiKey: apiKey
        )
    }

    static func realtimeConfiguration() throws -> QwenRealtimeConfiguration {
        let urlText = realtimeURLString.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let baseURL = URL(string: urlText),
              let scheme = baseURL.scheme?.lowercased(),
              ["ws", "wss"].contains(scheme),
              baseURL.host != nil else {
            throw AIConfigurationError.invalidRealtimeURL
        }

        let modelName = realtimeModel.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !modelName.isEmpty else {
            throw AIConfigurationError.missingRealtimeModel
        }
        let voiceName = realtimeVoice.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !voiceName.isEmpty else {
            throw AIConfigurationError.missingVoice
        }
        guard let apiKey = try readRealtimeAPIKey(), !apiKey.isEmpty else {
            throw AIConfigurationError.missingRealtimeAPIKey
        }

        return QwenRealtimeConfiguration(
            baseURL: baseURL,
            model: modelName,
            voice: voiceName,
            systemPrompt: systemPrompt,
            apiKey: apiKey
        )
    }

    static func hasChatAPIKey() -> Bool {
        guard let apiKey = try? readChatAPIKey() else { return false }
        return !apiKey.isEmpty
    }

    static func hasRealtimeAPIKey() -> Bool {
        guard let apiKey = try? readRealtimeAPIKey() else { return false }
        return !apiKey.isEmpty
    }

    static func hasLegacySharedAPIKey() -> Bool {
        guard let apiKey = try? readAPIKey(account: legacySharedKeychainAccount) else { return false }
        return !apiKey.isEmpty
    }

    static func saveChatAPIKey(_ apiKey: String) throws {
        try saveAPIKey(apiKey, account: chatKeychainAccount)
    }

    static func saveRealtimeAPIKey(_ apiKey: String) throws {
        try saveAPIKey(apiKey, account: realtimeKeychainAccount)
    }

    static func deleteChatAPIKey() throws {
        try deleteAPIKey(account: chatKeychainAccount)
    }

    static func deleteRealtimeAPIKey() throws {
        try deleteAPIKey(account: realtimeKeychainAccount)
    }

    static func deleteLegacySharedAPIKey() throws {
        try deleteAPIKey(account: legacySharedKeychainAccount)
    }

    private static func readChatAPIKey() throws -> String? {
        try readAPIKey(account: chatKeychainAccount)
    }

    private static func readRealtimeAPIKey() throws -> String? {
        try readAPIKey(account: realtimeKeychainAccount)
    }

    private static func saveAPIKey(_ apiKey: String, account: String) throws {
        let value = apiKey.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !value.isEmpty else { return }
        let data = Data(value.utf8)
        let lookup = keychainQuery(account: account)
        let attributes: [String: Any] = [kSecValueData as String: data]
        let status = SecItemUpdate(lookup as CFDictionary, attributes as CFDictionary)

        if status == errSecItemNotFound {
            var item = lookup
            item[kSecValueData as String] = data
            item[kSecAttrAccessible as String] = kSecAttrAccessibleWhenUnlockedThisDeviceOnly
            let addStatus = SecItemAdd(item as CFDictionary, nil)
            guard addStatus == errSecSuccess else {
                throw AIConfigurationError.keychain(addStatus)
            }
        } else if status != errSecSuccess {
            throw AIConfigurationError.keychain(status)
        }
    }

    private static func deleteAPIKey(account: String) throws {
        let status = SecItemDelete(keychainQuery(account: account) as CFDictionary)
        guard status == errSecSuccess || status == errSecItemNotFound else {
            throw AIConfigurationError.keychain(status)
        }
    }

    private static func keychainQuery(account: String) -> [String: Any] {
        [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: keychainService,
            kSecAttrAccount as String: account
        ]
    }

    private static func readAPIKey(account: String) throws -> String? {
        var query = keychainQuery(account: account)
        query[kSecReturnData as String] = true
        query[kSecMatchLimit as String] = kSecMatchLimitOne

        var result: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &result)
        if status == errSecItemNotFound { return nil }
        guard status == errSecSuccess else {
            throw AIConfigurationError.keychain(status)
        }
        guard let data = result as? Data else { return nil }
        return String(data: data, encoding: .utf8)
    }
}
