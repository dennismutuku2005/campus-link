import assert from "node:assert/strict";
import test from "node:test";
import { createStore } from "../src/store.mjs";

class MemoryCollection {
  constructor() {
    this.documents = new Map();
  }

  async createIndex() {}

  async bulkWrite(operations) {
    let upsertedCount = 0;
    for (const { updateOne } of operations) {
      if (!this.documents.has(updateOne.filter._id)) {
        this.documents.set(updateOne.filter._id, { ...updateOne.update.$setOnInsert });
        upsertedCount += 1;
      }
    }
    return { upsertedCount };
  }

  find() {
    const collection = this;
    return {
      sort() { return this; },
      async toArray() {
        return [...collection.documents.values()].sort((first, second) => first.id.localeCompare(second.id));
      }
    };
  }

  async findOne(filter) {
    return this.documents.get(filter._id) || null;
  }

  async countDocuments() {
    return this.documents.size;
  }

  async insertOne(document) {
    const duplicateEmail = document.email && [...this.documents.values()]
      .some((existing) => existing.email === document.email);
    if (this.documents.has(document._id) || duplicateEmail) {
      throw Object.assign(new Error("Duplicate key"), { code: 11000 });
    }
    this.documents.set(document._id, { ...document });
  }

  async findOneAndUpdate(filter, update) {
    const document = this.documents.get(filter._id);
    if (!document || document.version !== filter.version) return null;
    const updated = {
      ...document,
      ...update.$set,
      version: document.version + update.$inc.version
    };
    this.documents.set(filter._id, updated);
    return updated;
  }

  async updateOne(filter, update, { upsert = false } = {}) {
    let document = this.documents.get(filter._id);
    if (!document && upsert) {
      document = { _id: filter._id, ...update.$setOnInsert };
    }
    if (!document) return { matchedCount: 0 };
    if (update.$inc) {
      for (const [field, value] of Object.entries(update.$inc)) {
        document[field] = (document[field] || 0) + value;
      }
    }
    if (update.$set) Object.assign(document, update.$set);
    this.documents.set(filter._id, document);
    return { matchedCount: 1 };
  }
}

function createMemoryClient() {
  const collections = new Map();
  const client = {
    collection(name) {
      if (!collections.has(name)) collections.set(name, new MemoryCollection());
      return collections.get(name);
    }
  };
  client.db = (name) => ({
    collection(collectionName) {
      const key = `${name}.${collectionName}`;
      if (!collections.has(key)) collections.set(key, new MemoryCollection());
      return collections.get(key);
    },
    async command() {
      return { ok: 1 };
    }
  });
  client.startSession = () => ({
    async withTransaction(operation) {
      const snapshots = new Map([...collections].map(([name, collection]) => [
        name,
        new Map([...collection.documents].map(([id, document]) => [id, { ...document }]))
      ]));
      try {
        return await operation(this);
      } catch (error) {
        for (const [name, documents] of snapshots) {
          collections.get(name).documents = documents;
        }
        throw error;
      }
    },
    async endSession() {}
  });
  return client;
}

test("Mongo store seeds demo fixtures idempotently and lists them with public IDs", async () => {
  const client = createMemoryClient();
  const storeOptions = {
    databaseNames: ["campus_a", "campus_b", "campus_c"],
    localDatabaseName: "campus_a",
    seedDemoData: true
  };
  const store = await createStore(client, storeOptions);

  const students = await store.getRecords("students");
  assert.equal(students.length, 6);
  assert.equal(students[0].id, "STU-24001");
  assert.equal(Object.hasOwn(students[0], "_id"), false);
  assert.equal(await store.countRecords("students"), 6);
  assert.equal((await store.getDatabaseStatus()).synchronized, true);

  const campusBStore = await createStore(client, { ...storeOptions, localDatabaseName: "campus_b" });
  assert.deepEqual(await campusBStore.getRecords("students"), students);
});

