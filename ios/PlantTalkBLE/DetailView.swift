import SwiftUI

struct DetailView: View {
    let database: PlantDatabase

    @State private var todayReadings: [HistoryReading] = []
    @State private var dailySummaries: [DailySummary] = []
    @State private var isLoading = true
    @State private var errorMessage: String?
    @State private var dayPendingDeletion: Date?
    @State private var deletionErrorMessage: String?

    var body: some View {
        Group {
            if isLoading {
                ProgressView("Loading history records...")
            } else if let errorMessage {
                ContentUnavailableView(
                    "Cannot read history records",
                    systemImage: "exclamationmark.triangle",
                    description: Text(errorMessage)
                )
            } else if todayReadings.isEmpty && dailySummaries.isEmpty {
                ContentUnavailableView(
                    "No History Records",
                    systemImage: "clock.arrow.circlepath",
                    description: Text("Records will appear here after connecting the sensor and completing synchronization.")
                )
            } else {
                List {
                    // MARK: - Today (collapsed to the same day-summary row as history)
                    if let todaySummary {
                        Section {
                            NavigationLink {
                                DayDetailView(database: database, date: todaySummary.date)
                            } label: {
                                DailySummaryRow(summary: todaySummary)
                            }
                            .contextMenu {
                                deleteDayButton(todaySummary.date)
                            }
                        } header: {
                            Label("Today", systemImage: "sun.max")
                        }
                    }

                    // MARK: - Past days (collapsed to one row per day)
                    if !dailySummaries.isEmpty {
                        Section {
                            ForEach(dailySummaries) { summary in
                                NavigationLink {
                                    DayDetailView(database: database, date: summary.date)
                                } label: {
                                    DailySummaryRow(summary: summary)
                                }
                                .contextMenu {
                                    deleteDayButton(summary.date)
                                }
                            }
                        } header: {
                            Label("History", systemImage: "calendar")
                        }
                    }
                }
                .refreshable {
                    await loadAll()
                }
            }
        }
        .task {
            await observeTodayReadings()
        }
        .task {
            await loadSummaries()
        }
        .confirmationDialog(
            "Delete sensor records for this day?",
            isPresented: dayDeletionConfirmationPresented,
            titleVisibility: .visible
        ) {
            Button("Delete", role: .destructive) {
                if let dayPendingDeletion {
                    deleteReadings(for: dayPendingDeletion)
                }
            }
            Button("Cancel", role: .cancel) {}
        } message: {
            Text("All sensor data for this date will be permanently deleted.")
        }
        .alert("Delete Failed", isPresented: deletionErrorPresented) {
            Button("OK", role: .cancel) {}
        } message: {
            Text(deletionErrorMessage ?? "Unable to delete sensor records.")
        }
    }

    // MARK: - Data Loading

    private func observeTodayReadings() async {
        do {
            let observation = await database.historyReadingsObservation()
            for try await latestReadings in observation {
                guard !Task.isCancelled else { return }
                todayReadings = latestReadings
                errorMessage = nil
                isLoading = false
            }
        } catch is CancellationError {
            // Navigation away from this screen cancels the observation normally.
        } catch {
            errorMessage = error.localizedDescription
            isLoading = false
        }
    }

    private func loadSummaries() async {
        do {
            dailySummaries = try await database.historySummaryByDate()
            isLoading = false
        } catch is CancellationError {
            // ignore
        } catch {
            if errorMessage == nil {
                errorMessage = error.localizedDescription
            }
            isLoading = false
        }
    }

    private func loadAll() async {
        await loadSummaries()
    }

    private var todaySummary: DailySummary? {
        guard !todayReadings.isEmpty else { return nil }

        return DailySummary(
            date: Calendar.current.startOfDay(for: Date()),
            readingCount: todayReadings.count,
            avgTemperature: average(todayReadings.compactMap(\.temperature)),
            avgHumidity: average(todayReadings.compactMap(\.humidity)),
            avgSoilRaw: average(todayReadings.map { Double($0.soilRaw) }),
            avgLightLux: average(todayReadings.compactMap(\.lightLux))
        )
    }

