import SwiftUI
import UIKit

struct AppSettingsView: View {
    let database: PlantDatabase
    let memoryStore: PlantMemoryStore
    @AppStorage("appTheme") private var appTheme: AppTheme = .blue
    @State private var isDeletingHistory = false
    @State private var historyAlert: HistoryAlert?

    private enum HistoryAlert: Identifiable {
        case deleteConfirmation
        case result(String)

        var id: String {
            switch self {
            case .deleteConfirmation:
                "deleteConfirmation"
            case .result:
                "result"
            }
        }
    }

    var body: some View {
        List {
            Section {
                Picker("Theme Color", selection: $appTheme) {
                    ForEach(AppTheme.allCases) { theme in
                        Label {
                            Text(theme.title)
                        } icon: {
                            theme.swatchImage
                        }
                        .tag(theme)
                    }
                }
                .pickerStyle(.menu)

                NavigationLink {
                    AISettingsView(memoryStore: memoryStore)
                } label: {
                    Label("AI Model Settings", systemImage: "cpu")
                }
            }

            Section {
                Button(role: .destructive) {
                    historyAlert = .deleteConfirmation
                } label: {
                    Label("Delete All History", systemImage: "trash")
                }
                .disabled(isDeletingHistory)
            }
        }
        .listStyle(.insetGrouped)
        .navigationTitle("Settings")
        .navigationBarTitleDisplayMode(.inline)
        .alert(item: $historyAlert) { alert in
            switch alert {
            case .deleteConfirmation:
                Alert(
                    title: Text("Delete All History?"),
                    message: Text("All sensor history, text conversations, real-time voice sessions, and long-term memory will be permanently deleted."),
                    primaryButton: .destructive(Text("Delete All")) {
                        deleteAllHistory()
                    },
                    secondaryButton: .cancel(Text("Cancel"))
                )
            case .result(let message):
                Alert(
                    title: Text("History"),
                    message: Text(message),
                    dismissButton: .default(Text("OK"))
                )
            }
        }
    }

    private func deleteAllHistory() {
        isDeletingHistory = true
        Task {
            do {
                try await database.deleteAllHistory()
                try await memoryStore.clear()
                historyAlert = .result("All history records deleted.")
            } catch {
                historyAlert = .result("Delete failed: \(error.localizedDescription)")
            }
            isDeletingHistory = false
        }
    }
}

@MainActor
struct AISettingsView: View {
    let memoryStore: PlantMemoryStore

    @State private var baseURL: String
    @State private var model: String
    @State private var systemPrompt: String
    @State private var realtimeURL: String
    @State private var realtimeModel: String
    @State private var realtimeVoice: String
    @State private var chatAPIKey = ""
    @State private var realtimeAPIKey = ""
    @State private var hasSavedChatAPIKey: Bool
    @State private var hasSavedRealtimeAPIKey: Bool
    @State private var hasLegacySharedAPIKey: Bool
    @State private var isChatAPIKeyVisible = false
    @State private var isRealtimeAPIKeyVisible = false
    @State private var statusMessage: String?
    @State private var isShowingStatus = false
    @FocusState private var focusedField: SettingsField?

    private enum SettingsField: Hashable {
        case chatAPIKey
        case realtimeAPIKey
        case baseURL
        case model
        case realtimeURL
        case realtimeModel
    }

    private enum APIKeyKind {
        case chat
        case realtime
    }

    private struct RealtimeVoice: Identifiable {
        let id: String
        let title: String
    }