test("Mongo store applies an atomic version update and rejects a stale version", async () => {
  const client = createMemoryClient();
  const databaseNames = ["campus_a", "campus_b", "campus_c"];
  const store = await createStore(client, {
    databaseNames,
    localDatabaseName: "campus_a",
    seedDemoData: true
  });
  const before = (await store.getRecords("students")).find((record) => record.id === "STU-24001");

  const accepted = await store.applyRecord("students", {
    id: before.id,
    name: "First update"
  }, before.version);
  const conflict = await store.applyRecord("students", {
    id: before.id,
    name: "Stale update"
  }, before.version);

  assert.equal(accepted.ok, true);
  assert.equal(accepted.record.version, before.version + 1);
  assert.equal(conflict.status, 409);
  assert.equal(conflict.currentVersion, before.version + 1);
  assert.equal((await store.getRecord("students", before.id)).name, "First update");
  for (const localDatabaseName of databaseNames) {
    const campusStore = await createStore(client, { databaseNames, localDatabaseName });
    assert.equal((await campusStore.getRecord("students", before.id)).name, "First update");
    assert.equal((await campusStore.getDatabaseStatus()).synchronized, true);
  }
});

test("Mongo store rejects duplicate creates and ignores protected client fields", async () => {
  const store = await createStore(createMemoryClient(), {
    databaseNames: ["campus_a", "campus_b", "campus_c"],
    localDatabaseName: "campus_a",
    seedDemoData: true
  });
  const duplicate = await store.applyRecord("students", {
    id: "STU-24001",
    name: "Duplicate"
  }, null);
  const record = await store.applyRecord("courses", {
    id: "CSC999",
    name: "Safe fields",
    department: "Computing",
    credits: 3,
    campus: "Campus A",
    version: 99,
    updatedAt: "client-controlled"
  }, null);

  assert.equal(duplicate.status, 409);
  assert.equal(record.record.version, 1);
  assert.notEqual(record.record.updatedAt, "client-controlled");
  assert.equal((await store.getRecord("courses", "CSC999")).version, 1);
});

test("Mongo store returns not-found for an update to a missing record", async () => {
  const store = await createStore(createMemoryClient(), {
    databaseNames: ["campus_a", "campus_b", "campus_c"],
    localDatabaseName: "campus_a"
  });
  const result = await store.applyRecord("students", { id: "missing", name: "Unknown" }, 1);
  assert.equal(result.status, 404);
});

test("Mongo store reports a mismatch between campus synchronization sequences", async () => {
  const client = createMemoryClient();
  const databaseNames = ["campus_a", "campus_b", "campus_c"];
  const store = await createStore(client, {
    databaseNames,
    localDatabaseName: "campus_a"
  });
  await client.db("campus_b").collection("_campus_sync").updateOne(
    { _id: "global" },
    { $inc: { sequence: 1 } }
  );

  const status = await store.getDatabaseStatus();
  assert.equal(status.online, true);
  assert.equal(status.synchronized, false);
  assert.equal(status.sequence, null);
});

test("Mongo store rolls back earlier database writes when a campus copy rejects a duplicate", async () => {
  const client = createMemoryClient();
  const databaseNames = ["campus_a", "campus_b", "campus_c"];
  const store = await createStore(client, {
    databaseNames,
    localDatabaseName: "campus_a"
  });
  await client.db("campus_c").collection("students").insertOne({
    _id: "existing",
    id: "existing",
    email: "already-used@university.edu",
    version: 1
  });

  const result = await store.applyRecord("students", {
    id: "new-student",
    name: "New Student",
    email: "already-used@university.edu"
  }, null);

  assert.equal(result.status, 409);
  for (const databaseName of databaseNames) {
    const campusStore = await createStore(client, { databaseNames, localDatabaseName: databaseName });
    assert.equal(await campusStore.getRecord("students", "new-student"), null);
    assert.equal((await campusStore.getDatabaseStatus()).sequence, 0);
  }
});
