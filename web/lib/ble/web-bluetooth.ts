import {
  CONTROL_CHARACTERISTIC_UUID,
  decodeHistoryPacket,
  decodeLivePacket,
  HISTORY_CHARACTERISTIC_UUID,
  historyKey,
  LIVE_CHARACTERISTIC_UUID,
  makeHistoryAcknowledgement,
  makeHistoryRequest,
  makeImmediateSampleRequest,
  makeSetUnixTime,
  PLANT_SERVICE_UUID,
  ProtocolError,
} from "@/lib/ble/protocol";
import { commitHistoryBatch, getSyncState } from "@/lib/db/plant-db";
import type {
  ConnectionPhase,
  HistoryReading,
  LiveReading,
  SyncProgress,
} from "@/lib/types";

export interface SyncAudit {
  requestedCursor: number;
  firstRetainedSequence: number | null;
  newestSequence: number | null;
  durableFinalSequence: number;
  committedUniqueRecordCount: number;
  inferredSequenceGaps: number;
  crcFailures: number;
  terminalRemainingCount: number | null;
}

export interface BluetoothSnapshot {
  phase: ConnectionPhase;
  deviceId: string | null;
  deviceName: string | null;
  liveReading: LiveReading | null;
  sync: SyncProgress;
  audit: SyncAudit | null;
  error: string | null;
}

type SnapshotListener = (snapshot: BluetoothSnapshot) => void;

const idleSync = (): SyncProgress => ({
  phase: "idle",
  receivedInBatch: 0,
  savedTotal: 0,
  remaining: null,
  newestSequence: null,
  message: "Waiting for connection",
});

function friendlyBluetoothError(error: unknown): string {
  if (error instanceof DOMException && error.name === "NotFoundError") {
    return "No Plant Sensor selected. Please make sure the iPhone App is disconnected and Bluetooth permissions are granted to the browser.";
  }
  if (
    error instanceof DOMException &&
    (error.name === "SecurityError" || error.name === "NotAllowedError")
  ) {
    return "Browser lacks Bluetooth permission. Please use Chrome or Edge via localhost, and allow Bluetooth in your system settings.";
  }
  if (error instanceof DOMException && error.name === "NetworkError") {
    return "Failed to establish GATT connection with ESP32. Please disconnect Bluetooth on any other device and retry after 1 second.";
  }
  if (error instanceof ProtocolError) return error.message;
  return error instanceof Error ? error.message : "Bluetooth connection failed";
}

async function writeWithResponse(
  characteristic: BluetoothRemoteGATTCharacteristic,
  value: Uint8Array,
): Promise<void> {
  // TypeScript models Uint8Array buffers as ArrayBufferLike, while the DOM
  // Bluetooth declaration accepts an ArrayBuffer-backed BufferSource. Copy
  // once so SharedArrayBuffer can never cross the Web Bluetooth boundary.
  const payload = new Uint8Array(value.byteLength);
  payload.set(value);
  // Chromium's newer API makes the intended ATT write type explicit. Keep the
  // legacy method for older Chromium releases used by local installations.
  if (characteristic.writeValueWithResponse) {
    await characteristic.writeValueWithResponse(payload.buffer);
  } else {
    await characteristic.writeValue(payload.buffer);
  }
}

export class PlantBluetoothController {
  private listener: SnapshotListener | null = null;
  private snapshot: BluetoothSnapshot = {
    phase: "idle",
    deviceId: null,
    deviceName: null,
    liveReading: null,
    sync: idleSync(),
    audit: null,
    error: null,
  };

  private device: BluetoothDevice | null = null;
  private liveCharacteristic: BluetoothRemoteGATTCharacteristic | null = null;
  private controlCharacteristic: BluetoothRemoteGATTCharacteristic | null = null;
  private historyCharacteristic: BluetoothRemoteGATTCharacteristic | null = null;
  private generation = 0;
  private currentBatch: HistoryReading[] = [];
  private requestedAfterSequence = 0;
  private syncFromZero = false;
  private syncResolver: ((audit: SyncAudit) => void) | null = null;
  private syncRejecter: ((error: Error) => void) | null = null;
  private syncInProgress: Promise<SyncAudit> | null = null;
  private finishingBatch = false;
  private immediateResolver: ((reading: LiveReading) => void) | null = null;
  private immediateRejecter: ((error: Error) => void) | null = null;
  private immediateSentAt = 0;
  private immediateTimeout: ReturnType<typeof setTimeout> | null = null;
  private releaseTabLock: (() => void) | null = null;
  private channel: BroadcastChannel | null = null;
  private audit: SyncAudit = this.newAudit(0);

