import SwiftUI

@MainActor
struct RealtimeConversationSheet: View {
    private let conversation: QwenRealtimeConversation?
    private let previewState: RealtimeConversationSheetState

    @State private var selectedDetent: PresentationDetent
    @State private var mediaSource: ConversationMediaSource?
    @State private var isSharingCamera = false
    @State private var isSendingCameraFrame = false
    @State private var visualStatusText = ""
    @State private var visualAlert: RealtimeVisualAlert?
    @State private var visualSendTask: Task<Void, Never>?
    @Environment(\.dismiss) private var dismiss
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    init(
        conversation: QwenRealtimeConversation,
        initialDetent: PresentationDetent = .medium
    ) {
        self.conversation = conversation
        self.previewState = .empty
        _selectedDetent = State(initialValue: initialDetent)
    }

    init(
        previewEntries: [RealtimeTranscriptEntry],
        initialDetent: PresentationDetent = .medium
    ) {
        self.conversation = nil
        self.previewState = RealtimeConversationSheetState(
            conversationState: .connected,
            entries: previewEntries
        )
        _selectedDetent = State(initialValue: initialDetent)
    }

    private var state: RealtimeConversationSheetState {
        guard let conversation else { return previewState }
        return RealtimeConversationSheetState(conversation: conversation)
    }

    var body: some View {
        VStack(spacing: 0) {
            if isSharingCamera {
                realtimeCamera
                    .padding(.horizontal)
                    .padding(.bottom, 8)
                    .transition(.move(edge: .top).combined(with: .opacity))
            }

            transcript
                .plantTalkBottomBar {
                    conversationControls
                }
        }
        .overlay(alignment: .top) {
            statusHeader
                .allowsHitTesting(false)
                .zIndex(1)
        }
        .background {
            ChatConversationBackdrop()
                .ignoresSafeArea()
        }
        .presentationDetents([.medium, .large], selection: $selectedDetent)
        .presentationDragIndicator(.visible)
        .presentationContentInteraction(.resizes)
        .presentationCornerRadius(32)
        .fullScreenCover(item: $mediaSource) { source in
            ConversationMediaPanel(
                source: source,
                onDismiss: { mediaSource = nil },
                onAttachments: handleAttachments
            )
            .ignoresSafeArea()
        }
        .alert(item: $visualAlert) { alert in
            Alert(
                title: Text(alert.title),
                message: Text(alert.message),
                dismissButton: .default(Text("OK"))
            )
        }
        .animation(.snappy(duration: 0.28), value: isSharingCamera)
    }

    private var statusHeader: some View {
        statusSurface
            .frame(maxWidth: .infinity)
            .padding(.horizontal)
            .padding(.top, 24)
            .padding(.bottom, 8)
    }

