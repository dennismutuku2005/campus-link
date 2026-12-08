import assert from "node:assert/strict";
import test from "node:test";
import { createStore } from "../src/store.mjs";

function matches(document, filter) {
  return Object.entries(filter).every(([key, expected]) => {
    if (expected && typeof expected === "object" && "$ne" in expected) {
      if (key === "pendingTargets" && Array.isArray(document.pendingTargets) && Array.isArray(expected.$ne)) {
        return JSON.stringify(document.pendingTargets) !== JSON.stringify(expected.$ne);
      }
      return document[key] !== expected.$ne;
    }
    if (key === "pendingTargets" && typeof expected === "string") {
      return document.pendingTargets?.includes(expected);
    }
    return document[key] === expected;
  });
}

class MemoryCollection {
  constructor(name) {
    this.name = name;
    this.documents = new Map();
  }

  async createIndex() {}

  find(filter = {}) {
    const collection = this;
    return {
      sort(specification) { this.specification = specification; return this; },
      limit(value) { this.maximum = value; return this; },
      async toArray() {
        let documents = [...collection.documents.values()].filter((document) => matches(document, filter));
        if (this.specification) {
          const [field, direction] = Object.entries(this.specification)[0];
          documents.sort((first, second) => String(first[field]).localeCompare(String(second[field])) * direction);
        }
        return documents.slice(0, this.maximum).map((document) => structuredClone(document));
      }
    };
  }

  async findOne(filter) {
    const document = [...this.documents.values()].find((candidate) => matches(candidate, filter));
    return document ? structuredClone(document) : null;
  }

  async countDocuments(filter = {}) {
    return [...this.documents.values()].filter((document) => matches(document, filter)).length;
  }

  assertUnique(document, exceptId) {
    if (!["students", "lecturers"].includes(this.name) || !document.email) return;
    const duplicate = [...this.documents.values()].some((existing) =>
      existing._id !== exceptId && existing.email === document.email
    );
    if (duplicate) throw Object.assign(new Error("Duplicate email"), { code: 11000 });
  }

  async insertOne(document) {
    if (this.documents.has(document._id)) throw Object.assign(new Error("Duplicate ID"), { code: 11000 });
    this.assertUnique(document);
    this.documents.set(document._id, structuredClone(document));
    return { insertedId: document._id };
  }

  async replaceOne(filter, replacement) {
    const existing = [...this.documents.values()].find((document) => matches(document, filter));
    if (!existing) return { matchedCount: 0 };
    this.assertUnique(replacement, existing._id);
    this.documents.set(existing._id, structuredClone(replacement));
    return { matchedCount: 1 };
  }

  async updateOne(filter, update, { upsert = false } = {}) {
    const existing = [...this.documents.values()].find((document) => matches(document, filter));
    if (!existing) {
      if (!upsert) return { matchedCount: 0 };
      const document = { _id: filter._id, ...(update.$setOnInsert || {}) };
      Object.assign(document, update.$set || {});
      this.documents.set(document._id, document);
      return { matchedCount: 0, upsertedCount: 1 };
    }
    if (update.$set) Object.assign(existing, structuredClone(update.$set));
    if (update.$pull) {
      for (const [field, value] of Object.entries(update.$pull)) {
        existing[field] = (existing[field] || []).filter((item) => item !== value);
      }
    }
    this.documents.set(existing._id, existing);
    return { matchedCount: 1 };
  }
}

function createMemoryClient() {
  const databases = new Map();
  return {
    db(name) {
      if (!databases.has(name)) databases.set(name, new Map());
      const collections = databases.get(name);
      return {
        collection(collectionName) {
          if (!collections.has(collectionName)) {
            collections.set(collectionName, new MemoryCollection(collectionName));
          }
          return collections.get(collectionName);
        },
        async command() { return { ok: 1 }; }
      };
    },
    startSession() {
      return {
        async withTransaction(operation) {
          const snapshot = new Map([...databases].map(([name, collections]) => [
            name,
            new Map([...collections].map(([collectionName, collection]) => [
              collectionName,
              new Map([...collection.documents].map(([id, document]) => [id, structuredClone(document)]))
            ]))
          ]));
          try {
            return await operation(this);
          } catch (error) {
            for (const [name, collections] of snapshot) {
              const current = databases.get(name);
              for (const [collectionName, documents] of collections) {
                current.get(collectionName).documents = documents;
              }
            }
            throw error;
          }
        },
        async endSession() {}
      };
    }
  };
}

