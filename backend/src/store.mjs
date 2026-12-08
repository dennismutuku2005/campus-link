import { randomUUID } from "node:crypto";
import { seedData, resourceFields, resources } from "./seed.mjs";

const outboxName = "_replication_outbox";
const inboxName = "_replication_inbox";
const transactionOptions = {
  readConcern: { level: "snapshot" },
  writeConcern: { w: "majority", j: true, wtimeoutMS: 5000 },
  readPreference: "primary"
};

class RecordVersionConflict extends Error {}

function serialize(document) {
  if (!document) return null;
  const { _id, _fieldStamps, _versionVector, _lamport, _recordStamp, _deletedStamp, ...record } = document;
  return { ...record, id: record.id || String(_id) };
}

function allowedFields(resource, input) {
  return Object.fromEntries(
    resourceFields[resource]
      .filter((field) => Object.hasOwn(input, field))
      .map((field) => [field, input[field]])
  );
}

function compareStamp(first, second) {
  if (!first) return second ? -1 : 0;
  if (!second) return 1;
  if (first.clock !== second.clock) return first.clock - second.clock;
  return first.siteId.localeCompare(second.siteId);
}

function validStamp(stamp, siteIds) {
  return Boolean(stamp && Number.isSafeInteger(stamp.clock) &&
    stamp.clock > 0 && siteIds.includes(stamp.siteId));
}

function normalizeVersionVector(value, siteIds) {
  return Object.fromEntries(siteIds.map((siteId) => [
    siteId,
    Number.isSafeInteger(value?.[siteId]) && value[siteId] > 0 ? value[siteId] : 0
  ]));
}

function storedVersionVector(record, siteIds) {
  if (record?._versionVector) return normalizeVersionVector(record._versionVector, siteIds);
  const vector = normalizeVersionVector(null, siteIds);
  if (record && Number.isSafeInteger(record.version) && record.version > 0) {
    vector[siteIds[0]] = record.version;
  }
  return vector;
}

function recordVersion(vector) {
  return Object.values(vector).reduce((total, value) => total + value, 0);
}

async function withTransaction(client, operation) {
  const session = client.startSession();
  try {
    let result;
    await session.withTransaction(async () => {
      result = await operation(session);
      return result;
    }, transactionOptions);
    return result;
  } finally {
    await session.endSession();
  }
}