    @ViewBuilder
    private var statusSurface: some View {
        if #available(iOS 26, *) {
            statusContent
                .glassEffect(.regular, in: .capsule)
        } else {
            statusContent
                .background(.ultraThinMaterial, in: Capsule())
                .overlay {
                    Capsule()
                        .stroke(Color(uiColor: .separator).opacity(0.35), lineWidth: 0.5)
                }
        }
    }

    private var statusContent: some View {
        HStack(spacing: 10) {
            RealtimeVoiceStatusSymbol(
                color: statusColor,
                isSpeaking: state.isUserSpeaking
            )

                Text(state.conversationState.title)
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
            

            if state.conversationState == .connected {
                Image(systemName: "waveform")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(state.isUserSpeaking ? .orange : .green)
                    .symbolEffect(
                        .variableColor.iterative,
                        options: .repeating,
                        isActive: true
                    )
                    .accessibilityHidden(true)
            }
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 10)
        .animation(.easeInOut(duration: 0.2), value: state.isUserSpeaking)
        .accessibilityElement(children: .combine)
    }

    private var transcript: some View {
        ScrollViewReader { proxy in
            ScrollView {
                LazyVStack(spacing: 12) {
                    if state.entries.isEmpty,
                       state.currentUserText.isEmpty,
                       state.currentAssistantText.isEmpty {
                        emptyConversationState
                    }

                    ForEach(state.entries) { entry in
                        ChatMessageBubble(message: entry.chatMessage)
                            .id(entry.id)
                            .transition(messageTransition(for: entry.role))
                    }

                    if let currentUserMessage {
                        ChatMessageBubble(message: currentUserMessage)
                            .id(currentUserMessage.id)
                            .transition(messageTransition(for: .user))
                    }

                    if let currentAssistantMessage {
                        ChatMessageBubble(message: currentAssistantMessage)
                            .id(currentAssistantMessage.id)
                            .transition(messageTransition(for: .assistant))
                    }
                }
                .padding(.horizontal)
                .padding(.top, isSharingCamera ? 8 : 82)
                .padding(.bottom, 8)
            }
            .scrollIndicators(.hidden)
            .overlay(alignment: .top) {
                if state.isWaitingForAssistantText {
                    ModelThinkingIndicator()
                        .padding(.top, isSharingCamera ? 8 : 74)
                        .transition(thinkingTransition)
                }
            }
            .onChange(of: state.entries.count) { _, _ in
                scrollToLatest(using: proxy, animated: true)
            }
            .onChange(of: state.currentUserText) { _, _ in
                scrollToLatest(using: proxy, animated: false)
            }
            .onChange(of: state.currentAssistantText) { _, _ in
                scrollToLatest(using: proxy, animated: false)
            }
        }
    }

    private var emptyConversationState: some View {
        VStack(spacing: 12) {
            Image(systemName: "waveform.circle.fill")
                .font(.system(size: 44, weight: .light))
                .foregroundStyle(Color.accentColor.gradient)
                .symbolEffect(
                    .variableColor.iterative,
                    options: .repeating,
                    isActive: state.conversationState == .connected
                )

            VStack(spacing: 4) {
                Text(emptyStateTitle)
                    .font(.headline)

                Text(emptyStateDescription)
                    .font(.footnote)
                    .foregroundStyle(.secondary)
                    .multilineTextAlignment(.center)
            }
        }
        .frame(maxWidth: .infinity)
        .padding(.horizontal, 36)
        .padding(.vertical, 28)
        .accessibilityElement(children: .combine)
    }

    private var conversationControls: some View {
        VStack(spacing: 8) {
            if !visualStatusText.isEmpty {
                Label(visualStatusText, systemImage: "viewfinder")
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .lineLimit(2)
                    .multilineTextAlignment(.center)
                    .transition(.opacity)
            }

            HStack(spacing: 10) {
                endConversationButton
                    .frame(maxWidth: .infinity)
            }
        }
        .frame(maxWidth: .infinity)
        .padding(.horizontal)
        .padding(.top, 8)
        .padding(.bottom, 10)
    }

    private var realtimeCamera: some View {
        RealtimeCameraStreamView(
            onFrame: sendCameraFrame,
            onClose: stopCameraSharing
        )
        .frame(height: selectedDetent == .large ? 190 : 128)
        .accessibilityHint("Camera stream sent to realtime model at 1 frame per second")
    }

    private var visualAttachmentMenu: some View {
        Menu {
            Button {
                openMediaSource(.camera)
            } label: {
                Label("Take a Photo", systemImage: "camera")
            }

            Button {
                openMediaSource(.photoLibrary)
            } label: {
                Label("Choose from Album", systemImage: "photo.on.rectangle")
            }
        } label: {
            Image(systemName: "photo.badge.plus")
                .font(.headline)
                .frame(width: 28, height: 28)
        }
        .buttonStyle(.bordered)
        .buttonBorderShape(.circle)
        .disabled(state.conversationState != .connected)
        .accessibilityLabel("Add image")
        .accessibilityHint("Take a photo or choose from album to send with the next voice message")
    }

    private var cameraSharingButton: some View {
        Button(action: toggleCameraSharing) {
            Image(systemName: isSharingCamera ? "video.slash.fill" : "video.fill")
                .font(.headline)
                .frame(width: 28, height: 28)
        }
        .buttonStyle(.bordered)
        .buttonBorderShape(.circle)
        .tint(isSharingCamera ? .red : .accentColor)
        .disabled(state.conversationState != .connected)
        .accessibilityLabel(isSharingCamera ? "Stop sharing camera" : "Share camera")
        .accessibilityHint("Continuously preview and send frames to the realtime model at 1 frame per second")
    }
    @ViewBuilder
    private var endConversationButton: some View {
        if #available(iOS 26, *) {
            Button(role: .destructive, action: endConversation) {
                Label("End Chat", systemImage: "phone.down.fill")
                    .font(.subheadline.weight(.semibold))
                    .padding(.horizontal, 12)
            }
            .buttonStyle(.glassProminent)
            .buttonBorderShape(.capsule)
            .controlSize(.large)
            .tint(Color(uiColor: .systemRed))
            .accessibilityHint("Stop microphone and model connection, and save the current chat record")
        } else {
            Button(role: .destructive, action: endConversation) {
                Label("End Chat", systemImage: "phone.down.fill")
                    .font(.subheadline.weight(.semibold))
                    .padding(.horizontal, 12)
            }
            .buttonStyle(.borderedProminent)
            .buttonBorderShape(.capsule)
            .controlSize(.large)
            .tint(Color(uiColor: .systemRed))
            .accessibilityHint("Stop microphone and model connection, and save the current chat record")
        }
    }

    private var emptyStateTitle: String {
        switch state.conversationState {
        case .idle:
            "Conversation ended"
        case .requestingPermission:
            "Waiting for microphone permission"
        case .preparingAudio:
            "Preparing microphone"
        case .connecting:
            "Connecting to plant"
        case .connected:
            "Speak directly"
        case .error:
            "Real-time voice currently unavailable"
        }
    }

    private var emptyStateDescription: String {
        switch state.conversationState {
        case .error(let message):
            message
        case .idle:
            "Go back to the main page to restart a conversation."
        case .requestingPermission, .preparingAudio, .connecting:
            "Once connected, speak naturally without any further taps."
        case .connected:
            "The model will listen and respond; transcriptions will appear here in real-time."
        }
    }

    private var currentUserMessage: ChatMessage? {
        liveMessage(
            id: state.currentUserEntryID,
            role: .user,
            text: state.currentUserText,
            createdAt: state.currentUserStartedAt
        )
    }

    private var currentAssistantMessage: ChatMessage? {
        liveMessage(
            id: state.currentAssistantEntryID,
            role: .assistant,
            text: state.currentAssistantText,
            createdAt: state.currentAssistantStartedAt
        )
    }

    private func liveMessage(
        id: UUID?,
        role: ChatRole,
        text: String,
        createdAt: Date?
    ) -> ChatMessage? {
        guard let id,
              !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            return nil
        }
        return ChatMessage(
            id: id,
            conversationID: RealtimeTranscriptEntry.presentationConversationID,
            role: role,
            content: text,
            createdAt: createdAt ?? Date()
        )
    }

    private var thinkingTransition: AnyTransition {
        reduceMotion ? .opacity : .scale.combined(with: .opacity)
    }

    private func messageTransition(for role: ChatRole) -> AnyTransition {
        guard !reduceMotion else { return .opacity }
        return .move(edge: role == .user ? .trailing : .leading)
            .combined(with: .opacity)
    }

    private var statusColor: Color {
        switch state.conversationState {
        case .connected:
            state.isUserSpeaking ? .orange : .green
        case .requestingPermission, .preparingAudio, .connecting:
            .yellow
        case .error:
            .red
        case .idle:
            .secondary
        }
    }

    private func scrollToLatest(
        using proxy: ScrollViewProxy,
        animated: Bool
    ) {
        let target: AnyHashable?
        if let currentAssistantMessage {
            target = currentAssistantMessage.id
        } else if let currentUserMessage {
            target = currentUserMessage.id
        } else {
            target = state.entries.last?.id
        }
        guard let target else { return }

        if animated && !reduceMotion {
            withAnimation(.easeOut(duration: 0.2)) {
                proxy.scrollTo(target, anchor: .bottom)
            }
        } else {
            proxy.scrollTo(target, anchor: .bottom)
        }
    }

    private func endConversation() {
        visualSendTask?.cancel()
        visualSendTask = nil
        isSharingCamera = false
        conversation?.stop()
        dismiss()
    }

    private func openMediaSource(_ source: ConversationMediaSource) {
        isSharingCamera = false
        visualStatusText = ""
        mediaSource = source
    }

    private func handleAttachments(_ attachments: [ConversationImageAttachment]) {
        mediaSource = nil
        guard let conversation, !attachments.isEmpty else { return }

        visualSendTask?.cancel()
        visualStatusText = "Processing and sending image..."
        visualSendTask = Task { @MainActor in
            do {
                for (index, attachment) in attachments.enumerated() {
                    try Task.checkCancellation()
                    let data = try attachment.encodedRealtimeImage()
                    try await conversation.sendVisualFrame(data)
                    conversation.recordSentImage(data)
                    if index < attachments.count - 1 {
                        // The provider recommends no more than one visual frame
                        // per second for both still-image batches and video.
                        try await Task.sleep(for: .seconds(1))
                    }
                }
                visualStatusText = attachments.count == 1
                    ? "Image ready. Please ask questions about the image."
                    : "\(attachments.count) images ready. Please ask questions about the image."
            } catch is CancellationError {
                return
            } catch {
                visualStatusText = ""
                visualAlert = RealtimeVisualAlert(
                    title: "Failed to send image",
                    message: visualErrorMessage(error, conversation: conversation)
                )
            }
        }
    }

    private func toggleCameraSharing() {
        if isSharingCamera {
            stopCameraSharing()
        } else {
            visualSendTask?.cancel()
            visualSendTask = nil
            conversation?.clearPinnedStillImage()
            visualStatusText = "Camera shared. The feed will be analyzed alongside your voice."
            isSharingCamera = true
        }
    }

    private func stopCameraSharing() {
        isSharingCamera = false
        isSendingCameraFrame = false
        visualStatusText = "Camera sharing stopped. You can continue voice conversation."
    }

    private func sendCameraFrame(_ data: Data) {
        guard let conversation, !isSendingCameraFrame else { return }
        guard conversation.state == .connected else {
            stopCameraSharing()
            if case .error(let message) = conversation.state {
                visualAlert = RealtimeVisualAlert(
                    title: "Camera sharing stopped",
                    message: message
                )
            }
            return
        }
        isSendingCameraFrame = true
        Task { @MainActor in
            defer { isSendingCameraFrame = false }
            do {
                try await conversation.sendVisualFrame(data)
            } catch is CancellationError {
                return
            } catch {
                stopCameraSharing()
                visualAlert = RealtimeVisualAlert(
                    title: "Camera sharing stopped",
                    message: visualErrorMessage(error, conversation: conversation)
                )
            }
        }
    }

    private func visualErrorMessage(
        _ error: Error,
        conversation: QwenRealtimeConversation
    ) -> String {
        if case .error(let message) = conversation.state {
            return message
        }
        return error.localizedDescription
    }
}