const siteIds = ["campus-a", "campus-b", "campus-c"];

function storeFor(client, siteId, seedDemoData = false) {
  return createStore(client, {
    localDatabaseName: `db_${siteId}`,
    siteId,
    siteName: siteId,
    siteIds,
    seedDemoData
  });
}

test("campus store seeds local fixtures and enqueues replication events idempotently", async () => {
  const client = createMemoryClient();
  const first = await storeFor(client, "campus-a", true);
  const students = await first.getRecords("students");
  assert.equal(students.length, 6);
  assert.equal(students[0].id, "STU-24001");
  assert.equal(Object.hasOwn(students[0], "_id"), false);
  assert.equal(Object.hasOwn(students[0], "_versionVector"), false);
  assert.equal(await first.countRecords("students"), 6);
  assert.equal((await first.listPendingEvents(200)).length, 18);

  await storeFor(client, "campus-a", true);
  assert.equal((await first.getRecords("students")).length, 6);
  assert.equal((await first.listPendingEvents(200)).length, 18);
  const campusB = await storeFor(client, "campus-b");
  assert.equal((await campusB.getRecords("students")).length, 0);
});

test("local commits queue durable events, apply idempotently, and clear after acknowledgement", async () => {
  const client = createMemoryClient();
  const source = await storeFor(client, "campus-a");
  const target = await storeFor(client, "campus-b");
  const created = await source.applyRecord("students", {
    id: "STU-1",
    name: "Student One",
    email: "student.one@example.edu",
    campus: "Campus A"
  }, null);
  assert.equal(created.ok, true);
  assert.equal(created.replicationStatus, "pending");
  assert.equal(await target.getRecord("students", "STU-1"), null);

  const [event] = await source.listPendingEvents();
  assert.equal(event.eventId, created.eventId);
  assert.deepEqual(event.pendingTargets, ["campus-b", "campus-c"]);
  const delivered = await target.applyReplicatedEvent(event);
  const retry = await target.applyReplicatedEvent(event);
  assert.equal(delivered.duplicate, false);
  assert.equal(retry.duplicate, true);
  assert.equal((await target.getRecord("students", "STU-1")).name, "Student One");

  assert.equal((await source.acknowledgeDelivery(event.eventId, "campus-b")).ok, true);
  assert.equal((await source.getReplicationStatus()).pendingByCampus["campus-b"], 0);
  assert.equal((await source.getReplicationStatus()).pendingByCampus["campus-c"], 1);
});