    private func average(_ values: [Double]) -> Double? {
        guard !values.isEmpty else { return nil }
        return values.reduce(0, +) / Double(values.count)
    }

    @ViewBuilder
    private func deleteDayButton(_ date: Date) -> some View {
        Button("Delete", systemImage: "trash", role: .destructive) {
            dayPendingDeletion = date
        }
    }

    private var dayDeletionConfirmationPresented: Binding<Bool> {
        Binding(
            get: { dayPendingDeletion != nil },
            set: { if !$0 { dayPendingDeletion = nil } }
        )
    }

    private var deletionErrorPresented: Binding<Bool> {
        Binding(
            get: { deletionErrorMessage != nil },
            set: { if !$0 { deletionErrorMessage = nil } }
        )
    }

    private func deleteReadings(for date: Date) {
        dayPendingDeletion = nil
        Task {
            do {
                try await database.deleteHistoryReadings(
                    for: Calendar.current.startOfDay(for: date)
                )
                await loadSummaries()
            } catch {
                deletionErrorMessage = error.localizedDescription
            }
        }
    }
}

// MARK: - Daily Summary Row

private struct DailySummaryRow: View {
    let summary: DailySummary

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack {
                Text(formattedDate)
                    .font(.headline)
                Spacer()
                Text("\(summary.readingCount) records")
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
            }

            HStack(spacing: 16) {
                avgValue("Temp", summary.avgTemperature.map { String(format: "%.1f °C", $0) })
                avgValue("Humidity", summary.avgHumidity.map { String(format: "%.1f%%", $0) })
                avgValue("Soil", summary.avgSoilRaw.map { String(format: "%.0f", $0) })
                avgValue("Light", summary.avgLightLux.map { String(format: "%.0f lx", $0) })
            }
        }
        .padding(.vertical, 4)
        .accessibilityElement(children: .combine)
    }

    private var formattedDate: String {
        sensorHistoryDayTitle(summary.date)
    }

    private func avgValue(_ label: String, _ value: String?) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(label)
                .font(.caption)
                .foregroundStyle(.secondary)
            Text(value ?? "--")
                .font(.caption.monospacedDigit())
                .lineLimit(1)
                .minimumScaleFactor(0.7)
                .foregroundStyle(.secondary)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

// MARK: - Individual Reading Row (shared with DayDetailView)

struct HistoryReadingRow: View {
    let reading: HistoryReading
    let itemNumber: Int
    var showDate: Bool = true

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack {
                Text(formattedTime)
                    .font(.headline)
                Spacer()
                Text("#\(itemNumber)")
                    .font(.caption.monospacedDigit())
                    .foregroundStyle(.secondary)
            }

            HStack(spacing: 16) {
                value("Temp", reading.temperature.map { String(format: "%.1f °C", $0) } ?? "--")
                value("Humidity", reading.humidity.map { String(format: "%.1f%%", $0) } ?? "--")
                value("Soil", "\(reading.soilRaw)")
                value("Light", reading.lightLux.map { String(format: "%.0f lx", $0) } ?? "--")
            }

            if reading.timestampEstimated {
                Label("Estimated time", systemImage: "clock.badge.questionmark")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }
        }
        .padding(.vertical, 4)
        .accessibilityElement(children: .combine)
    }

    private var formattedTime: String {
        let style: Date.FormatStyle = showDate
            ? .dateTime.month().day().hour().minute().second()
            : .dateTime.hour().minute().second()
        let value = reading.recordedAt.formatted(style)
        return reading.timestampEstimated ? "Approx. \(value)" : value
    }

    private func value(_ label: String, _ value: String) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(label)
                .font(.caption)
                .foregroundStyle(.secondary)
            Text(value)
                .font(.subheadline.monospacedDigit())
                .lineLimit(1)
                .minimumScaleFactor(0.7)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

func sensorHistoryDayTitle(_ date: Date) -> String {
    let formatter = DateFormatter()
    formatter.dateFormat = "MMM d"
    formatter.locale = Locale(identifier: "en_US")
    return formatter.string(from: date)
}
