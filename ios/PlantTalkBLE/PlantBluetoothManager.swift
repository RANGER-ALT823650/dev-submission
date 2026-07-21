import CoreBluetooth
import Foundation
import Observation

@MainActor
@Observable
final class PlantBluetoothManager: NSObject {
    private enum ControlWriteCompletion {
        case none
        case startHistorySync
        case requestNext(after: UInt32)
        case complete(totalStored: Int)
        case requestImmediateSample(timeout: TimeInterval)
    }

    private struct ControlWrite {
        let data: Data
        let completion: ControlWriteCompletion
    }

    enum ConnectionState: Equatable {
        case bluetoothUnavailable(String)
        case idle
        case scanning
        case connecting
        case connected
        case error(String)

        var title: String {
            switch self {
            case .bluetoothUnavailable(let reason): reason
        case .idle: "Disconnected"
        case .scanning: "Searching for Plant Sensor..."
        case .connecting: "Connecting..."
        case .connected: "Connected"
            case .error(let message): message
            }
        }
    }

    enum HistorySyncState: Equatable {
        case unavailable
        case idle
        case preparing
        case downloading(received: Int)
        case saving(count: Int)
        case completed(totalStored: Int)
        case error(String)

        var title: String {
            switch self {
        case .unavailable: "Current firmware does not support history sync"
        case .idle: "Waiting to connect for sync"
        case .preparing: "Reading sync cursor..."
        case .downloading(let received): "Received \(received) records in this batch"
        case .saving(let count): "Saving \(count) history records..."
        case .completed(let totalStored): "Sync completed. Total \(totalStored) records stored"
        case .error(let message): "History sync failed: \(message)"
            }
        }

        var isActive: Bool {
            switch self {
            case .preparing, .downloading, .saving: true
            default: false
            }
        }
    }

    enum ImmediateSampleError: LocalizedError {
        case notReady
        case alreadyInProgress
        case timedOut
        case disconnected
        case commandFailed(String)
        case firmwareRejected(code: UInt16)

        var errorDescription: String? {
            switch self {
            case .notReady:
            "Not connected to any plant device for on-demand sampling."
            case .alreadyInProgress:
            "Another on-demand sample request is already waiting for results."
            case .timedOut:
            "ESP32 did not return new real-time readings within 8 seconds."
            case .disconnected:
            "BLE disconnected while waiting for on-demand sample results."
            case .commandFailed(let message):
            "Failed to send on-demand sample command: \(message)"
            case .firmwareRejected(let code):
            "ESP32 rejected the on-demand sample command (error code \(code)); please verify firmware supports command 0x13."
            }
        }
    }

    private static let serviceUUID = CBUUID(string: "7A1E0001-7C6D-4A8B-9E1F-2D3C4B5A6000")
    private static let dataCharacteristicUUID = CBUUID(string: "7A1E0002-7C6D-4A8B-9E1F-2D3C4B5A6000")
    private static let controlCharacteristicUUID = CBUUID(string: "7A1E0003-7C6D-4A8B-9E1F-2D3C4B5A6000")
    private static let historyCharacteristicUUID = CBUUID(string: "7A1E0004-7C6D-4A8B-9E1F-2D3C4B5A6000")

    private let database: PlantDatabase?
    private var centralManager: CBCentralManager!
    private var peripheral: CBPeripheral?
    private var dataCharacteristic: CBCharacteristic?
    private var controlCharacteristic: CBCharacteristic?
    private var historyCharacteristic: CBCharacteristic?
    private var historyBatch: [HistoryReading] = []
    private var historyBatchRejection: String?
    private var requestedAfterSequence: UInt32 = 0
    private var activeControlWrite: ControlWrite?
    private var queuedControlWrites: [ControlWrite] = []
    @ObservationIgnored private var scanTimeoutTask: Task<Void, Never>?
    @ObservationIgnored private var historySyncTask: Task<Void, Never>?
    @ObservationIgnored private var immediateReadingTimeoutTask: Task<Void, Never>?
    @ObservationIgnored private var immediateReadingContinuation: CheckedContinuation<PlantReading, Error>?
    @ObservationIgnored private var immediateReadingRequestSentAt: Date?
    /// Records one explicit user request made while CoreBluetooth is still
    /// becoming ready. It is cleared as soon as scanning starts, so the iOS app
    /// never reconnects in the background and races the website for the ESP32.
    @ObservationIgnored private var connectWhenBluetoothIsReady = false
    @ObservationIgnored private var lastKnownDeviceID: String?
    private(set) var mockDeviceID: String?

    private(set) var state: ConnectionState = .idle
    private(set) var reading: PlantReading?
    private(set) var historySyncState: HistorySyncState = .idle

