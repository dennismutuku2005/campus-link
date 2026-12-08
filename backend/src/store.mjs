import { seedData, resourceFields, resources } from "./seed.mjs";

const syncCollectionName = "_campus_sync";
const syncStateId = "global";
const transactionOptions = {
  readConcern: { level: "snapshot" },
  writeConcern: { w: "majority", j: true, wtimeoutMS: 5000 },
  readPreference: "primary"
};

class RecordVersionConflict extends Error {}

function serialize(document) {
  if (!document) return null;
  const { _id, ...record } = document;
  return { ...record, id: record.id || String(_id) };
}

function allowedFields(resource, input) {
  return Object.fromEntries(
    resourceFields[resource]
      .filter((field) => Object.hasOwn(input, field))
      .map((field) => [field, input[field]])
  );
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
  databaseNames,
  localDatabaseName,
  seedDemoData = false
} = {}) {
  const configuredDatabaseNames = databaseNames || [];
  const uniqueDatabaseNames = [...new Set(configuredDatabaseNames)];
  if (uniqueDatabaseNames.length < 2 || uniqueDatabaseNames.length !== configuredDatabaseNames.length) {
    throw new Error("Configure at least two unique campus database names.");
  }
  if (!uniqueDatabaseNames.includes(localDatabaseName)) {
    throw new Error("The local campus database must be in the configured campus database list.");
  }
  if (typeof client.startSession !== "function") {
    throw new Error("A MongoDB client with transaction support is required.");
  }

  const databases = Object.fromEntries(uniqueDatabaseNames.map((name) => [
    name,
    client.db(name, {
      readConcern: { level: "majority" },
      writeConcern: { w: "majority", j: true, wtimeoutMS: 5000 }
    })
  ]));
  const localDatabase = databases[localDatabaseName];
  const collections = Object.fromEntries(Object.entries(databases).map(([name, database]) => [
    name,
    Object.fromEntries(resources.map((resource) => [resource, database.collection(resource)]))
  ]));

  await Promise.all(uniqueDatabaseNames.flatMap((name) => resources.map(async (resource) => {
    const collection = collections[name][resource];
    await collection.createIndex({ campus: 1 }, { name: "campus_lookup" });
    if (resource === "students" || resource === "lecturers") {
      await collection.createIndex({ email: 1 }, {
        unique: true,
        sparse: true,
        name: "email_unique"
      });
    }
  })));
  await Promise.all(uniqueDatabaseNames.map((name) =>
    databases[name].collection(syncCollectionName).createIndex(
      { sequence: 1 },
      { name: "sync_sequence" }
    )
  ));

  await withTransaction(client, async (session) => {
    for (const name of uniqueDatabaseNames) {
      await databases[name].collection(syncCollectionName).updateOne(
        { _id: syncStateId },
        { $setOnInsert: { sequence: 0, updatedAt: new Date().toISOString() } },
        { upsert: true, session }
      );
    }
  });

  async function advanceSyncSequence(session) {
    const updatedAt = new Date().toISOString();
    for (const name of uniqueDatabaseNames) {
      await databases[name].collection(syncCollectionName).updateOne(
        { _id: syncStateId },
        { $inc: { sequence: 1 }, $set: { updatedAt } },
        { session }
      );
    }
  }

  if (seedDemoData) {
    await withTransaction(client, async (session) => {
      const upsertCounts = [];
      const seededAt = new Date().toISOString();
      for (const name of uniqueDatabaseNames) {
        let inserted = 0;
        for (const resource of resources) {
          const result = await collections[name][resource].bulkWrite(
            seedData[resource].map((record) => ({
              updateOne: {
                filter: { _id: record.id },
                update: {
                  $setOnInsert: {
                    _id: record.id,
                    ...record,
                    version: 1,
                    updatedAt: seededAt
                  }
                },
                upsert: true
              }
            })),
            { ordered: true, session }
          );
          inserted += result.upsertedCount;
        }
        upsertCounts.push(inserted);
      }

      if (!upsertCounts.every((count) => count === upsertCounts[0])) {
        throw new Error("Demo fixtures differ between campus databases; refusing to hide the data mismatch.");
      }
      if (upsertCounts[0] > 0) await advanceSyncSequence(session);
    });
  }

  async function getRecords(resource) {
    const collection = collections[localDatabaseName][resource];
    if (!collection) return null;
    const documents = await collection.find({}, {
      readConcern: { level: "majority" }
    }).sort({ id: 1 }).toArray();
    return documents.map(serialize);
  }

  async function getRecord(resource, id) {
    const collection = collections[localDatabaseName][resource];
    if (!collection) return null;
    return serialize(await collection.findOne(
      { _id: id },
      { readConcern: { level: "majority" } }
    ));
  }

  async function countRecords(resource) {
    const collection = collections[localDatabaseName][resource];
    if (!collection) return null;
    return collection.countDocuments({}, { readConcern: { level: "majority" } });
  }

  async function applyRecord(resource, input, expectedVersion) {
    if (!collections[localDatabaseName][resource] || !input ||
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

    const record = {
      _id: id,
      id,
      ...fields,
      version: expectedVersion === null ? 1 : expectedVersion + 1,
      updatedAt: new Date().toISOString()
    };

    try {
      const committedRecord = await withTransaction(client, async (session) => {
        let localResult;
        for (const name of uniqueDatabaseNames) {
          if (expectedVersion === null) {
            await collections[name][resource].insertOne(record, { session });
            if (name === localDatabaseName) localResult = record;
          } else {
            const updated = await collections[name][resource].findOneAndUpdate(
              { _id: id, version: expectedVersion },
              { $set: { ...fields, updatedAt: record.updatedAt }, $inc: { version: 1 } },
              { returnDocument: "after", includeResultMetadata: false, session }
            );
            if (!updated) throw new RecordVersionConflict("Campus record copies do not share the expected version.");
            if (name === localDatabaseName) localResult = updated;
          }
        }
        await advanceSyncSequence(session);
        return localResult;
      });

      return {
        ok: true,
        record: serialize(committedRecord),
        replicatedTo: uniqueDatabaseNames
      };
    } catch (error) {
      if (error instanceof RecordVersionConflict) {
        const current = await getRecord(resource, id);
        if (!current) return { ok: false, status: 404, error: "Record not found." };
        return {
          ok: false,
          status: 409,
          error: "The record is stale or campus databases are not synchronized. Refresh and check database sync status.",
          currentVersion: current.version
        };
      }
      if (error.code === 11000) {
        return { ok: false, status: 409, error: "A record with this ID or unique field already exists." };
      }
      throw error;
    }
  }

  async function getDatabaseStatus() {
    const status = await Promise.all(uniqueDatabaseNames.map(async (name) => {
      try {
        await databases[name].command({ ping: 1 });
        const checkpoint = await databases[name].collection(syncCollectionName).findOne(
          { _id: syncStateId },
          { readConcern: { level: "majority" } }
        );
        return {
          name,
          online: true,
          sequence: Number.isInteger(checkpoint?.sequence) ? checkpoint.sequence : null
        };
      } catch {
        return { name, online: false, sequence: null };
      }
    }));
    const online = status.every((database) => database.online);
    const sequences = status.map((database) => database.sequence);
    const synchronized = online && sequences.every(Number.isInteger) &&
      sequences.every((sequence) => sequence === sequences[0]);
    return {
      online,
      synchronized,
      sequence: synchronized ? sequences[0] : null,
      databases: status
    };
  }

  async function getReplicaStatus() {
    const sampledAt = new Date().toISOString();
    try {
      const status = await localDatabase.admin().command({ replSetGetStatus: 1 });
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
        const hello = await localDatabase.admin().command({ hello: 1 });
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

  return {
    getRecords,
    getRecord,
    countRecords,
    applyRecord,
    getDatabaseStatus,
    getReplicaStatus,
    localDatabaseName
  };
}