    private static let qwen35RealtimeVoices: [RealtimeVoice] = [
        .init(id: "Tina", title: "Tina"),
        .init(id: "Cindy", title: "Cindy"),
        .init(id: "Liora Mira", title: "Liora Mira"),
        .init(id: "Sunnybobi", title: "Sunnybobi"),
        .init(id: "Raymond", title: "Raymond"),
        .init(id: "Ethan", title: "Ethan"),
        .init(id: "Theo Calm", title: "Theo Calm"),
        .init(id: "Serena", title: "Serena"),
        .init(id: "Harvey", title: "Harvey"),
        .init(id: "Maia", title: "Maia"),
        .init(id: "Evan", title: "Evan"),
        .init(id: "Qiao", title: "Qiao"),
        .init(id: "Momo", title: "Momo"),
        .init(id: "Wil", title: "Wil"),
        .init(id: "Angel", title: "Angel"),
        .init(id: "Li Cassian", title: "Li Cassian"),
        .init(id: "Mia", title: "Mia"),
        .init(id: "Joyner", title: "Joyner"),
        .init(id: "Gold", title: "Gold"),
        .init(id: "Katerina", title: "Katerina"),
        .init(id: "Ryan", title: "Ryan"),
        .init(id: "Jennifer", title: "Jennifer"),
        .init(id: "Aiden", title: "Aiden"),
        .init(id: "Mione", title: "Mione"),
        .init(id: "Sunny", title: "Sunny"),
        .init(id: "Dylan", title: "Dylan"),
        .init(id: "Eric", title: "Eric"),
        .init(id: "Peter", title: "Peter"),
        .init(id: "Joseph Chen", title: "Joseph Chen"),
        .init(id: "Marcus", title: "Marcus"),
        .init(id: "Li", title: "Li"),
        .init(id: "Rocky", title: "Rocky"),
        .init(id: "Sohee", title: "Sohee"),
        .init(id: "Lenn", title: "Lenn"),
        .init(id: "Ono Anna", title: "Ono Anna"),
        .init(id: "Sonrisa", title: "Sonrisa"),
        .init(id: "Bodega", title: "Bodega"),
        .init(id: "Emilien", title: "Emilien"),
        .init(id: "Andre", title: "Andre"),
        .init(id: "Radio Gol", title: "Radio Gol"),
        .init(id: "Alek", title: "Alek"),
        .init(id: "Rizky", title: "Rizky"),
        .init(id: "Roya", title: "Roya"),
        .init(id: "Arda", title: "Arda"),
        .init(id: "Hana", title: "Hana"),
        .init(id: "Dolce", title: "Dolce"),
        .init(id: "Jakub", title: "Jakub"),
        .init(id: "Griet", title: "Griet"),
        .init(id: "Eliška", title: "Eliška"),
        .init(id: "Marina", title: "Marina"),
        .init(id: "Siiri", title: "Siiri"),
        .init(id: "Ingrid", title: "Ingrid"),
        .init(id: "Sigga", title: "Sigga"),
        .init(id: "Bea", title: "Bea"),
        .init(id: "Chloe", title: "Chloe")
    ]

    init(memoryStore: PlantMemoryStore) {
        self.memoryStore = memoryStore
        _baseURL = State(initialValue: AISettingsStore.baseURLString)
        _model = State(initialValue: AISettingsStore.model)
        _systemPrompt = State(initialValue: AISettingsStore.systemPrompt)
        _realtimeURL = State(initialValue: AISettingsStore.realtimeURLString)
        _realtimeModel = State(initialValue: AISettingsStore.realtimeModel)
        _realtimeVoice = State(initialValue: AISettingsStore.realtimeVoice)
        _hasSavedChatAPIKey = State(initialValue: AISettingsStore.hasChatAPIKey())
        _hasSavedRealtimeAPIKey = State(initialValue: AISettingsStore.hasRealtimeAPIKey())
        _hasLegacySharedAPIKey = State(initialValue: AISettingsStore.hasLegacySharedAPIKey())
    }