    /// Keeps historical tools scoped to the last plant device even after BLE
    /// disconnects. Live tools still require `state == .connected`.
    var currentOrLastKnownDeviceID: String? {
        peripheral?.identifier.uuidString ?? mockDeviceID ?? lastKnownDeviceID
    }

    /// A live reading can only be used for the device currently connected in
    /// this process. Historical conversations retain their separately bound ID.
    var connectedDeviceID: String? {
        guard state == .connected else { return nil }
        return peripheral?.identifier.uuidString ?? mockDeviceID
    }

    /// Injects mock reading and sets simulated connected state.
    func injectMockReading(_ newReading: PlantReading, deviceID: String) {
        self.mockDeviceID = deviceID
        self.reading = newReading
        self.state = .connected
        completeImmediateReadingIfNeeded(with: newReading)
    }

    init(database: PlantDatabase? = nil) {
        self.database = database
        super.init()
        centralManager = CBCentralManager(delegate: self, queue: nil)
    }

    func connect() {
        guard centralManager.state == .poweredOn else {
            connectWhenBluetoothIsReady = true
            updateBluetoothState(centralManager.state)
            return
        }

        connectWhenBluetoothIsReady = false
        disconnect(resetState: false)
        state = .scanning
        // Do not filter by Service UUID during scan. Some ESP32 BLE stacks place the full
        // 128-bit UUID in the scan response, which could cause iOS service filtering to miss the device.
        centralManager.scanForPeripherals(
            withServices: nil,
            options: [CBCentralManagerScanOptionAllowDuplicatesKey: false]
        )

        scanTimeoutTask?.cancel()
        scanTimeoutTask = Task { [weak self] in
            try? await Task.sleep(for: .seconds(12))
            guard !Task.isCancelled, let self, self.state == .scanning else { return }
            self.centralManager.stopScan()
            self.state = .error("Plant Sensor not found. Please check ESP32 BLE firmware.")
        }
    }

    func disconnect() {
        connectWhenBluetoothIsReady = false
        disconnect(resetState: true)
    }

    /// Takes one extra sample without changing the firmware's normal
    /// five-minute schedule. Completion waits for a new live notification,
    /// not merely for CoreBluetooth to acknowledge the control write.
    func requestImmediateReading(timeout: TimeInterval = 8) async throws -> PlantReading {
        guard state == .connected else {
            throw ImmediateSampleError.notReady
        }
        if let mockReading = reading, mockDeviceID != nil {
            return mockReading
        }
        guard peripheral != nil,
              dataCharacteristic != nil,
              controlCharacteristic != nil else {
            throw ImmediateSampleError.notReady
        }
        guard immediateReadingContinuation == nil else {
            throw ImmediateSampleError.alreadyInProgress
        }

        return try await withCheckedThrowingContinuation { continuation in
            immediateReadingContinuation = continuation
            enqueueControlWrite(
                HistoryTransferProtocol.makeImmediateSampleRequest(),
                completion: .requestImmediateSample(timeout: timeout)
            )
        }
    }

    private func disconnect(resetState: Bool) {
        scanTimeoutTask?.cancel()
        scanTimeoutTask = nil
        historySyncTask?.cancel()
        historySyncTask = nil
        failImmediateReading(with: ImmediateSampleError.disconnected)
        centralManager.stopScan()
        if let peripheral {
            centralManager.cancelPeripheralConnection(peripheral)
        }
        peripheral = nil
        dataCharacteristic = nil
        controlCharacteristic = nil
        historyCharacteristic = nil
        historyBatch.removeAll(keepingCapacity: true)
        historyBatchRejection = nil
        activeControlWrite = nil
        queuedControlWrites.removeAll(keepingCapacity: true)
        historySyncState = .idle
        if resetState {
            state = .idle
        }
    }

    func retryHistorySync() {
        guard state == .connected else { return }
        synchronizeHistoryAfterLiveReading()
    }

    private func updateBluetoothState(_ bluetoothState: CBManagerState) {
        switch bluetoothState {
        case .poweredOn:
            if case .bluetoothUnavailable = state { state = .idle }
            if connectWhenBluetoothIsReady,
               state != .scanning,
               state != .connecting,
               state != .connected {
                connect()
            }
        case .poweredOff:
            state = .bluetoothUnavailable("Bluetooth is turned off")
        case .unauthorized:
            state = .bluetoothUnavailable("Bluetooth permission denied")
        case .unsupported:
            state = .bluetoothUnavailable("BLE is not supported on this device")
        case .resetting:
            state = .bluetoothUnavailable("Bluetooth is resetting")
        case .unknown:
            state = .bluetoothUnavailable("Checking Bluetooth status")
        @unknown default:
            state = .bluetoothUnavailable("Unknown Bluetooth status")
        }
    }
}