  subscribe(listener: SnapshotListener): () => void {
    this.listener = listener;
    listener(this.snapshot);
    return () => {
      if (this.listener === listener) this.listener = null;
    };
  }

  get currentSnapshot(): BluetoothSnapshot {
    return this.snapshot;
  }

  get isSupported(): boolean {
    return typeof navigator !== "undefined" && Boolean(navigator.bluetooth);
  }

  async connectAndSync(): Promise<SyncAudit> {
    if (!navigator.bluetooth) {
      throw new Error("The current browser does not support Web Bluetooth; please use Chrome or Edge.");
    }
    if (this.snapshot.phase !== "idle" && this.snapshot.phase !== "error") {
      if (this.syncInProgress) return this.syncInProgress;
      throw new Error("Bluetooth connection already in progress");
    }

    this.generation += 1;
    const generation = this.generation;
    this.update({ phase: "requesting", error: null, liveReading: null });

    try {
      // requestDevice must stay directly inside the click's transient user
      // activation. Acquire the cross-tab lock only after the chooser returns,
      // before opening GATT.
      const device = await navigator.bluetooth.requestDevice({
        // Name filtering is intentional: this ESP32 stack can place the full
        // 128-bit service UUID in the scan response. optionalServices still
        // grants access only to our exact GATT service.
        filters: [{ name: "Plant Sensor" }],
        optionalServices: [PLANT_SERVICE_UUID],
      });
      await this.acquireTabOwnership();
      if (generation !== this.generation) throw new Error("Connection cancelled");
      this.device = device;
      device.addEventListener("gattserverdisconnected", this.handleDisconnect);
      this.update({
        phase: "connecting",
        deviceId: device.id,
        deviceName: device.name ?? "Plant Sensor",
      });

      const server = await device.gatt?.connect();
      if (!server) throw new Error("Failed to establish GATT connection");
      const service = await server.getPrimaryService(PLANT_SERVICE_UUID);
      const [history, live, control] = await Promise.all([
        service.getCharacteristic(HISTORY_CHARACTERISTIC_UUID),
        service.getCharacteristic(LIVE_CHARACTERISTIC_UUID),
        service.getCharacteristic(CONTROL_CHARACTERISTIC_UUID),
      ]);
      if (generation !== this.generation) throw new Error("Connection cancelled");

      this.historyCharacteristic = history;
      this.liveCharacteristic = live;
      this.controlCharacteristic = control;
      history.addEventListener("characteristicvaluechanged", this.handleHistoryNotification);
      live.addEventListener("characteristicvaluechanged", this.handleLiveNotification);

      // Subscribe to history first so a clock-validation failure cannot race
      // ahead of the notification listener.
      await history.startNotifications();
      await live.startNotifications();
      try {
        this.acceptLiveValue(await live.readValue(), device.id);
      } catch {
        // Notifications remain authoritative; some stacks reject an immediate
        // read while subscriptions are being configured.
      }
      await writeWithResponse(control, makeSetUnixTime());
      this.update({ phase: "connected", error: null });
      this.channel?.postMessage({ type: "connected", deviceId: device.id });
      return await this.synchronizeHistory(false);
    } catch (error) {
      const message = friendlyBluetoothError(error);
      this.failSync(new Error(message));
      this.cleanupConnection(true);
      this.update({ phase: "error", error: message, liveReading: null });
      throw new Error(message);
    }
  }

