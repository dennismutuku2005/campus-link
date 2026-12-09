import assert from "node:assert/strict";
import express from "express";
import test from "node:test";
import { createCampusRouter } from "../src/routes/campus.js";
import { createGatewayRouter } from "../src/routes/gateway.js";

async function listen(app) {
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve, reject) => {
    server.once("listening", resolve);
    server.once("error", reject);
  });
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    close: () => new Promise((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
    })
  };
}

function createGatewayApp(overrides = {}) {
  const calls = [];
  const app = express();
  app.use(express.json({ limit: "1mb" }));
  app.use("/", createGatewayRouter({
    authenticator: {
      getUser: (request) => {
        if (request.headers.cookie === "session=admin") return { role: "admin", email: "admin@test" };
        if (request.headers.cookie === "session=registrar") return { role: "registrar", email: "registrar@test" };
        return null;
      }
    },
    coordinatorStore: {
      getReplicaStatus: async () => ({ available: true }),
      getDatabaseStatus: async () => ({ online: true })
    },
    campusNodes: [],
    dispatchToCampus: async (path, options) => {
      calls.push({ path, options });
      if (options?.method === "POST") {
        return { status: 201, body: { ok: true, record: { id: JSON.parse(options.body).id } } };
      }
      return { status: 200, body: { records: [] } };
    },
    nodeHealth: async () => ({ online: true }),
    role: "gateway",
    ...overrides
  }));
  return { app, calls };
}

test("Express gateway protects APIs and enforces role permissions", async (t) => {
  const { app, calls } = createGatewayApp();
  const service = await listen(app);
  t.after(service.close);

  const unauthenticated = await fetch(`${service.url}/api/students`);
  assert.equal(unauthenticated.status, 401);

  const forbidden = await fetch(`${service.url}/api/results`, {
    method: "POST",
    headers: {
      cookie: "session=registrar",
      "content-type": "application/json"
    },
    body: JSON.stringify({
      studentId: "STU-1",
      courseId: "CSC101",
      grade: "A",
      semester: "2026-S1",
      campus: "Campus A"
    })
  });
  assert.equal(forbidden.status, 403);
  assert.equal(calls.length, 0);

  const created = await fetch(`${service.url}/api/students`, {
    method: "POST",
    headers: {
      cookie: "session=admin",
      "content-type": "application/json"
    },
    body: JSON.stringify({
      name: "Test Student",
      email: "TEST@EXAMPLE.EDU",
      program: "Computing",
      campus: "Campus A",
      year: 2
    })
  });
  assert.equal(created.status, 201);
  const result = await created.json();
  assert.equal(result.acknowledged, true);
  assert.match(result.record.id, /^[0-9a-f-]{36}$/);
  assert.equal(calls[0].path, "/internal/records/students");
  assert.equal(JSON.parse(calls[0].options.body).email, "test@example.edu");
});

test("Express campus API keeps health public and requires its internal bearer key", async (t) => {
  const store = {
    localDatabaseName: "campuslink_test",
    getDatabaseStatus: async () => ({ online: true }),
    getReplicationStatus: async () => ({ pendingEvents: 0 }),
    getRecords: async () => [{ id: "STU-1" }]
  };
  const app = express();
  app.use(express.json({ limit: "1mb" }));
  app.use("/internal", createCampusRouter({
    store,
    internalApiKey: "test-internal-key-with-at-least-thirty-two-characters",
    role: "campus",
    site: "Campus A"
  }));
  const service = await listen(app);
  t.after(service.close);

  const health = await fetch(`${service.url}/internal/health`);
  assert.equal(health.status, 200);

  const denied = await fetch(`${service.url}/internal/records/students`);
  assert.equal(denied.status, 401);

  const records = await fetch(`${service.url}/internal/records/students`, {
    headers: { authorization: "Bearer test-internal-key-with-at-least-thirty-two-characters" }
  });
  assert.equal(records.status, 200);
  assert.deepEqual((await records.json()).records, [{ id: "STU-1" }]);
});