extension PlantBluetoothManager: CBCentralManagerDelegate {
    nonisolated func centralManagerDidUpdateState(_ central: CBCentralManager) {
        MainActor.assumeIsolated {
            updateBluetoothState(central.state)
        }
    }

    nonisolated func centralManager(
        _ central: CBCentralManager,
        didDiscover peripheral: CBPeripheral,
        advertisementData: [String: Any],
        rssi RSSI: NSNumber
    ) {
        MainActor.assumeIsolated {
            let localName = advertisementData[CBAdvertisementDataLocalNameKey] as? String
            let advertisedServices = advertisementData[CBAdvertisementDataServiceUUIDsKey] as? [CBUUID] ?? []
            let isPlantSensor = localName == "Plant Sensor"
                || peripheral.name == "Plant Sensor"
                || advertisedServices.contains(Self.serviceUUID)

            guard isPlantSensor else { return }

            scanTimeoutTask?.cancel()
            scanTimeoutTask = nil
            central.stopScan()
            self.peripheral = peripheral
            lastKnownDeviceID = peripheral.identifier.uuidString
            peripheral.delegate = self
            state = .connecting
            central.connect(peripheral)
        }
    }

    nonisolated func centralManager(_ central: CBCentralManager, didConnect peripheral: CBPeripheral) {
        MainActor.assumeIsolated {
            state = .connected
            peripheral.discoverServices([Self.serviceUUID])
        }
    }

    nonisolated func centralManager(
        _ central: CBCentralManager,
        didFailToConnect peripheral: CBPeripheral,
        error: Error?
    ) {
        MainActor.assumeIsolated {
            failImmediateReading(with: ImmediateSampleError.disconnected)
            state = .error("Connection failed: \(error?.localizedDescription ?? "Unknown error")")
            self.peripheral = nil
        }
    }

    nonisolated func centralManager(
        _ central: CBCentralManager,
        didDisconnectPeripheral peripheral: CBPeripheral,
        error: Error?
    ) {
        MainActor.assumeIsolated {
            failImmediateReading(with: ImmediateSampleError.disconnected)
            self.peripheral = nil
            dataCharacteristic = nil
            controlCharacteristic = nil
            historyCharacteristic = nil
            historySyncTask?.cancel()
            historySyncTask = nil
            historyBatch.removeAll(keepingCapacity: true)
            historyBatchRejection = nil
            activeControlWrite = nil
            queuedControlWrites.removeAll(keepingCapacity: true)
            historySyncState = .idle
        state = error == nil ? .idle : .error("Connection lost")

        }
    }
}

extension PlantBluetoothManager: CBPeripheralDelegate {
    nonisolated func peripheral(_ peripheral: CBPeripheral, didDiscoverServices error: Error?) {
        MainActor.assumeIsolated {
            if let error {
            state = .error("Failed to read services: \(error.localizedDescription)")
                return
            }
            guard let service = peripheral.services?.first(where: { $0.uuid == Self.serviceUUID }) else {
            state = .error("Plant sensor service not found")
                return
            }
            peripheral.discoverCharacteristics([
                Self.dataCharacteristicUUID,
                Self.controlCharacteristicUUID,
                Self.historyCharacteristicUUID
            ], for: service)
        }
    }

    nonisolated func peripheral(
        _ peripheral: CBPeripheral,
        didDiscoverCharacteristicsFor service: CBService,
        error: Error?
    ) {
        MainActor.assumeIsolated {
            if let error {
            state = .error("Failed to read characteristics: \(error.localizedDescription)")
                return
            }
            guard let characteristics = service.characteristics,
                  let characteristic = characteristics.first(where: {
                $0.uuid == Self.dataCharacteristicUUID
            }) else {
            state = .error("Sensor data characteristic not found")
                return
            }

            dataCharacteristic = characteristic
            controlCharacteristic = characteristics.first { $0.uuid == Self.controlCharacteristicUUID }
            historyCharacteristic = characteristics.first { $0.uuid == Self.historyCharacteristicUUID }
            peripheral.setNotifyValue(true, for: characteristic)
            peripheral.readValue(for: characteristic)

            if let historyCharacteristic, controlCharacteristic != nil, database != nil {
                historySyncState = .idle
                enqueueControlWrite(
                    HistoryTransferProtocol.makeSetUnixTime(),
                    completion: .startHistorySync
                )
                peripheral.setNotifyValue(true, for: historyCharacteristic)
            } else {
                historySyncState = .unavailable
            }
        }
    }

