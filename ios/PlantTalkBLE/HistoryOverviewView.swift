import SwiftUI

struct HistoryOverviewView: View {
    let database: PlantDatabase
    let onContinueTextConversation: (AIConversation, [ChatMessage]) -> Void
    let onContinueRealtimeConversation: (AIConversation, [ChatMessage]) -> Void
    @State private var selectedTab: HistoryTab = .sensor

    var body: some View {
        TabView(selection: $selectedTab) {
            DetailView(database: database)
                .tag(HistoryTab.sensor)
                .tabItem {
                    Label("Sensors", systemImage: "sensor.tag.radiowaves.forward")
                }

            ConversationListView(
                database: database,
                onContinueConversation: onContinueTextConversation
            )
                .tag(HistoryTab.textConversation)
                .tabItem {
                    Label("Text Chat", systemImage: "text.bubble")
                }

            RealtimeConversationHistoryView(
                database: database,
                onContinueConversation: onContinueRealtimeConversation
            )
                .tag(HistoryTab.realtimeConversation)
                .tabItem {
                    Label("Voice Chat", systemImage: "waveform")
                }
        }
        .scrollIndicators(.hidden, axes: .vertical)
    }
}

private enum HistoryTab: Hashable {
    case sensor
    case textConversation
    case realtimeConversation
}