private struct RealtimeVisualAlert: Identifiable {
    let id = UUID()
    let title: String
    let message: String
}

@MainActor
private struct RealtimeConversationSheetState {
    let conversationState: RealtimeConversationState
    let entries: [RealtimeTranscriptEntry]
    let currentUserText: String
    let currentAssistantText: String
    let currentUserEntryID: UUID?
    let currentAssistantEntryID: UUID?
    let currentUserStartedAt: Date?
    let currentAssistantStartedAt: Date?
    let isUserSpeaking: Bool
    let isWaitingForAssistantText: Bool

    static let empty = RealtimeConversationSheetState(
        conversationState: .idle,
        entries: [],
        currentUserText: "",
        currentAssistantText: "",
        currentUserEntryID: nil,
        currentAssistantEntryID: nil,
        currentUserStartedAt: nil,
        currentAssistantStartedAt: nil,
        isUserSpeaking: false,
        isWaitingForAssistantText: false
    )

    init(conversation: QwenRealtimeConversation) {
        conversationState = conversation.state
        entries = conversation.entries
        currentUserText = conversation.currentUserText
        currentAssistantText = conversation.currentAssistantText
        currentUserEntryID = conversation.currentUserEntryID
        currentAssistantEntryID = conversation.currentAssistantEntryID
        currentUserStartedAt = conversation.currentUserStartedAt
        currentAssistantStartedAt = conversation.currentAssistantStartedAt
        isUserSpeaking = conversation.isUserSpeaking
        isWaitingForAssistantText = conversation.isWaitingForAssistantText
    }