    var body: some View {
        Form {
            if hasLegacySharedAPIKey {
                Section {
                    Text("Legacy shared API Key detected. The new version separates 'Text Analysis' and 'Real-time Voice' into two independent keys; the old key is no longer automatically used. Please save your DeepSeek / Qwen keys separately.")
                        .font(.footnote)
                        .foregroundStyle(.secondary)

                    Button("Clear Legacy Shared API Key", role: .destructive) {
                        clearLegacySharedAPIKey()
                    }
                }
            }

            Section {
                NavigationLink {
                    MemoryDetailView(memoryStore: memoryStore)
                } label: {
                    Label("Memory", systemImage: "brain.head.profile")
                }
            } header: {
                Text("Long-term Memory")
            } footer: {
                Text("View and edit user profile, plant profile, important events, and follow-ups. Each record shows its last updated time.")
            }

            Section {
                TextField("https://api.example.com/v1", text: $baseURL)
                    .keyboardType(.URL)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .focused($focusedField, equals: .baseURL)

                TextField("Model Name", text: $model)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .focused($focusedField, equals: .model)

                HStack {
                    apiKeyInput(
                        placeholder: chatAPIKeyPlaceholder,
                        text: $chatAPIKey,
                        isVisible: isChatAPIKeyVisible,
                        focusedField: .chatAPIKey
                    )

                    Button {
                        isChatAPIKeyVisible.toggle()
                    } label: {
                        Image(systemName: isChatAPIKeyVisible ? "eye.slash" : "eye")
                    }
                    .buttonStyle(.borderless)
                    .accessibilityLabel(isChatAPIKeyVisible ? "Hide Text Analysis API Key" : "Show Text Analysis API Key")
                }

                HStack {
                    Button("Save Text API Key") {
                        saveAPIKeyOnly(.chat)
                    }
                    .disabled(chatAPIKey.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)

                    Spacer()

                    Button("Paste from Clipboard") {
                        pasteAPIKey(.chat)
                    }
                }
                .buttonStyle(.borderless)

                if hasSavedChatAPIKey {
                    Button("Clear Text Analysis API Key", role: .destructive) {
                        clearAPIKey(.chat)
                    }
                }

                Button("Use Qwen Text Defaults") {
                    applyQwenTextDefaults()
                }
            } header: {
                Text("Text Analysis (OpenAI Chat Completions Compatible)")
            } footer: {
                Text("Saves API Keys for DeepSeek, OpenAI, or Qwen compatible interfaces, used only for text analysis and chat. For Qwen compatible mode, use https://dashscope.aliyuncs.com/compatible-mode/v1; for DeepSeek, use https://api.deepseek.com.")
            }

            Section {
                TextField("wss://…/api-ws/v1/realtime", text: $realtimeURL)
                    .keyboardType(.URL)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .focused($focusedField, equals: .realtimeURL)

                TextField("Realtime Model", text: $realtimeModel)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .focused($focusedField, equals: .realtimeModel)

                Picker("Voice", selection: $realtimeVoice) {
                    ForEach(Self.qwen35RealtimeVoices) { voice in
                        Text(voice.title)
                            .tag(voice.id)
                    }
                }
                .pickerStyle(.menu)

                HStack {
                    apiKeyInput(
                        placeholder: realtimeAPIKeyPlaceholder,
                        text: $realtimeAPIKey,
                        isVisible: isRealtimeAPIKeyVisible,
                        focusedField: .realtimeAPIKey
                    )

                    Button {
                        isRealtimeAPIKeyVisible.toggle()
                    } label: {
                        Image(systemName: isRealtimeAPIKeyVisible ? "eye.slash" : "eye")
                    }
                    .buttonStyle(.borderless)
                    .accessibilityLabel(isRealtimeAPIKeyVisible ? "Hide Real-time Voice API Key" : "Show Real-time Voice API Key")
                }

                HStack {
                    Button("Save Realtime API Key") {
                        saveAPIKeyOnly(.realtime)
                    }
                    .disabled(realtimeAPIKey.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)

                    Spacer()

                    Button("Paste from Clipboard") {
                        pasteAPIKey(.realtime)
                    }
                }
                .buttonStyle(.borderless)

                if hasSavedRealtimeAPIKey {
                    Button("Clear Real-time Voice API Key", role: .destructive) {
                        clearAPIKey(.realtime)
                    }
                }

                Button("Use Qwen3.5 Omni Realtime Defaults") {
                    applyQwenRealtimeDefaults()
                }
            } header: {
                Text("Real-time Voice Chat (Qwen / Bailian / OpenAI)")
            } footer: {
                Text("Saves DASHSCOPE_API_KEY or OpenAI API Key for real-time voice sessions. For Bailian, a workspace WebSocket URL is recommended. For OpenAI, use wss://api.openai.com/v1/realtime.")
            }

            Section {
                TextEditor(text: $systemPrompt)
                    .frame(minHeight: 180)
            } header: {
                Text("System Prompt (Plant Persona)")
            } footer: {
                Text("This prompt is sent as a system message with each request. Live sensor data is appended as another system context.")
            }

            Section {
                Button("Save Settings") {
                    save()
                }
                .frame(maxWidth: .infinity)
            } footer: {
                Text("Saving settings persists URLs, models, prompts, and any non-empty API Keys. An empty field means the saved key remains unchanged.")
            }
        }
        .navigationTitle("AI Model Settings")
        .navigationBarTitleDisplayMode(.inline)
        .scrollDismissesKeyboard(.interactively)
        .alert("AI Model Settings", isPresented: $isShowingStatus) {
            Button("OK", role: .cancel) {}
        } message: {
            Text(statusMessage ?? "")
            } footer: {
                Text("Saves DASHSCOPE_API_KEY or OpenAI API Key for real-time voice sessions. For Bailian, a workspace WebSocket URL is recommended. For OpenAI, use wss://api.openai.com/v1/realtime.")
            }

            Section {
                TextEditor(text: $systemPrompt)
                    .frame(minHeight: 180)
            } header: {
                Text("System Prompt (Plant Persona)")
            } footer: {
                Text("This prompt is sent as a system message with each request. Live sensor data is appended as another system context.")
            }

            Section {
                Button("Save Settings") {
                    save()
                }
                .frame(maxWidth: .infinity)
            } footer: {
                Text("Saving settings persists URLs, models, prompts, and any non-empty API Keys. An empty field means the saved key remains unchanged.")
            }
        }
        .navigationTitle("AI Model Settings")
        .navigationBarTitleDisplayMode(.inline)
        .scrollDismissesKeyboard(.interactively)
        .alert("AI Model Settings", isPresented: $isShowingStatus) {
            Button("OK", role: .cancel) {}
        }
            Text(statusMessage ?? "")
        }
    }

    @ViewBuilder
    private func apiKeyInput(
        placeholder: String,
        text: Binding<String>,
        isVisible: Bool,
        focusedField field: SettingsField
    ) -> some View {
        if isVisible {
            TextField(placeholder, text: text)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
                .textContentType(.password)
                .focused($focusedField, equals: field)
        } else {
            SecureField(placeholder, text: text)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
                .textContentType(.password)
                .focused($focusedField, equals: field)
        }
    }

    private var chatAPIKeyPlaceholder: String {
        hasSavedChatAPIKey ? "Saved; enter new key to overwrite" : "Text Model API Key / sk-..."
    }

    private var realtimeAPIKeyPlaceholder: String {
        hasSavedRealtimeAPIKey ? "Saved; enter new key to overwrite" : "DASHSCOPE_API_KEY / sk-..."
    }

    private func save() {
        let trimmedBaseURL = baseURL.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let parsedURL = URL(string: trimmedBaseURL),
              let scheme = parsedURL.scheme?.lowercased(),
              ["http", "https"].contains(scheme),
              parsedURL.host != nil else {
            showStatus(AIConfigurationError.invalidBaseURL.localizedDescription)
            return
        }
        guard !model.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            showStatus(AIConfigurationError.missingModel.localizedDescription)
            return
        }
        let trimmedRealtimeURL = realtimeURL.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let parsedRealtimeURL = URL(string: trimmedRealtimeURL),
              let realtimeScheme = parsedRealtimeURL.scheme?.lowercased(),
              ["ws", "wss"].contains(realtimeScheme),
              parsedRealtimeURL.host != nil else {
            showStatus(AIConfigurationError.invalidRealtimeURL.localizedDescription)
            return
        }
        guard !realtimeModel.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            showStatus(AIConfigurationError.missingRealtimeModel.localizedDescription)
            return
        }
        guard !realtimeVoice.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            showStatus(AIConfigurationError.missingVoice.localizedDescription)
            return
        }

        do {
            AISettingsStore.savePreferences(
                baseURL: trimmedBaseURL,
                model: model,
                systemPrompt: systemPrompt,
                realtimeURL: trimmedRealtimeURL,
                realtimeModel: realtimeModel,
                realtimeVoice: realtimeVoice
            )

            var savedKeys: [String] = []
            if !chatAPIKey.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                try AISettingsStore.saveChatAPIKey(chatAPIKey)
                chatAPIKey = ""
                hasSavedChatAPIKey = true
                savedKeys.append("Text Analysis API Key")
            }
            if !realtimeAPIKey.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                try AISettingsStore.saveRealtimeAPIKey(realtimeAPIKey)
                realtimeAPIKey = ""
                hasSavedRealtimeAPIKey = true
                savedKeys.append("Real-time Voice API Key")
            }

            focusedField = nil
            if savedKeys.isEmpty {
                showStatus("Settings saved. API Key was not modified.")
            } else {
                showStatus("Settings saved, and updated \(savedKeys.joined(separator: ", ")).")
            }
        } catch {
            showStatus(error.localizedDescription)
        }
    }

    private func saveAPIKeyOnly(_ kind: APIKeyKind) {
        do {
            switch kind {
            case .chat:
                try AISettingsStore.saveChatAPIKey(chatAPIKey)
                chatAPIKey = ""
                hasSavedChatAPIKey = true
                focusedField = nil
                showStatus("Text Analysis API Key saved to local Keychain.")
            case .realtime:
                try AISettingsStore.saveRealtimeAPIKey(realtimeAPIKey)
                realtimeAPIKey = ""
                hasSavedRealtimeAPIKey = true
                focusedField = nil
                showStatus("Real-time Voice API Key saved to local Keychain.")
            }
        } catch {
            showStatus(error.localizedDescription)
        }
    }

    private func pasteAPIKey(_ kind: APIKeyKind) {
        guard let pasted = UIPasteboard.general.string?.trimmingCharacters(in: .whitespacesAndNewlines),
              !pasted.isEmpty else {
            showStatus("No API Key found in clipboard to paste.")
            return
        }

        switch kind {
        case .chat:
            chatAPIKey = pasted
            focusedField = .chatAPIKey
        case .realtime:
            realtimeAPIKey = pasted
            focusedField = .realtimeAPIKey
        }
    }

    private func applyQwenTextDefaults() {
        baseURL = "https://dashscope.aliyuncs.com/compatible-mode/v1"
        model = "qwen-plus"
    }

    private func applyQwenRealtimeDefaults() {
        realtimeURL = AISettingsStore.defaultRealtimeURL
        realtimeModel = AISettingsStore.defaultRealtimeModel
        realtimeVoice = AISettingsStore.defaultRealtimeVoice
    }

    private func clearAPIKey(_ kind: APIKeyKind) {
        do {
            switch kind {
            case .chat:
                try AISettingsStore.deleteChatAPIKey()
                chatAPIKey = ""
                hasSavedChatAPIKey = false
                showStatus("Text Analysis API Key cleared from local Keychain.")
            case .realtime:
                try AISettingsStore.deleteRealtimeAPIKey()
                realtimeAPIKey = ""
                hasSavedRealtimeAPIKey = false
                showStatus("Real-time Voice API Key cleared from local Keychain.")
            }
        } catch {
            showStatus(error.localizedDescription)
        }
    }

    private func clearLegacySharedAPIKey() {
        do {
            try AISettingsStore.deleteLegacySharedAPIKey()
            hasLegacySharedAPIKey = false
            showStatus("Legacy shared API Key cleared. Please save Text Analysis and Real-time Voice API Keys separately.")
        } catch {
            showStatus(error.localizedDescription)
        }
    }

    private func showStatus(_ message: String) {
        statusMessage = message
        isShowingStatus = true
    }
}

#Preview {
    NavigationStack {
        AISettingsView(memoryStore: PlantMemoryStore(
            fileURL: FileManager.default.temporaryDirectory
                .appendingPathComponent("plant-memory-preview.json")
        ))
    }
}