  async synchronizeHistory(fromZero = false): Promise<SyncAudit> {
    if (!this.controlCharacteristic || !this.device) {
      throw new Error("ESP32 not connected");
    }
    if (this.syncInProgress) return this.syncInProgress;

    const deviceId = this.device.id;
    this.syncFromZero = fromZero;
    this.currentBatch = [];
    const state = await getSyncState(deviceId, this.device.name ?? "Plant Sensor");
    this.requestedAfterSequence = fromZero ? 0 : state.lastSequence;
    this.audit = this.newAudit(this.requestedAfterSequence);
    this.update({
      phase: "syncing",
      audit: null,
      sync: {
        phase: "preparing",
        receivedInBatch: 0,
        savedTotal: state.readingCount,
        remaining: null,
        newestSequence: null,
        message: fromZero ? "Verifying all ESP32 records starting from sequence 0" : "Reading local sync cursor",
      },
    });

    this.syncInProgress = new Promise<SyncAudit>((resolve, reject) => {
      this.syncResolver = resolve;
      this.syncRejecter = reject;
    });
    try {
      await this.requestNextBatch().catch((error) => {
        this.failSync(error instanceof Error ? error : new Error("History synchronization failed"));
      });
      return await this.syncInProgress;
    } finally {
      this.syncInProgress = null;
      this.syncResolver = null;
      this.syncRejecter = null;
      this.syncFromZero = false;
      this.finishingBatch = false;
    }
  }

  async requestImmediateReading(): Promise<LiveReading> {
    if (this.snapshot.phase === "syncing") {
      throw new Error("Cannot sample immediately during history sync; please wait for sync to complete");
    }
    if (!this.controlCharacteristic || !this.device || !this.device.gatt?.connected) {
      throw new Error("ESP32 not connected");
    }
    if (this.immediateResolver) throw new Error("An immediate sampling request is already waiting for results");

    const result = new Promise<LiveReading>((resolve, reject) => {
      this.immediateResolver = resolve;
      this.immediateRejecter = reject;
    });
    this.immediateSentAt = Date.now();
    await writeWithResponse(this.controlCharacteristic, makeImmediateSampleRequest());
    this.immediateTimeout = setTimeout(() => {
      this.immediateRejecter?.(new Error("ESP32 did not return a new realtime reading within 8 seconds"));
      this.clearImmediateRequest();
    }, 8_000);
    return result;
  }

  async disconnect(): Promise<void> {
    if (this.snapshot.phase === "idle") return;
    this.update({ phase: "disconnecting" });
    this.generation += 1;
    this.failSync(new Error("User disconnected ESP32"));
    this.immediateRejecter?.(new Error("User disconnected ESP32"));
    this.cleanupConnection(true);
    this.update({
      phase: "idle",
      deviceId: null,
      deviceName: null,
      liveReading: null,
      sync: idleSync(),
      audit: null,
      error: null,
    });
  }

  private async requestNextBatch(): Promise<void> {
    if (!this.controlCharacteristic) throw new Error("Control characteristic unavailable");
    this.currentBatch = [];
    this.finishingBatch = false;
    this.update({
      sync: {
        ...this.snapshot.sync,
        phase: "downloading",
        receivedInBatch: 0,
        message: `Requesting records after sequence ${this.requestedAfterSequence}`,
      },
    });
    await writeWithResponse(
      this.controlCharacteristic,
      makeHistoryRequest(this.requestedAfterSequence),
    );
  }

  private handleLiveNotification = (event: Event) => {
    const characteristic = event.target as BluetoothRemoteGATTCharacteristic;
    if (!characteristic.value || !this.device) return;
    try {
      this.acceptLiveValue(characteristic.value, this.device.id);
    } catch (error) {
      this.update({ error: friendlyBluetoothError(error) });
    }
  };

  private acceptLiveValue(value: DataView, deviceId: string) {
    const decoded = decodeLivePacket(value);
    const reading: LiveReading = {
      deviceId,
      ...decoded,
      receivedAt: Date.now(),
    };
    this.update({ liveReading: reading });
    if (this.immediateResolver && reading.receivedAt >= this.immediateSentAt) {
      this.immediateResolver(reading);
      this.clearImmediateRequest();
    }
  }