    init(
        conversationState: RealtimeConversationState,
        entries: [RealtimeTranscriptEntry],
        currentUserText: String = "",
        currentAssistantText: String = "",
        currentUserEntryID: UUID? = nil,
        currentAssistantEntryID: UUID? = nil,
        currentUserStartedAt: Date? = nil,
        currentAssistantStartedAt: Date? = nil,
        isUserSpeaking: Bool = false,
        isWaitingForAssistantText: Bool = false
    ) {
        self.conversationState = conversationState
        self.entries = entries
        self.currentUserText = currentUserText
        self.currentAssistantText = currentAssistantText
        self.currentUserEntryID = currentUserEntryID
        self.currentAssistantEntryID = currentAssistantEntryID
        self.currentUserStartedAt = currentUserStartedAt
        self.currentAssistantStartedAt = currentAssistantStartedAt
        self.isUserSpeaking = isUserSpeaking
        self.isWaitingForAssistantText = isWaitingForAssistantText
    }
}

private struct RealtimeVoiceStatusSymbol: View {
    let color: Color
    let isSpeaking: Bool

    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        ZStack {
            Circle()
                .fill(color.opacity(0.2))
                .frame(width: 26, height: 26)
                .scaleEffect(isSpeaking && !reduceMotion ? 1.18 : 1)

            Circle()
                .fill(color)
                .frame(width: 9, height: 9)
        }
        .animation(
            reduceMotion ? nil : .easeInOut(duration: 0.55).repeatForever(autoreverses: true),
            value: isSpeaking
        )
        .accessibilityHidden(true)
    }
}