test("concurrent campus updates merge independent fields and resolve same-field ties deterministically", async () => {
  const client = createMemoryClient();
  const campusA = await storeFor(client, "campus-a");
  const campusB = await storeFor(client, "campus-b");
  const created = await campusA.applyRecord("students", {
    id: "STU-CONCURRENT",
    name: "Original Name",
    email: "concurrent@example.edu",
    program: "Initial Program",
    campus: "Campus A"
  }, null);
  const [creationEvent] = await campusA.listPendingEvents();
  await campusB.applyReplicatedEvent(creationEvent);
  await campusA.acknowledgeDelivery(creationEvent.eventId, "campus-b");

  const [recordA, recordB] = await Promise.all([
    campusA.getRecord("students", created.record.id),
    campusB.getRecord("students", created.record.id)
  ]);
  const updateA = await campusA.applyRecord("students", { id: recordA.id, name: "Updated Name" }, recordA.version);
  const updateB = await campusB.applyRecord("students", { id: recordB.id, program: "Updated Program" }, recordB.version);
  const eventA = (await campusA.listPendingEvents()).find((event) => event.record.name === "Updated Name");
  const eventB = (await campusB.listPendingEvents()).find((event) => event.record.program === "Updated Program");
  await campusA.applyReplicatedEvent(eventB);
  await campusB.applyReplicatedEvent(eventA);

  let finalA = await campusA.getRecord("students", recordA.id);
  let finalB = await campusB.getRecord("students", recordA.id);
  assert.equal(finalA.name, "Updated Name");
  assert.equal(finalA.program, "Updated Program");
  assert.deepEqual(finalA, finalB);
  assert.equal(finalA.version, 3);

  const [currentA, currentB] = await Promise.all([
    campusA.getRecord("students", recordA.id),
    campusB.getRecord("students", recordB.id)
  ]);
  await campusA.applyRecord("students", { id: currentA.id, name: "Campus A value" }, currentA.version);
  await campusB.applyRecord("students", { id: currentB.id, name: "Campus B value" }, currentB.version);
  const [sameFieldA, sameFieldB] = await Promise.all([
    campusA.listPendingEvents(10),
    campusB.listPendingEvents(10)
  ]);
  const latestA = sameFieldA.find((event) => event.record.name === "Campus A value");
  const latestB = sameFieldB.find((event) => event.record.name === "Campus B value");
  await campusA.applyReplicatedEvent(latestB);
  await campusB.applyReplicatedEvent(latestA);
  finalA = await campusA.getRecord("students", recordA.id);
  finalB = await campusB.getRecord("students", recordA.id);
  assert.equal(finalA.name, "Campus B value");
  assert.deepEqual(finalA, finalB);
});

test("local optimistic versions reject stale writes and missing records", async () => {
  const store = await storeFor(createMemoryClient(), "campus-a");
  const created = await store.applyRecord("courses", {
    id: "CSC999",
    name: "Safe fields",
    department: "Computing",
    credits: 3,
    campus: "Campus A",
    version: 99,
    updatedAt: "client-controlled"
  }, null);
  await store.applyRecord("courses", { id: "CSC999", name: "Current" }, created.record.version);
  const stale = await store.applyRecord("courses", { id: "CSC999", name: "Stale" }, created.record.version);
  const missing = await store.applyRecord("courses", { id: "missing", name: "Unknown" }, 1);

  assert.equal(created.record.version, 1);
  assert.notEqual(created.record.updatedAt, "client-controlled");
  assert.equal(stale.status, 409);
  assert.equal(missing.status, 404);
});