  private handleHistoryNotification = (event: Event) => {
    const characteristic = event.target as BluetoothRemoteGATTCharacteristic;
    if (!characteristic.value || !this.device || !this.syncInProgress) return;
    try {
      const packet = decodeHistoryPacket(characteristic.value);
      if (this.finishingBatch) {
        throw new ProtocolError("Received extra history notification during batch saving");
      }
      if (packet.type === "record") {
        const previous = this.currentBatch.at(-1)?.sequence;
        if (previous !== undefined && packet.reading.sequence !== previous + 1) {
          throw new ProtocolError(
            `Discontinuous sequence inside batch: expected ${previous + 1}, received ${packet.reading.sequence}`,
          );
        }
        if (previous === undefined && packet.reading.sequence <= this.requestedAfterSequence) {
          throw new ProtocolError("ESP32 returned records not newer than the sync cursor");
        }
        if (this.audit.firstRetainedSequence === null) {
          this.audit.firstRetainedSequence = packet.reading.sequence;
        }
        const expected = previous ?? this.requestedAfterSequence;
        if (packet.reading.sequence > expected + 1) {
          this.audit.inferredSequenceGaps += packet.reading.sequence - expected - 1;
        }
        this.currentBatch.push({
          ...packet.reading,
          key: historyKey(this.device.id, packet.reading.sequence),
          deviceId: this.device.id,
        });
        this.update({
          sync: {
            ...this.snapshot.sync,
            phase: "downloading",
            receivedInBatch: this.currentBatch.length,
            message: `Received ${this.currentBatch.length} items in this batch`,
          },
        });
        return;
      }
      if (packet.type === "failure") {
        throw new ProtocolError(`ESP32 history sync failed (error code ${packet.code})`);
      }
      void this.finishBatch(packet).catch((error) => this.failSync(error));
    } catch (error) {
      if (error instanceof ProtocolError && error.message.includes("checksum")) {
        this.audit.crcFailures += 1;
      }
      this.failSync(error instanceof Error ? error : new Error("Failed to process history notification"));
    }
  };

  private async finishBatch(packet: Extract<ReturnType<typeof decodeHistoryPacket>, { type: "batchEnd" }>) {
    if (!this.device || !this.controlCharacteristic) throw new Error("Sync connection disconnected");
    this.finishingBatch = true;
    const lastRecord = this.currentBatch.at(-1)?.sequence;
    const firstRecord = this.currentBatch[0]?.sequence;

    if (packet.recordCount > 64) {
      throw new ProtocolError("Incomplete history data batch; will retransmit on next sync");
    }

    if (packet.recordCount === 0) {
      const isValidEmpty =
        this.currentBatch.length === 0 &&
        packet.firstSequence === 0 &&
        packet.lastSequence === this.requestedAfterSequence;
      if (!isValidEmpty) {
        if (packet.firstSequence === 0 && this.currentBatch.length > 0) {
          throw new ProtocolError("ESP32 firmware lacks batch integrity info; please update firmware");
        }
        throw new ProtocolError("Incomplete history data batch; will retransmit on next sync");
      }
    } else {
      if (packet.firstSequence <= this.requestedAfterSequence) {
        throw new ProtocolError("Incomplete history data batch; will retransmit on next sync");
      }
      const isValidRange =
        this.currentBatch.length === packet.recordCount &&
        firstRecord === packet.firstSequence &&
        lastRecord === packet.lastSequence;
      if (!isValidRange) {
        if (packet.firstSequence === 0) {
          throw new ProtocolError("ESP32 firmware lacks batch integrity info; please update firmware");
        }
        throw new ProtocolError("Incomplete history data batch; will retransmit on next sync");
      }
    }

    if (packet.remainingCount === 0 && packet.lastSequence !== packet.newestSequence) {
      throw new ProtocolError(
        `ESP32 claimed sync complete, but last sequence ${packet.lastSequence} is inconsistent with newest sequence ${packet.newestSequence}`,
      );
    }

    this.update({
      sync: {
        ...this.snapshot.sync,
        phase: "saving",
        remaining: packet.remainingCount,
        newestSequence: packet.newestSequence,
        message: `Saving ${this.currentBatch.length} records`,
      },
    });
    const saved = await commitHistoryBatch(
      this.device.id,
      this.device.name ?? "Plant Sensor",
      this.currentBatch,
      packet.lastSequence,
    );
    this.audit.committedUniqueRecordCount += saved.inserted;
    this.audit.newestSequence = packet.newestSequence;
    this.audit.durableFinalSequence = packet.lastSequence;
    this.audit.terminalRemainingCount = packet.remainingCount;
    await writeWithResponse(
      this.controlCharacteristic,
      makeHistoryAcknowledgement(packet.lastSequence),
    );

    this.requestedAfterSequence = packet.lastSequence;
    this.currentBatch = [];
    if (packet.remainingCount > 0) {
      this.update({
        sync: {
          ...this.snapshot.sync,
          savedTotal: saved.total,
          receivedInBatch: 0,
          message: `Saved up to sequence ${packet.lastSequence}, continuing sync`,
        },
      });
      await this.requestNextBatch();
      return;
    }

    const audit = { ...this.audit };
    this.update({
      phase: "connected",
      audit,
      sync: {
        phase: "complete",
        receivedInBatch: 0,
        savedTotal: saved.total,
        remaining: 0,
        newestSequence: packet.newestSequence,
        message: `Sync complete, saved ${saved.total} records locally`,
      },
    });
    this.syncResolver?.(audit);
  }

