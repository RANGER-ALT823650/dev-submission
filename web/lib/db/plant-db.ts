import { DBSchema, IDBPDatabase, openDB } from "idb";
import type {
  ConversationRecord,
  DeviceSyncState,
  HistoryReading,
} from "@/lib/types";

interface PlantTalkSchema extends DBSchema {
  readings: {
    key: string;
    value: HistoryReading;
    indexes: {
      "by-device-sequence": [string, number];
      "by-device-time": [string, number];
    };
  };
  syncState: {
    key: string;
    value: DeviceSyncState;
  };
  conversations: {
    key: string;
    value: ConversationRecord;
    indexes: {
      "by-kind-updated": [string, number];
      "by-device-updated": [string, number];
    };
  };
}

let databasePromise: Promise<IDBPDatabase<PlantTalkSchema>> | null = null;

function database(): Promise<IDBPDatabase<PlantTalkSchema>> {
  if (typeof indexedDB === "undefined") {
    throw new Error("IndexedDB is not supported in the current environment");
  }
  databasePromise ??= openDB<PlantTalkSchema>("plant-talk-web", 1, {
    upgrade(db) {
      const readings = db.createObjectStore("readings", { keyPath: "key" });
      readings.createIndex("by-device-sequence", ["deviceId", "sequence"]);
      readings.createIndex("by-device-time", ["deviceId", "recordedAt"]);
      db.createObjectStore("syncState", { keyPath: "deviceId" });
      const conversations = db.createObjectStore("conversations", { keyPath: "id" });
      conversations.createIndex("by-kind-updated", ["kind", "updatedAt"]);
      conversations.createIndex("by-device-updated", ["deviceId", "updatedAt"]);
    },
  });
  return databasePromise;
}

export async function getSyncState(deviceId: string, displayName = "Plant Sensor") {
  const db = await database();
  return (
    (await db.get("syncState", deviceId)) ?? {
      deviceId,
      displayName,
      lastSequence: 0,
      readingCount: 0,
      lastSyncedAt: 0,
    }
  );
}

export async function commitHistoryBatch(
  deviceId: string,
  displayName: string,
  readings: HistoryReading[],
  durableSequence: number,
): Promise<{ inserted: number; total: number }> {
  const db = await database();
  const tx = db.transaction(["readings", "syncState"], "readwrite");
  const current =
    (await tx.objectStore("syncState").get(deviceId)) ??
    ({
      deviceId,
      displayName,
      lastSequence: 0,
      readingCount: 0,
      lastSyncedAt: 0,
    } satisfies DeviceSyncState);

  let inserted = 0;
  for (const reading of readings) {
    const exists = await tx.objectStore("readings").getKey(reading.key);
    if (exists === undefined) inserted += 1;
    await tx.objectStore("readings").put(reading);
  }

  const next: DeviceSyncState = {
    ...current,
    displayName,
    // A diagnostic re-sync may deliberately start at zero. Never move the
    // normal resume cursor backwards while those older batches are audited.
    lastSequence: Math.max(current.lastSequence, durableSequence),
    readingCount: current.readingCount + inserted,
    lastSyncedAt: Date.now(),
  };
  await tx.objectStore("syncState").put(next);
  await tx.done;
  return { inserted, total: next.readingCount };
}

export async function countReadings(deviceId: string): Promise<number> {
  const db = await database();
  return db.count(
    "readings",
    IDBKeyRange.bound([deviceId, 0], [deviceId, Number.MAX_SAFE_INTEGER]),
  );
}

export async function getLatestReading(deviceId: string): Promise<HistoryReading | null> {
  const db = await database();
  const cursor = await db
    .transaction("readings")
    .store.index("by-device-time")
    .openCursor(
      IDBKeyRange.bound([deviceId, 0], [deviceId, Number.MAX_SAFE_INTEGER]),
      "prev",
    );
  return cursor?.value ?? null;
}

export async function getHistoryReadings(
  deviceId: string,
  options: { start?: number; end?: number; limit?: number; newestFirst?: boolean } = {},
): Promise<HistoryReading[]> {
  const db = await database();
  const start = options.start ?? 0;
  const end = Math.max(start, options.end ?? Number.MAX_SAFE_INTEGER);
  const limit = Math.max(1, Math.min(options.limit ?? 100_000, 100_000));
  const direction: IDBCursorDirection = options.newestFirst === false ? "next" : "prev";
  const range = IDBKeyRange.bound([deviceId, start], [deviceId, end], false, true);
  const index = db.transaction("readings").store.index("by-device-time");
  const result: HistoryReading[] = [];
  let cursor = await index.openCursor(range, direction);
  while (cursor && result.length < limit) {
    result.push(cursor.value);
    cursor = await cursor.continue();
  }
  return result;
}

export async function saveConversation(conversation: ConversationRecord): Promise<void> {
  const db = await database();
  await db.put("conversations", conversation);
}

export async function deleteConversation(id: string): Promise<void> {
  const db = await database();
  await db.delete("conversations", id);
}

export async function getConversations(
  kind?: ConversationRecord["kind"],
): Promise<ConversationRecord[]> {
  const db = await database();
  if (!kind) {
    return (await db.getAll("conversations")).sort((a, b) => b.updatedAt - a.updatedAt);
  }
  const range = IDBKeyRange.bound([kind, 0], [kind, Number.MAX_SAFE_INTEGER]);
  return (await db.getAllFromIndex("conversations", "by-kind-updated", range)).reverse();
}

export async function clearDatabaseForTests(): Promise<void> {
  const db = await database();
  const tx = db.transaction(["readings", "syncState", "conversations"], "readwrite");
  await Promise.all([
    tx.objectStore("readings").clear(),
    tx.objectStore("syncState").clear(),
    tx.objectStore("conversations").clear(),
  ]);
  await tx.done;
}
