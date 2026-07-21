import SwiftUI

/// Shows all sensor readings for a single calendar day.
/// Pushed via NavigationLink from either today's or a past day's summary row.
struct DayDetailView: View {
    let database: PlantDatabase
    let date: Date

    @State private var readings: [HistoryReading] = []
    @State private var isLoading = true
    @State private var errorMessage: String?
    @State private var readingPendingDeletion: HistoryReading?
    @State private var deletionErrorMessage: String?

    var body: some View {
        Group {
            if isLoading {
                ProgressView("Loading...")
            } else if let errorMessage {
                ContentUnavailableView(
                    "Cannot read record",
                    systemImage: "exclamationmark.triangle",
                    description: Text(errorMessage)
                )
            } else if readings.isEmpty {
                ContentUnavailableView(
                    "No records for this day",
                    systemImage: "tray",
                    description: Text("No sensor data for this day.")
                )
            } else {
                List(Array(readings.enumerated()), id: \.element.databaseID) { item in
                    HistoryReadingRow(
                        reading: item.element,
                        itemNumber: item.offset + 1,
                        showDate: false
                    )
                    .contextMenu {
                            Button("Delete", systemImage: "trash", role: .destructive) {
                            readingPendingDeletion = item.element
                        }
                    }
                }
                .refreshable {
                    await loadReadings()
                }
            }
        }
        .navigationTitle(formattedTitle)
        .navigationBarTitleDisplayMode(.inline)
        .task {
            await loadReadings()
        }
        .confirmationDialog(
            "Delete this sensor record?",
            isPresented: readingDeletionConfirmationPresented,
            titleVisibility: .visible
        ) {
            Button("Delete", role: .destructive) {
                if let readingPendingDeletion {
                    deleteReading(readingPendingDeletion)
                }
            }
            Button("Cancel", role: .cancel) {}
        } message: {
            Text("This sensor record will be permanently deleted.")
        }
        .alert("Delete Failed", isPresented: deletionErrorPresented) {
            Button("OK", role: .cancel) {}
        } message: {
            Text(deletionErrorMessage ?? "Unable to delete sensor record.")
        }
    }

    private var formattedTitle: String {
        sensorHistoryDayTitle(date)
    }

    private func loadReadings() async {
        do {
            readings = try await database.historyReadings(for: date)
            errorMessage = nil
        } catch {
            errorMessage = error.localizedDescription
        }
        isLoading = false
    }

    private var readingDeletionConfirmationPresented: Binding<Bool> {
        Binding(
            get: { readingPendingDeletion != nil },
            set: { if !$0 { readingPendingDeletion = nil } }
        )
    }

    private var deletionErrorPresented: Binding<Bool> {
        Binding(
            get: { deletionErrorMessage != nil },
            set: { if !$0 { deletionErrorMessage = nil } }
        )
    }

    private func deleteReading(_ reading: HistoryReading) {
        readingPendingDeletion = nil
        guard let id = reading.databaseID else {
            deletionErrorMessage = "Unable to determine database ID for this sensor record."
            return
        }

        Task {
            do {
                try await database.deleteHistoryReading(id: id)
                readings.removeAll { $0.databaseID == id }
            } catch {
                deletionErrorMessage = error.localizedDescription
            }
        }
    }
}