test("all four resource types support create, read, update, and replicated soft delete", async () => {
  const client = createMemoryClient();
  const source = await storeFor(client, "campus-a");
  const target = await storeFor(client, "campus-b");
  const fixtures = {
    students: {
      id: "STU-CRUD",
      fields: { name: "Student", email: "crud.student@example.edu", program: "Computing", campus: "Campus A", year: 2 },
      update: { program: "Data Science" },
      updatedField: "program"
    },
    courses: {
      id: "COURSE-CRUD",
      fields: { name: "Distributed Systems", department: "Computing", credits: 3, campus: "Campus A" },
      update: { credits: 4 },
      updatedField: "credits"
    },
    lecturers: {
      id: "LEC-CRUD",
      fields: { name: "Lecturer", email: "crud.lecturer@example.edu", department: "Computing", campus: "Campus A" },
      update: { department: "Science" },
      updatedField: "department"
    },
    results: {
      id: "RESULT-CRUD",
      fields: { studentId: "STU-CRUD", courseId: "COURSE-CRUD", grade: "B", semester: "2026-S1", campus: "Campus A" },
      update: { grade: "A" },
      updatedField: "grade"
    }
  };

  for (const [resource, fixture] of Object.entries(fixtures)) {
    const created = await source.applyRecord(resource, { id: fixture.id, ...fixture.fields }, null);
    assert.equal(created.ok, true, `${resource} should be created`);
    const creationEvent = (await source.listPendingEvents(100)).find((event) => event.eventId === created.eventId);
    await target.applyReplicatedEvent(creationEvent);
    assert.equal((await target.getRecord(resource, fixture.id)).id, fixture.id);
    await source.acknowledgeDelivery(created.eventId, "campus-b");

    const updated = await source.applyRecord(
      resource,
      { id: fixture.id, ...fixture.update },
      created.record.version
    );
    assert.equal(updated.ok, true, `${resource} should be updated`);
    const updateEvent = (await source.listPendingEvents(100)).find((event) => event.eventId === updated.eventId);
    await target.applyReplicatedEvent(updateEvent);
    assert.equal((await target.getRecord(resource, fixture.id))[fixture.updatedField], fixture.update[fixture.updatedField]);
    await source.acknowledgeDelivery(updated.eventId, "campus-b");

    const staleDelete = await source.deleteRecord(resource, fixture.id, created.record.version);
    assert.equal(staleDelete.status, 409);
    assert.equal((await source.getRecord(resource, fixture.id)).version, updated.record.version);

    const deleted = await source.deleteRecord(resource, fixture.id, updated.record.version);
    assert.equal(deleted.ok, true, `${resource} should be soft-deleted`);
    const deletionEvent = (await source.listPendingEvents(100)).find((event) => event.eventId === deleted.eventId);
    await target.applyReplicatedEvent(deletionEvent);
    await source.acknowledgeDelivery(deleted.eventId, "campus-b");

    assert.equal(await source.getRecord(resource, fixture.id), null);
    assert.equal(await target.getRecord(resource, fixture.id), null);
    assert.equal(await source.countRecords(resource), 0);
    assert.deepEqual(await source.getRecords(resource), []);
    assert.equal((await source.deleteRecord(resource, fixture.id, deleted.record.version)).status, 404);
    assert.equal((await source.applyRecord(resource, { id: fixture.id, ...fixture.fields }, null)).status, 409);
  }
});

test("a delayed older event cannot resurrect a replicated tombstone", async () => {
  const client = createMemoryClient();
  const source = await storeFor(client, "campus-a");
  const target = await storeFor(client, "campus-b");
  const created = await source.applyRecord("students", {
    id: "STU-TOMBSTONE",
    name: "Tombstoned Student",
    email: "tombstone@example.edu",
    campus: "Campus A"
  }, null);
  const updated = await source.applyRecord("students", {
    id: "STU-TOMBSTONE",
    name: "Updated Before Delete"
  }, created.record.version);
  const deleted = await source.deleteRecord("students", "STU-TOMBSTONE", updated.record.version);
  const events = await source.listPendingEvents(10);
  const creationEvent = events.find((event) => event.eventId === created.eventId);
  const updateEvent = events.find((event) => event.eventId === updated.eventId);
  const deletionEvent = events.find((event) => event.eventId === deleted.eventId);

  await target.applyReplicatedEvent(deletionEvent);
  await target.applyReplicatedEvent(updateEvent);
  await target.applyReplicatedEvent(creationEvent);

  assert.equal(await target.getRecord("students", "STU-TOMBSTONE"), null);
  assert.equal(await target.countRecords("students"), 0);
});

test("replication rejects conflicting unique email values without acknowledging the event", async () => {
  const client = createMemoryClient();
  const source = await storeFor(client, "campus-a");
  const target = await storeFor(client, "campus-b");
  await target.applyRecord("students", {
    id: "STU-EXISTING",
    name: "Existing Student",
    email: "shared@example.edu",
    campus: "Campus B"
  }, null);
  const incoming = await source.applyRecord("students", {
    id: "STU-DUPLICATE-EMAIL",
    name: "Conflicting Student",
    email: "shared@example.edu",
    campus: "Campus A"
  }, null);
  const [event] = await source.listPendingEvents();

  const result = await target.applyReplicatedEvent(event);
  assert.equal(result.status, 409);
  assert.equal(await target.getRecord("students", "STU-DUPLICATE-EMAIL"), null);
  assert.equal((await source.listPendingEvents()).length, 1);
  assert.equal(incoming.ok, true);
});