    nonisolated func peripheral(
        _ peripheral: CBPeripheral,
        didUpdateNotificationStateFor characteristic: CBCharacteristic,
        error: Error?
    ) {
        MainActor.assumeIsolated {
            guard characteristic.uuid == Self.historyCharacteristicUUID else { return }
            if let error {
                historySyncState = .error("Cannot subscribe to history data: \(error.localizedDescription)")
                return
            }
            guard characteristic.isNotifying else {
                historySyncState = .error("Device rejected history data notifications")
                return
            }
            synchronizeHistoryAfterLiveReading()
        }
    }

    nonisolated func peripheral(
        _ peripheral: CBPeripheral,
        didUpdateValueFor characteristic: CBCharacteristic,
        error: Error?
    ) {
        MainActor.assumeIsolated {
            if let error {
                if characteristic.uuid == Self.historyCharacteristicUUID {
                historySyncState = .error("Failed to read history data: \(error.localizedDescription)")
                } else {
                state = .error("Failed to read data: \(error.localizedDescription)")
                }
                return
            }
            guard let data = characteristic.value else { return }

            if characteristic.uuid == Self.historyCharacteristicUUID {
                handleHistoryPacket(data)
                return
            }

            if characteristic.uuid == Self.dataCharacteristicUUID {
                guard let decoded = PlantPacketDecoder.decode(data) else {
            state = .error("Received unrecognized real-time data packet")
                    return
                }
                reading = decoded
                state = .connected
                completeImmediateReadingIfNeeded(with: decoded)
                synchronizeHistoryAfterLiveReading()
            }
        }
    }

    nonisolated func peripheral(
        _ peripheral: CBPeripheral,
        didWriteValueFor characteristic: CBCharacteristic,
        error: Error?
    ) {
        MainActor.assumeIsolated {
            guard characteristic.uuid == Self.controlCharacteristicUUID,
                  let completedWrite = activeControlWrite else { return }
            activeControlWrite = nil

            if let error {
                queuedControlWrites.removeAll(keepingCapacity: true)
                failImmediateReading(with: ImmediateSampleError.commandFailed(error.localizedDescription))
                historySyncState = .error("Failed to send sync command: \(error.localizedDescription)")
                return
            }

            switch completedWrite.completion {
            case .none:
                break
            case .startHistorySync:
                synchronizeHistoryAfterLiveReading()
            case .requestNext(let sequence):
                requestHistory(after: sequence)
            case .complete(let totalStored):
                historySyncState = .completed(totalStored: totalStored)
            case .requestImmediateSample(let timeout):
                beginWaitingForImmediateReading(timeout: timeout)
            }
            sendNextControlWriteIfNeeded()
        }
    }
}

private extension PlantBluetoothManager {
    func synchronizeHistoryAfterLiveReading() {
        guard state == .connected,
              !historySyncState.isActive,
              historySyncTask == nil,
              activeControlWrite == nil,
              queuedControlWrites.isEmpty else {
            return
        }
        startHistorySync()
    }

    func startHistorySync() {
        guard let database,
              let peripheral,
              controlCharacteristic != nil,
              historyCharacteristic?.isNotifying == true else {
            return
        }

        historySyncTask?.cancel()
        historySyncState = .preparing
        let deviceID = peripheral.identifier.uuidString
        historySyncTask = Task { [weak self] in
            do {
                let sequence = try await database.lastSequence(for: deviceID)
                guard !Task.isCancelled else { return }
                self?.historySyncTask = nil
                self?.requestHistory(after: sequence)
            } catch {
                guard !Task.isCancelled else { return }
                self?.historySyncState = .error(error.localizedDescription)
            }
        }
    }

    func requestHistory(after sequence: UInt32) {
        guard peripheral != nil, controlCharacteristic != nil else { return }
        requestedAfterSequence = sequence
        historyBatch.removeAll(keepingCapacity: true)
        historyBatchRejection = nil
        historySyncState = .downloading(received: 0)
        enqueueControlWrite(
            HistoryTransferProtocol.makeRequest(after: sequence),
            completion: .none
        )
    }