  private failSync(error: Error) {
    if (!this.syncRejecter) return;
    this.update({
      phase: this.device?.gatt?.connected ? "connected" : "error",
      error: error.message,
      sync: {
        ...this.snapshot.sync,
        phase: "error",
        message: error.message,
      },
    });
    this.syncRejecter(error);
  }

  private handleDisconnect = () => {
    if (!this.device) return;
    this.generation += 1;
    this.failSync(new Error("ESP32 connection lost; uncommitted batches did not advance cursor"));
    this.immediateRejecter?.(new Error("Bluetooth disconnected while waiting for sample"));
    this.cleanupConnection(false);
    this.update({
      phase: "idle",
      deviceId: null,
      deviceName: null,
      liveReading: null,
      sync: idleSync(),
      error: "ESP32 disconnected and ready to reconnect; site will not automatically hijack the device.",
    });
  };

  private cleanupConnection(callGattDisconnect: boolean) {
    const device = this.device;
    if (this.historyCharacteristic) {
      this.historyCharacteristic.removeEventListener(
        "characteristicvaluechanged",
        this.handleHistoryNotification,
      );
    }
    if (this.liveCharacteristic) {
      this.liveCharacteristic.removeEventListener(
        "characteristicvaluechanged",
        this.handleLiveNotification,
      );
    }
    device?.removeEventListener("gattserverdisconnected", this.handleDisconnect);
    if (callGattDisconnect && device?.gatt?.connected) device.gatt.disconnect();
    this.device = null;
    this.liveCharacteristic = null;
    this.controlCharacteristic = null;
    this.historyCharacteristic = null;
    this.currentBatch = [];
    this.clearImmediateRequest();
    this.channel?.postMessage({ type: "disconnected" });
    this.channel?.close();
    this.channel = null;
    this.releaseTabLock?.();
    this.releaseTabLock = null;
  }

  private async acquireTabOwnership(): Promise<void> {
    if (typeof BroadcastChannel !== "undefined") {
      this.channel = new BroadcastChannel("plant-talk-esp32-owner");
    }
    const lockManager = (
      navigator as Navigator & {
        locks?: {
          request(
            name: string,
            options: { ifAvailable: true },
            callback: (lock: object | null) => Promise<void>,
          ): Promise<void>;
        };
      }
    ).locks;
    if (!lockManager) return;

    await new Promise<void>((resolve, reject) => {
      void lockManager
        .request("plant-talk-esp32", { ifAvailable: true }, async (lock) => {
          if (!lock) {
            reject(new Error("Another Plant Talk tab is currently using the ESP32"));
            return;
          }
          resolve();
          await new Promise<void>((release) => {
            this.releaseTabLock = release;
          });
        })
        .catch(reject);
    });
  }

  private clearImmediateRequest() {
    if (this.immediateTimeout) clearTimeout(this.immediateTimeout);
    this.immediateTimeout = null;
    this.immediateResolver = null;
    this.immediateRejecter = null;
    this.immediateSentAt = 0;
  }

  private newAudit(requestedCursor: number): SyncAudit {
    return {
      requestedCursor,
      firstRetainedSequence: null,
      newestSequence: null,
      durableFinalSequence: requestedCursor,
      committedUniqueRecordCount: 0,
      inferredSequenceGaps: 0,
      crcFailures: 0,
      terminalRemainingCount: null,
    };
  }

  private update(patch: Partial<BluetoothSnapshot>) {
    this.snapshot = { ...this.snapshot, ...patch };
    this.listener?.(this.snapshot);
  }
}
