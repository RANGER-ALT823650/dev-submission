import type { HistoryReading } from "@/lib/types";

export const BLE_PROTOCOL_VERSION = 1;
export const LIVE_PACKET_LENGTH = 16;
export const HISTORY_PACKET_LENGTH = 20;
export const HISTORY_BATCH_SIZE = 64;

export const PLANT_SERVICE_UUID = "7a1e0001-7c6d-4a8b-9e1f-2d3c4b5a6000";
export const LIVE_CHARACTERISTIC_UUID = "7a1e0002-7c6d-4a8b-9e1f-2d3c4b5a6000";
export const CONTROL_CHARACTERISTIC_UUID = "7a1e0003-7c6d-4a8b-9e1f-2d3c4b5a6000";
export const HISTORY_CHARACTERISTIC_UUID = "7a1e0004-7c6d-4a8b-9e1f-2d3c4b5a6000";

export interface DecodedLivePacket {
  temperature: number | null;
  humidity: number | null;
  soilRaw: number;
  lightLux: number | null;
}

export type DecodedHistoryPacket =
  | { type: "record"; reading: Omit<HistoryReading, "key" | "deviceId"> }
  | {
      type: "batchEnd";
      recordCount: number;
      firstSequence: number;
      lastSequence: number;
      remainingCount: number;
      newestSequence: number;
    }
  | { type: "failure"; code: number };

export class ProtocolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProtocolError";
  }
}

function asView(value: DataView | ArrayBuffer | Uint8Array): DataView {
  if (value instanceof DataView) return value;
  if (value instanceof Uint8Array) {
    return new DataView(value.buffer, value.byteOffset, value.byteLength);
  }
  return new DataView(value);
}

export function decodeLivePacket(value: DataView | ArrayBuffer | Uint8Array): DecodedLivePacket {
  const view = asView(value);
  if (view.byteLength !== LIVE_PACKET_LENGTH) {
    throw new ProtocolError(`Real-time packet length error: ${view.byteLength}`);
  }
  if (view.getUint8(0) !== BLE_PROTOCOL_VERSION) {
    throw new ProtocolError(`Unsupported real-time protocol version: ${view.getUint8(0)}`);
  }
  const flags = view.getUint8(1);
  const hasSht31 = (flags & 0x01) !== 0;
  const hasLight = (flags & 0x02) !== 0;
  const soilRaw = view.getUint16(2, true);
  if (soilRaw > 4095) throw new ProtocolError(`Soil ADC out of range: ${soilRaw}`);

  const temperature = hasSht31 ? view.getFloat32(4, true) : null;
  const humidity = hasSht31 ? view.getFloat32(8, true) : null;
  const lightLux = hasLight ? view.getFloat32(12, true) : null;

  for (const [label, number] of [
    ["temperature", temperature],
    ["humidity", humidity],
    ["lightLux", lightLux],
  ] as const) {
    if (number !== null && !Number.isFinite(number)) {
      throw new ProtocolError(`${label} is not a finite number`);
    }
  }

  return { temperature, humidity, soilRaw, lightLux };
}

export function historyChecksum(value: DataView | ArrayBuffer | Uint8Array): number {
  const view = asView(value);
  let crc = 0;
  for (let index = 0; index < view.byteLength; index += 1) {
    if (index === 3) continue;
    crc ^= view.getUint8(index);
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc & 0x80) === 0 ? (crc << 1) & 0xff : ((crc << 1) ^ 0x07) & 0xff;
    }
  }
  return crc;
}

export function decodeHistoryPacket(
  value: DataView | ArrayBuffer | Uint8Array,
): DecodedHistoryPacket {
  const view = asView(value);
  if (view.byteLength !== HISTORY_PACKET_LENGTH) {
    throw new ProtocolError(`History packet length error: ${view.byteLength}`);
  }
  if (view.getUint8(0) !== BLE_PROTOCOL_VERSION) {
    throw new ProtocolError(`Unsupported history protocol version: ${view.getUint8(0)}`);
  }
  if (historyChecksum(view) !== view.getUint8(3)) {
    throw new ProtocolError("History packet checksum verification failed");
  }

  const packetType = view.getUint8(1);
  if (packetType === 0x01) {
    const flags = view.getUint8(2);
    const sequence = view.getUint32(4, true);
    const timestamp = view.getUint32(8, true);
    if (sequence === 0) throw new ProtocolError("History record sequence invalid");
    if (timestamp === 0) throw new ProtocolError("History record timestamp invalid");
    const hasSht31 = (flags & 0x01) !== 0;
    const hasLight = (flags & 0x02) !== 0;
    return {
      type: "record",
      reading: {
        sequence,
        recordedAt: timestamp * 1000,
        timestampEstimated: (flags & 0x04) !== 0,
        soilRaw: view.getUint16(12, true),
        temperature: hasSht31 ? view.getInt16(14, true) / 100 : null,
        humidity: hasSht31 ? view.getUint16(16, true) / 100 : null,
        lightLux: hasLight ? view.getUint16(18, true) : null,
      },
    };
  }
  if (packetType === 0x02) {
    return {
      type: "batchEnd",
      recordCount: view.getUint8(2),
      lastSequence: view.getUint32(4, true),
      remainingCount: view.getUint32(8, true),
      newestSequence: view.getUint32(12, true),
      firstSequence: view.getUint32(16, true),
    };
  }
  if (packetType === 0x03) {
    return { type: "failure", code: view.getUint16(4, true) };
  }
  throw new ProtocolError(`Unknown history packet type: ${packetType}`);
}

function command(length: number, type: number): DataView {
  const buffer = new ArrayBuffer(length);
  const view = new DataView(buffer);
  view.setUint8(0, BLE_PROTOCOL_VERSION);
  view.setUint8(1, type);
  return view;
}

export function makeHistoryRequest(afterSequence: number, limit = HISTORY_BATCH_SIZE): Uint8Array {
  const view = command(8, 0x10);
  view.setUint32(2, afterSequence >>> 0, true);
  view.setUint16(6, Math.max(1, Math.min(limit, HISTORY_BATCH_SIZE)), true);
  return new Uint8Array(view.buffer);
}

export function makeHistoryAcknowledgement(sequence: number): Uint8Array {
  const view = command(6, 0x11);
  view.setUint32(2, sequence >>> 0, true);
  return new Uint8Array(view.buffer);
}

export function makeSetUnixTime(date = new Date()): Uint8Array {
  const view = command(6, 0x12);
  const timestamp = Math.max(0, Math.min(0xffffffff, Math.floor(date.getTime() / 1000)));
  view.setUint32(2, timestamp, true);
  return new Uint8Array(view.buffer);
}

export function makeImmediateSampleRequest(): Uint8Array {
  return new Uint8Array([BLE_PROTOCOL_VERSION, 0x13]);
}

export function historyKey(deviceId: string, sequence: number): string {
  return `${deviceId}:${sequence.toString(16).padStart(8, "0")}`;
}