    func handleHistoryPacket(_ data: Data) {
        do {
            switch try HistoryTransferProtocol.decode(data) {
            case .record(let reading):
                guard historySyncTask == nil, historyBatchRejection == nil else { return }
                let expectedSequence = historyBatch.last.map { $0.sequence &+ 1 }
                guard expectedSequence.map({ reading.sequence == $0 })
                    ?? (reading.sequence > requestedAfterSequence) else {
                    throw HistoryTransferProtocol.DecodeError.invalidSequence
                }
                historyBatch.append(reading)
                historySyncState = .downloading(received: historyBatch.count)

            case .batchEnd(let end):
                guard historySyncTask == nil else { return }
                if historyBatchRejection != nil {
                    historyBatch.removeAll(keepingCapacity: true)
                    historyBatchRejection = nil
                    return
                }
                try HistoryTransferProtocol.validateBatch(
                    historyBatch,
                    requestedAfterSequence: requestedAfterSequence,
                    endedBy: end
                )
                persistCurrentBatch(end)

            case .failure(let code):
                historyBatch.removeAll(keepingCapacity: true)
                historyBatchRejection = nil
                failImmediateReading(with: ImmediateSampleError.firmwareRejected(code: code))
                historySyncState = .error("ESP32 returned error code \(code)")
            }
        } catch {
            rejectCurrentHistoryBatch(error.localizedDescription)
        }
    }

    /// Once any record in a batch is corrupt or discontinuous, later packets
    /// from that same burst must be ignored. Otherwise a valid-looking suffix
    /// could be mistaken for a complete batch after the earlier records were
    /// discarded.
    func rejectCurrentHistoryBatch(_ message: String) {
        historyBatch.removeAll(keepingCapacity: true)
        historyBatchRejection = message
        historySyncState = .error(message)
    }

    func persistCurrentBatch(_ end: HistoryTransferProtocol.BatchEnd) {
        guard let database, let peripheral else { return }
        let batch = historyBatch
        historyBatch.removeAll(keepingCapacity: true)
        historyBatchRejection = nil
        let deviceID = peripheral.identifier.uuidString
        historySyncState = .saving(count: batch.count)

        historySyncTask = Task { [weak self] in
            do {
                let result = try await database.saveHistoryBatch(
                    batch,
                    deviceID: deviceID,
                    acknowledgedThrough: end.lastSequence
                )
                guard !Task.isCancelled, let self else { return }
                self.historySyncTask = nil

                if end.remainingCount > 0 && result.durableSequence < end.newestSequence {
                    self.sendAcknowledgement(
                        through: result.durableSequence,
                        completion: .requestNext(after: result.durableSequence)
                    )
                } else {
                    let total = try await database.readingCount(for: deviceID)
                    guard !Task.isCancelled else { return }
                    self.sendAcknowledgement(
                        through: result.durableSequence,
                        completion: .complete(totalStored: total)
                    )
                }
            } catch {
                guard !Task.isCancelled else { return }
                self?.historySyncTask = nil
                self?.historySyncState = .error(error.localizedDescription)
            }
        }
    }

    private func sendAcknowledgement(
        through sequence: UInt32,
        completion: ControlWriteCompletion
    ) {
        enqueueControlWrite(
            HistoryTransferProtocol.makeAcknowledgement(through: sequence),
            completion: completion
        )
    }

    private func enqueueControlWrite(_ data: Data, completion: ControlWriteCompletion) {
        queuedControlWrites.append(ControlWrite(data: data, completion: completion))
        sendNextControlWriteIfNeeded()
    }

    func beginWaitingForImmediateReading(timeout: TimeInterval) {
        guard immediateReadingContinuation != nil else { return }
        immediateReadingRequestSentAt = .now
        immediateReadingTimeoutTask?.cancel()
        immediateReadingTimeoutTask = Task { [weak self] in
            do {
                try await Task.sleep(for: .seconds(timeout))
            } catch {
                return
            }
            guard !Task.isCancelled, let self else { return }
            self.failImmediateReading(with: ImmediateSampleError.timedOut)
        }
    }

    func completeImmediateReadingIfNeeded(with reading: PlantReading) {
        guard let requestedAt = immediateReadingRequestSentAt,
              reading.receivedAt >= requestedAt else {
            return
        }
        finishImmediateReading(.success(reading))
    }

    func failImmediateReading(with error: Error) {
        finishImmediateReading(.failure(error))
    }

    func finishImmediateReading(_ result: Result<PlantReading, Error>) {
        immediateReadingTimeoutTask?.cancel()
        immediateReadingTimeoutTask = nil
        immediateReadingRequestSentAt = nil
        let continuation = immediateReadingContinuation
        immediateReadingContinuation = nil
        continuation?.resume(with: result)
    }

    func sendNextControlWriteIfNeeded() {
        guard activeControlWrite == nil,
              !queuedControlWrites.isEmpty,
              let peripheral,
              let controlCharacteristic else { return }
        let write = queuedControlWrites.removeFirst()
        activeControlWrite = write
        peripheral.writeValue(write.data, for: controlCharacteristic, type: .withResponse)
    }
}