export async function createStore(client, {
  localDatabaseName,
  siteId,
  siteName,
  siteIds = ["campus-a", "campus-b", "campus-c"],
  seedDemoData = false
} = {}) {
  if (!localDatabaseName) throw new Error("A local campus database name is required.");
  if (!siteId || !siteIds.includes(siteId)) throw new Error("A configured campus site ID is required.");
  if (typeof client.startSession !== "function") {
    throw new Error("A MongoDB client with transaction support is required.");
  }

  const database = client.db(localDatabaseName, {
    readConcern: { level: "majority" },
    writeConcern: { w: "majority", j: true, wtimeoutMS: 5000 }
  });
  const collections = Object.fromEntries(resources.map((resource) => [
    resource,
    database.collection(resource)
  ]));
  const outbox = database.collection(outboxName);
  const inbox = database.collection(inboxName);
  const peerSiteIds = siteIds.filter((candidate) => candidate !== siteId);

  await Promise.all(resources.map(async (resource) => {
    const collection = collections[resource];
    await collection.createIndex({ campus: 1 }, { name: "campus_lookup" });
    if (resource === "students" || resource === "lecturers") {
      await collection.createIndex({ email: 1 }, {
        unique: true,
        sparse: true,
        name: "email_unique"
      });
    }
  }));
  await outbox.createIndex({ pendingTargets: 1, createdAt: 1 }, { name: "pending_replication" });
  await outbox.createIndex({ completedAt: 1 }, {
    expireAfterSeconds: 30 * 24 * 60 * 60,
    name: "completed_outbox_retention"
  });
  await inbox.createIndex({ receivedAt: 1 }, {
    expireAfterSeconds: 90 * 24 * 60 * 60,
    name: "inbox_deduplication_retention"
  });

  async function getRecords(resource) {
    const collection = collections[resource];
    if (!collection) return null;
    const documents = await collection.find({ deleted: { $ne: true } }, {
      readConcern: { level: "majority" }
    }).sort({ id: 1 }).toArray();
    return documents.map(serialize);
  }

  async function getRecord(resource, id) {
    const collection = collections[resource];
    if (!collection) return null;
    const document = await collection.findOne(
      { _id: id },
      { readConcern: { level: "majority" } }
    );
    return document?.deleted === true ? null : serialize(document);
  }

  async function countRecords(resource) {
    const collection = collections[resource];
    if (!collection) return null;
    return collection.countDocuments(
      { deleted: { $ne: true } },
      { readConcern: { level: "majority" } }
    );
  }

  async function applyRecord(resource, input, expectedVersion) {
    if (!collections[resource] || !input ||
        typeof input.id !== "string" || !input.id.trim() || input.id.trim().length > 100) {
      return { ok: false, status: 400, error: "A valid resource and record ID are required." };
    }

    const id = input.id.trim();
    const fields = allowedFields(resource, input);
    if (Object.keys(fields).length === 0) {
      return { ok: false, status: 400, error: "At least one valid record field is required." };
    }
    if (expectedVersion !== null && (!Number.isInteger(expectedVersion) || expectedVersion < 1)) {
      return { ok: false, status: 400, error: "A valid expected record version is required." };
    }

    const eventId = randomUUID();
    const updatedAt = new Date().toISOString();
    try {
      const committed = await withTransaction(client, async (session) => {
        const collection = collections[resource];
        const existing = await collection.findOne({ _id: id }, { session });
        if (expectedVersion === null && existing) {
          throw Object.assign(new Error("Duplicate record ID."), { code: 11000 });
        }
        if (expectedVersion !== null && !existing) {
          throw Object.assign(new Error("Record not found."), { code: "RECORD_NOT_FOUND" });
        }
        if (existing?.deleted === true) {
          throw Object.assign(new Error("Record not found."), { code: "RECORD_NOT_FOUND" });
        }
        if (expectedVersion !== null && existing.version !== expectedVersion) {
          throw new RecordVersionConflict("Record version changed on this campus.");
        }

        const versionVector = storedVersionVector(existing, siteIds);
        versionVector[siteId] += 1;
        const clock = (existing?._lamport || 0) + 1;
        const stamp = { clock, siteId };
        const fieldStamps = { ...(existing?._fieldStamps || {}) };
        for (const field of Object.keys(fields)) fieldStamps[field] = stamp;
        const record = {
          ...(existing || {}),
          _id: id,
          id,
          ...fields,
          version: recordVersion(versionVector),
          updatedAt,
          _versionVector: versionVector,
          _fieldStamps: fieldStamps,
          _lamport: clock,
          _recordStamp: stamp
        };
        const eventRecord = { ...record };
        if (existing) {
          const result = await collection.replaceOne(
            { _id: id, version: expectedVersion },
            record,
            { session }
          );
          if (result.matchedCount !== 1) {
            throw new RecordVersionConflict("Record version changed on this campus.");
          }
        } else {
          await collection.insertOne(record, { session });
        }

        await outbox.insertOne({
          _id: eventId,
          eventId,
          sourceSite: siteId,
          resource,
          recordId: id,
          record: eventRecord,
          pendingTargets: peerSiteIds,
          createdAt: updatedAt
        }, { session });
        return record;
      });

      return {
        ok: true,
        record: serialize(committed),
        eventId,
        replicationStatus: peerSiteIds.length ? "pending" : "complete"
      };
    } catch (error) {
      if (error instanceof RecordVersionConflict) {
        const current = await getRecord(resource, id);
        if (!current) return { ok: false, status: 404, error: "Record not found." };
        return {
          ok: false,
          status: 409,
          error: "This campus has a newer record version. Refresh before retrying.",
          currentVersion: current.version
        };
      }
      if (error.code === "RECORD_NOT_FOUND") {
        return { ok: false, status: 404, error: "Record not found." };
      }
      if (error.code === 11000) {
        return { ok: false, status: 409, error: "A record with this ID or unique field already exists." };
      }
      throw error;
    }
  }

  async function deleteRecord(resource, id, expectedVersion) {
    if (!collections[resource] || typeof id !== "string" || !id.trim() ||
        id.trim().length > 100 || !Number.isInteger(expectedVersion) || expectedVersion < 1) {
      return { ok: false, status: 400, error: "A valid resource, record ID, and expected version are required." };
    }

    const recordId = id.trim();
    const eventId = randomUUID();
    const deletedAt = new Date().toISOString();
    try {
      const committed = await withTransaction(client, async (session) => {
        const collection = collections[resource];
        const existing = await collection.findOne({ _id: recordId }, { session });
        if (!existing || existing.deleted === true) {
          throw Object.assign(new Error("Record not found."), { code: "RECORD_NOT_FOUND" });
        }
        if (existing.version !== expectedVersion) {
          throw new RecordVersionConflict("Record version changed on this campus.");
        }

        const versionVector = storedVersionVector(existing, siteIds);
        versionVector[siteId] += 1;
        const stamp = { clock: (existing._lamport || 0) + 1, siteId };
        const record = {
          ...existing,
          version: recordVersion(versionVector),
          updatedAt: deletedAt,
          deleted: true,
          deletedAt,
          _versionVector: versionVector,
          _lamport: stamp.clock,
          _recordStamp: stamp,
          _deletedStamp: stamp
        };
        const result = await collection.replaceOne(
          { _id: recordId, version: expectedVersion },
          record,
          { session }
        );
        if (result.matchedCount !== 1) {
          throw new RecordVersionConflict("Record version changed on this campus.");
        }
        await outbox.insertOne({
          _id: eventId,
          eventId,
          sourceSite: siteId,
          resource,
          recordId,
          record,
          pendingTargets: peerSiteIds,
          createdAt: deletedAt
        }, { session });
        return record;
      });

      return {
        ok: true,
        record: serialize(committed),
        eventId,
        replicationStatus: peerSiteIds.length ? "pending" : "complete"
      };
    } catch (error) {
      if (error instanceof RecordVersionConflict) {
        const current = await getRecord(resource, recordId);
        if (!current) return { ok: false, status: 404, error: "Record not found." };
        return {
          ok: false,
          status: 409,
          error: "This campus has a newer record version. Refresh before retrying.",
          currentVersion: current.version
        };
      }
      if (error.code === "RECORD_NOT_FOUND") {
        return { ok: false, status: 404, error: "Record not found." };
      }
      throw error;
    }
  }

  async function listPendingEvents(limit = 50) {
    const safeLimit = Number.isInteger(limit) ? Math.min(Math.max(limit, 1), 200) : 50;
    return outbox.find({ pendingTargets: { $ne: [] } })
      .sort({ createdAt: 1 })
      .limit(safeLimit)
      .toArray();
  }

  async function acknowledgeDelivery(eventId, targetSite) {
    if (!peerSiteIds.includes(targetSite)) {
      return { ok: false, status: 400, error: "Unknown replication destination." };
    }
    const result = await outbox.updateOne(
      { _id: eventId, pendingTargets: targetSite },
      { $pull: { pendingTargets: targetSite } }
    );
    if (result.matchedCount === 1) {
      const event = await outbox.findOne({ _id: eventId });
      if (event?.pendingTargets.length === 0) {
        await outbox.updateOne(
          { _id: eventId },
          { $set: { completedAt: new Date() } }
        );
      }
      return { ok: true };
    }
    const existing = await outbox.findOne({ _id: eventId });
    return existing ? { ok: true } : { ok: false, status: 404, error: "Replication event not found." };
  }

  async function applyReplicatedEvent(event) {
    if (!event || typeof event.eventId !== "string" || event.eventId.length > 100 ||
        !siteIds.includes(event.sourceSite) || event.sourceSite === siteId ||
        !resources.includes(event.resource) || !event.record ||
        typeof event.record.id !== "string" || event.record.id !== event.recordId) {
      return { ok: false, status: 400, error: "Invalid replication event." };
    }

    const resource = event.resource;
    const id = event.recordId;
    const incoming = event.record;
    const vectorIsValid = siteIds.every((knownSite) =>
      Number.isSafeInteger(incoming._versionVector?.[knownSite]) &&
      incoming._versionVector[knownSite] >= 0
    );
    const stampsAreValid = incoming._fieldStamps &&
      typeof incoming._fieldStamps === "object" &&
      Object.values(incoming._fieldStamps).every((stamp) => validStamp(stamp, siteIds));
    if (!vectorIsValid || incoming._versionVector[event.sourceSite] < 1 ||
        recordVersion(incoming._versionVector) !== incoming.version ||
        !Number.isSafeInteger(incoming._lamport) || incoming._lamport < 1 ||
        !validStamp(incoming._recordStamp, siteIds) || !stampsAreValid ||
        (incoming.deleted === true && !validStamp(incoming._deletedStamp, siteIds))) {
      return { ok: false, status: 400, error: "Invalid replication metadata." };
    }
    const incomingVector = normalizeVersionVector(incoming._versionVector, siteIds);
    const incomingStamps = incoming._fieldStamps && typeof incoming._fieldStamps === "object"
      ? incoming._fieldStamps
      : {};
    const incomingFields = allowedFields(resource, incoming);
    try {
      const outcome = await withTransaction(client, async (session) => {
        if (await inbox.findOne({ _id: event.eventId }, { session })) return "duplicate";
        const collection = collections[resource];
        const current = await collection.findOne({ _id: id }, { session });
        const versionVector = storedVersionVector(current, siteIds);
        for (const knownSite of siteIds) {
          versionVector[knownSite] = Math.max(versionVector[knownSite], incomingVector[knownSite]);
        }
        const fieldStamps = { ...(current?._fieldStamps || {}) };
        const merged = {
          ...(current || {}),
          _id: id,
          id,
          _versionVector: versionVector,
          version: recordVersion(versionVector),
          _lamport: Math.max(current?._lamport || 0, incoming._lamport || 0)
        };
        for (const [field, value] of Object.entries(incomingFields)) {
          const candidateStamp = incomingStamps[field];
          const currentStamp = fieldStamps[field];
          if (!current || compareStamp(candidateStamp, currentStamp) > 0) {
            merged[field] = value;
            if (candidateStamp) fieldStamps[field] = candidateStamp;
          }
        }
        merged._fieldStamps = fieldStamps;
        if (current?.deleted === true || incoming.deleted === true) {
          const currentDeletionStamp = current?.deleted === true ? current._deletedStamp : null;
          if (incoming.deleted === true &&
              (!currentDeletionStamp || compareStamp(incoming._deletedStamp, currentDeletionStamp) > 0)) {
            merged.deletedAt = incoming.deletedAt;
            merged._deletedStamp = incoming._deletedStamp;
          } else {
            merged.deletedAt = current.deletedAt;
            merged._deletedStamp = currentDeletionStamp;
          }
          merged.deleted = true;
        }
        const incomingRecordStamp = incoming._recordStamp;
        if (!current || compareStamp(incomingRecordStamp, current._recordStamp) > 0) {
          merged.updatedAt = incoming.updatedAt;
          merged._recordStamp = incomingRecordStamp;
        }

        if (current) await collection.replaceOne({ _id: id }, merged, { session });
        else await collection.insertOne(merged, { session });
        await inbox.insertOne({
          _id: event.eventId,
          sourceSite: event.sourceSite,
          receivedAt: new Date()
        }, { session });
        return "applied";
      });
      return { ok: true, duplicate: outcome === "duplicate" };
    } catch (error) {
      if (error.code === 11000) {
        const duplicate = await inbox.findOne({ _id: event.eventId });
        if (duplicate) return { ok: true, duplicate: true };
        return {
          ok: false,
          status: 409,
          error: "Replication could not apply the record because a unique field conflicts."
        };
      }
      throw error;
    }
  }

  async function getReplicationStatus() {
    const [pendingEvents, ...peerCounts] = await Promise.all([
      outbox.countDocuments({ pendingTargets: { $ne: [] } }),
      ...peerSiteIds.map((peer) => outbox.countDocuments({ pendingTargets: peer }))
    ]);
    const byCampus = Object.fromEntries(peerSiteIds.map((peer, index) => [peer, peerCounts[index]]));
    return {
      pendingEvents,
      pendingByCampus: byCampus,
      sampledAt: new Date().toISOString()
    };
  }

  async function getDatabaseStatus() {
    try {
      await database.command({ ping: 1 });
      return { name: localDatabaseName, online: true };
    } catch {
      return { name: localDatabaseName, online: false };
    }
  }

  async function getReplicaStatus() {
    const sampledAt = new Date().toISOString();
    try {
      const status = await database.admin().command({ replSetGetStatus: 1 });
      const members = status.members || [];
      const primary = members.find((member) => member.state === 1);
      const voters = members.filter((member) => member.votes !== 0);
      const majority = Math.floor(voters.length / 2) + 1;
      const healthyMembers = members.filter((member) => member.health === 1).length;
      const healthyDataVoters = voters.filter((member) => member.health === 1 && member.state !== 7).length;
      const primaryOptime = primary?.optimeDate?.getTime();
      const nodes = members.map((member) => {
        const host = String(member.name || "unknown");
        const secondaryOptime = member.optimeDate?.getTime();
        return {
          name: host.split(":")[0],
          host,
          online: member.health === 1,
          state: member.stateStr || "UNKNOWN",
          primary: member.state === 1,
          lagMs: primary && member.state === 2 &&
            Number.isFinite(primaryOptime) && Number.isFinite(secondaryOptime)
            ? Math.max(0, primaryOptime - secondaryOptime)
            : null
        };
      });
      return {
        available: true,
        setName: status.set,
        sampledAt,
        primary: primary?.name || null,
        healthyMembers,
        votingMembers: voters.length,
        majorityRequired: majority,
        writeAvailable: Boolean(primary) && healthyDataVoters >= majority,
        nodes
      };
    } catch {
      try {
        const hello = await database.admin().command({ hello: 1 });
        const hosts = hello.hosts || hello.passives || [];
        return {
          available: true,
          setName: hello.setName || null,
          sampledAt,
          primary: hello.primary || null,
          healthyMembers: null,
          votingMembers: hosts.length || null,
          majorityRequired: hosts.length ? Math.floor(hosts.length / 2) + 1 : null,
          writeAvailable: null,
          nodes: hosts.map((host) => ({
            name: String(host).split(":")[0],
            host,
            online: null,
            state: host === hello.primary ? "PRIMARY" : "UNKNOWN",
            primary: host === hello.primary,
            lagMs: null
          }))
        };
      } catch {
        return {
          available: false,
          setName: null,
          sampledAt,
          primary: null,
          healthyMembers: null,
          votingMembers: null,
          majorityRequired: null,
          writeAvailable: false,
          nodes: []
        };
      }
    }
  }

  if (seedDemoData) {
    for (const resource of resources) {
      for (const record of seedData[resource]) {
        const result = await applyRecord(resource, record, null);
        if (!result.ok && result.status !== 409) {
          throw new Error(`Could not seed ${resource} fixture ${record.id}: ${result.error}`);
        }
      }
    }
  }

  return {
    getRecords,
    getRecord,
    countRecords,
    applyRecord,
    deleteRecord,
    listPendingEvents,
    acknowledgeDelivery,
    applyReplicatedEvent,
    getReplicationStatus,
    getDatabaseStatus,
    getReplicaStatus,
    localDatabaseName,
    siteId,
    siteName
  };
}
