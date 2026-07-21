import SwiftUI

@MainActor
struct ConversationListView: View {
    let database: PlantDatabase
    let onContinueConversation: (AIConversation, [ChatMessage]) -> Void

    @State private var conversations: [AIConversation] = []
    @State private var isLoading = true
    @State private var errorMessage: String?
    @State private var conversationPendingDeletion: AIConversation?

    var body: some View {
        Group {
            if isLoading {
                ProgressView("Loading conversations...")
            } else if conversations.isEmpty {
                ContentUnavailableView(
                    "No Text Chats Yet",
                    systemImage: "bubble.left.and.bubble.right",
                    description: Text(errorMessage ?? "Start a conversation using the input bar on the main page after expanding the plant status.")
                )
            } else {
                List {
                    ForEach(conversations) { conversation in
                        NavigationLink {
                            TextConversationTranscriptView(
                                database: database,
                                conversation: conversation,
                                onContinueConversation: onContinueConversation
                            )
                        } label: {
                            VStack(alignment: .leading, spacing: 4) {
                                Text(conversation.title)
                                    .lineLimit(2)
                                Text(conversation.updatedAt.formatted(date: .abbreviated, time: .shortened))
                                    .font(.caption)
                                    .foregroundStyle(.secondary)
                            }
                            .padding(.vertical, 2)
                        }
                        .contextMenu {
                            Button("Delete", systemImage: "trash", role: .destructive) {
                                conversationPendingDeletion = conversation
                            }
                        }
                    }
                    .onDelete(perform: deleteConversations)
                }
                .refreshable {
                    await loadConversations()
                }
            }
        }
        .task {
            await loadConversations()
        }
        .confirmationDialog(
            "Delete this text conversation?",
            isPresented: deletionConfirmationPresented,
            titleVisibility: .visible
        ) {
            Button("Delete", role: .destructive) {
                if let conversationPendingDeletion {
                    deleteConversation(conversationPendingDeletion)
                }
            }
            Button("Cancel", role: .cancel) {}
        } message: {
            Text("The conversation and all its messages will be permanently deleted.")
        }
    }

    private func loadConversations() async {
        do {
            conversations = try await database.allConversations(kind: .text)
            errorMessage = nil
        } catch is CancellationError {
            return
        } catch {
            errorMessage = error.localizedDescription
        }
        isLoading = false
    }

    private func deleteConversations(at offsets: IndexSet) {
        let ids = offsets.map { conversations[$0].id }
        conversations.remove(atOffsets: offsets)
        Task {
            do {
                for id in ids {
                    try await database.deleteConversation(id: id)
                }
            } catch {
                errorMessage = error.localizedDescription
                await loadConversations()
            }
        }
    }

    private var deletionConfirmationPresented: Binding<Bool> {
        Binding(
            get: { conversationPendingDeletion != nil },
            set: { if !$0 { conversationPendingDeletion = nil } }
        )
    }

    private func deleteConversation(_ conversation: AIConversation) {
        conversationPendingDeletion = nil
        conversations.removeAll { $0.id == conversation.id }
        Task {
            do {
                try await database.deleteConversation(id: conversation.id)
            } catch {
                errorMessage = error.localizedDescription
                await loadConversations()
            }
        }
    }
}

@MainActor
private struct TextConversationTranscriptView: View {
    let database: PlantDatabase
    let conversation: AIConversation
    let onContinueConversation: (AIConversation, [ChatMessage]) -> Void

    @State private var messages: [ChatMessage] = []
    @State private var isLoading = true
    @State private var errorMessage: String?

    var body: some View {
        Group {
            if isLoading {
                ProgressView("Loading chat...")
            } else if let errorMessage {
                ContentUnavailableView(
                    "Cannot read chat",
                    systemImage: "exclamationmark.triangle",
                    description: Text(errorMessage)
                )
            } else if messages.isEmpty {
                ContentUnavailableView("No messages yet", systemImage: "text.bubble")
            } else {
                ScrollView {
                    LazyVStack(spacing: 12) {
                        ForEach(messages) { message in
                            ChatMessageBubble(message: message)
                        }
                    }
                    .padding()
                }
                .background(Color(uiColor: .systemGroupedBackground))
            }
        }
        .navigationTitle(conversation.title)
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .bottomBar) {
                Button {
                    onContinueConversation(conversation, messages)
                } label: {
                    Label("Continue Chat", systemImage: "arrowshape.turn.up.right.fill")
                }
                .disabled(isLoading || messages.isEmpty)
            }
        }
        .task {
            await loadMessages()
        }
    }

    private func loadMessages() async {
        do {
            messages = try await database.chatMessages(conversationID: conversation.id)
            errorMessage = nil
        } catch is CancellationError {
            return
        } catch {
            errorMessage = error.localizedDescription
        }
        isLoading = false
    }
}