extension RealtimeTranscriptEntry {
    static let presentationConversationID = UUID()

    var chatMessage: ChatMessage {
        ChatMessage(
            id: id,
            conversationID: Self.presentationConversationID,
            role: role,
            content: text,
            createdAt: createdAt,
            imageAttachments: imageAttachments,
            toolInvocations: toolInvocations
        )
    }
}

#Preview(
    "Realtime Voice Chat - Expanded",
    traits: .fixedLayout(width: 393, height: 852)
) {
    RealtimeConversationSheetPreviewHost(initialDetent: .large)
}

#Preview(
    "Realtime Voice Chat - Medium",
    traits: .fixedLayout(width: 393, height: 852)
) {
    RealtimeConversationSheetPreviewHost(initialDetent: .medium)
}

@MainActor
private struct RealtimeConversationSheetPreviewHost: View {
    let initialDetent: PresentationDetent

    @State private var isPresented = true

    var body: some View {
        Color(uiColor: .systemGroupedBackground)
            .ignoresSafeArea()
            .sheet(isPresented: $isPresented) {
                RealtimeConversationSheet(
                    previewEntries: realtimeConversationPreviewEntries,
                    initialDetent: initialDetent
                )
            }
    }
}

private let realtimeConversationPreviewEntries: [RealtimeTranscriptEntry] = {
    let baseDate = Date().addingTimeInterval(-6 * 60)
    let messages: [(ChatRole, String)] = [
        (.user, "Good morning, how is this plant doing today?"),
        (.assistant, "Good morning! The temperature and humidity are comfortable, and the leaves are stable. Soil moisture is within the appropriate range."),
        (.user, "The soil feels a bit dry. Do I need to water it now?"),
        (.assistant, "No need to water in a hurry. You can wait until the topsoil is a bit drier to water lightly, avoiding over-saturation."),
        (.user, "It gets two hours of sunlight in the morning, is that okay?"),
        (.assistant, "Two hours of gentle morning sun is perfect. Just move it slightly away from the glass when the light gets stronger at noon.")
    ]

    return messages.enumerated().map { index, message in
        RealtimeTranscriptEntry(
            id: UUID(uuidString: String(format: "00000000-0000-0000-0000-%012d", index + 1))!,
            role: message.0,
            text: message.1,
            createdAt: baseDate.addingTimeInterval(Double(index) * 60),
            toolInvocations: []
        )
    }
}()
