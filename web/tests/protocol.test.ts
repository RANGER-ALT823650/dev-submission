import { describe, expect, it } from "vitest";
import {
  BLE_PROTOCOL_VERSION,
  HISTORY_BATCH_SIZE,
  ProtocolError,
  decodeHistoryPacket,
  decodeLivePacket,
  historyChecksum,
  historyKey,
  makeHistoryAcknowledgement,
  makeHistoryRequest,
  makeImmediateSampleRequest,
  makeSetUnixTime,
} from "@/lib/ble/protocol";

const VALID_HISTORY_RECORD = new Uint8Array([
  0x01, 0x01, 0x07, 0x5d,
  0x78, 0x56, 0x34, 0x12,
  0x00, 0xf1, 0x53, 0x65,
  0x00, 0x08,
  0x2e, 0xfb,
  0x2e, 0x16,
  0x85, 0x03,
]);

const VALID_BATCH_END = new Uint8Array([
  0x01, 0x02, 0x00, 0x01,
  0x04, 0x03, 0x02, 0x01,
  0x09, 0x00, 0x00, 0x00,
  0x0d, 0x0c, 0x0b, 0x0a,
  0x00, 0x00, 0x00, 0x00,
]);

const VALID_FAILURE = new Uint8Array([
  0x01, 0x03, 0x00, 0x7d,
  0x56, 0x34, 0x00, 0x00,
  0x00, 0x00, 0x00, 0x00,
  0x00, 0x00, 0x00, 0x00,
  0x00, 0x00, 0x00, 0x00,
]);

function makeLivePacket(flags = 0x03): Uint8Array {
  const bytes = new Uint8Array(16);
  const view = new DataView(bytes.buffer);
  view.setUint8(0, BLE_PROTOCOL_VERSION);
  view.setUint8(1, flags);
  view.setUint16(2, 2870, true);
  view.setFloat32(4, -4.25, true);
  view.setFloat32(8, 61.5, true);
  view.setFloat32(12, 842.75, true);
  return bytes;
}

describe("BLE control command encoding", () => {
  it("encodes history request and acknowledgement in exact little-endian bytes", () => {
    expect([...makeHistoryRequest(0x12345678, HISTORY_BATCH_SIZE)]).toEqual([
      0x01, 0x10, 0x78, 0x56, 0x34, 0x12, 0x40, 0x00,
    ]);
    expect([...makeHistoryAcknowledgement(0x12345678)]).toEqual([
      0x01, 0x11, 0x78, 0x56, 0x34, 0x12,
    ]);
  });

  it("clamps history request limits to the firmware range", () => {
    expect([...makeHistoryRequest(0, 0)]).toEqual([0x01, 0x10, 0, 0, 0, 0, 1, 0]);
    expect([...makeHistoryRequest(0, 999)]).toEqual([0x01, 0x10, 0, 0, 0, 0, 64, 0]);
  });

  it("encodes time sync and immediate sampling in exact bytes", () => {
    expect([...makeSetUnixTime(new Date(1_700_000_000_000))]).toEqual([
      0x01, 0x12, 0x00, 0xf1, 0x53, 0x65,
    ]);
    expect([...makeImmediateSampleRequest()]).toEqual([0x01, 0x13]);
  });
});

describe("live packet decoding", () => {
  it("decodes all present values, including a negative temperature", () => {
    expect(decodeLivePacket(makeLivePacket())).toEqual({
      temperature: -4.25,
      humidity: 61.5,
      soilRaw: 2870,
      lightLux: 842.75,
    });
  });

  it("returns null for sensors whose presence flags are clear", () => {
    expect(decodeLivePacket(makeLivePacket(0))).toEqual({
      temperature: null,
      humidity: null,
      soilRaw: 2870,
      lightLux: null,
    });
  });

  it("rejects malformed length, version, ADC, and non-finite values", () => {
    expect(() => decodeLivePacket(new Uint8Array(15))).toThrow("Real-time packet length error");

    const version = makeLivePacket();
    version[0] = 2;
    expect(() => decodeLivePacket(version)).toThrow("Unsupported real-time protocol version");

    const soil = makeLivePacket();
    new DataView(soil.buffer).setUint16(2, 4096, true);
    expect(() => decodeLivePacket(soil)).toThrow("Soil ADC out of range");

    const temperature = makeLivePacket();
    new DataView(temperature.buffer).setFloat32(4, Number.NaN, true);
    expect(() => decodeLivePacket(temperature)).toThrow("temperature is not a finite number");
  });
});

describe("history packet decoding", () => {
  it("matches the fixed CRC-8/ATM vector", () => {
    expect(historyChecksum(VALID_HISTORY_RECORD)).toBe(0x5d);
  });

  it("decodes a retained record with negative temperature and estimated timestamp", () => {
    expect(decodeHistoryPacket(VALID_HISTORY_RECORD)).toEqual({
      type: "record",
      reading: {
        sequence: 0x12345678,
        recordedAt: 1_700_000_000_000,
        timestampEstimated: true,
        soilRaw: 2048,
        temperature: -12.34,
        humidity: 56.78,
        lightLux: 901,
      },
    });
  });

  it("rejects a one-byte corruption before exposing the record", () => {
    const corrupted = VALID_HISTORY_RECORD.slice();
    corrupted[12] ^= 0x01;
    expect(() => decodeHistoryPacket(corrupted)).toThrowError(ProtocolError);
    expect(() => decodeHistoryPacket(corrupted)).toThrow("History packet checksum verification failed");
  });

  it("decodes batch terminal metadata", () => {
    expect(decodeHistoryPacket(VALID_BATCH_END)).toEqual({
      type: "batchEnd",
      recordCount: 0,
      lastSequence: 0x01020304,
      remainingCount: 9,
      newestSequence: 0x0a0b0c0d,
      firstSequence: 0,
    });
  });

  it("decodes firmware failure codes", () => {
    expect(decodeHistoryPacket(VALID_FAILURE)).toEqual({
      type: "failure",
      code: 0x3456,
    });
  });

  it("formats the device-scoped durable history key", () => {
    expect(historyKey("plant-a", 0x2a)).toBe("plant-a:0000002a");
  });
});
