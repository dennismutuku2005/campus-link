import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const backendDirectory = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const internalKey = "integration-test-internal-key-with-more-than-thirty-two-characters";
const mongoUri = process.env.MONGO_TEST_URI;
const testDatabasePrefix = process.env.MONGO_TEST_DB_NAME || "campuslink_integration_test";
const campusDatabases = {
  a: `${testDatabasePrefix}_campus_a`,
  b: `${testDatabasePrefix}_campus_b`,
  c: `${testDatabasePrefix}_campus_c`
};

async function unusedPort() {
  const server = createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  return port;
}

function startServer(environment) {
  const child = spawn(process.execPath, ["src/server.mjs"], {
    cwd: backendDirectory,
    env: { ...process.env, ...environment },
    stdio: ["ignore", "pipe", "pipe"]
  });
  child.output = "";
  child.stdout.on("data", (chunk) => { child.output += chunk.toString(); });
  child.stderr.on("data", (chunk) => { child.output += chunk.toString(); });
  return child;
}

async function waitFor(getValue, predicate, processes) {
  const deadline = Date.now() + 30000;
  let lastValue = "no response";
  while (Date.now() < deadline) {
    if (processes.some((child) => child.exitCode !== null)) {
      throw new Error(`A server exited before becoming ready.\n${processes.map((child) => child.output).join("\n")}`);
    }
    try {
      const value = await getValue();
      lastValue = JSON.stringify(value);
      if (predicate(value)) return value;
    } catch { }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`Timed out waiting for distributed servers. Last health: ${lastValue}\n${processes.map((child) => child.output).join("\n")}`);
}

test("middleware authenticates users and asynchronously replicates campus-local writes", {
  skip: !mongoUri && "Set MONGO_TEST_URI to run the Atlas integration test."
}, async () => {
  const ports = await Promise.all([unusedPort(), unusedPort(), unusedPort(), unusedPort()]);
  const [portA, portB, portC, gatewayPort] = ports;
  const nodeNames = ["campus-a", "campus-b", "campus-c"];
  const nodePorts = [portA, portB, portC];
  const nodesConfig = nodeNames.map((name, index) => `${name}=http://127.0.0.1:${nodePorts[index]}`).join(",");
  const children = [];
  const gatewayEnvironment = {
    ROLE: "gateway",
    PORT: String(gatewayPort),
    MONGO_URI: mongoUri,
    MONGO_DB_MIDDLEWARE: `${testDatabasePrefix}_middleware`,
    MONGO_DB_CAMPUS_A: campusDatabases.a,
    MONGO_DB_CAMPUS_B: campusDatabases.b,
    MONGO_DB_CAMPUS_C: campusDatabases.c,
    SESSION_SECRET: "integration-test-session-secret-with-more-than-thirty-two-characters",
    INTERNAL_API_KEY: internalKey,
    SIS_ADMIN_EMAIL: "admin@test.university",
    SIS_ADMIN_PASSWORD: "admin-test-password",
    SIS_REGISTRAR_EMAIL: "registrar@test.university",
    SIS_REGISTRAR_PASSWORD: "registrar-test-password",
    SIS_EXAMS_EMAIL: "exams@test.university",
    SIS_EXAMS_PASSWORD: "exams-test-password",
    CAMPUS_NODES: nodesConfig
  };
  const nodeEnvironment = nodeNames.map((name, index) => ({
    ROLE: "campus",
    SITE_NAME: name,
    PORT: String(nodePorts[index]),
    MONGO_URI: mongoUri,
    MONGO_DB_NAME: campusDatabases[["a", "b", "c"][index]],
    MONGO_DB_CAMPUS_A: campusDatabases.a,
    MONGO_DB_CAMPUS_B: campusDatabases.b,
    MONGO_DB_CAMPUS_C: campusDatabases.c,
    INTERNAL_API_KEY: internalKey
  }));
  const gatewayUrl = `http://127.0.0.1:${gatewayPort}`;

  try {
    nodeEnvironment.forEach((environment) => children.push(startServer(environment)));
    children.push(startServer(gatewayEnvironment));
    await waitFor(
      async () => (await fetch(`${gatewayUrl}/health`)).json(),
      (health) => health.nodes?.length === 3 && health.nodes.every((node) => node.online),
      children
    );

    const unauthenticated = await fetch(`${gatewayUrl}/api/students`);
    assert.equal(unauthenticated.status, 401);

    const failedLogin = await fetch(`${gatewayUrl}/auth/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "admin@test.university", password: "incorrect-password" })
    });
    assert.equal(failedLogin.status, 401);

    const registrarLogin = await fetch(`${gatewayUrl}/auth/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "registrar@test.university", password: "registrar-test-password" })
    });
    assert.equal(registrarLogin.status, 200);
    const registrarCookie = registrarLogin.headers.get("set-cookie").split(";")[0];
    const registrarHeaders = { cookie: registrarCookie, "content-type": "application/json" };
    const registrarRead = await fetch(`${gatewayUrl}/api/students`, { headers: registrarHeaders });
    const registrarUpdate = await fetch(`${gatewayUrl}/api/results/RES-001`, {
      method: "PUT",
      headers: registrarHeaders,
      body: JSON.stringify({ grade: "A+", expectedVersion: 1 })
    });
    assert.equal(registrarRead.status, 200);
    assert.equal(registrarUpdate.status, 403);

    const adminLogin = await fetch(`${gatewayUrl}/auth/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "admin@test.university", password: "admin-test-password" })
    });
    assert.equal(adminLogin.status, 200);
    const adminCookie = adminLogin.headers.get("set-cookie").split(";")[0];
    assert.match(adminLogin.headers.get("set-cookie"), /HttpOnly/);
    assert.match(adminLogin.headers.get("set-cookie"), /SameSite=Lax/);
    const headers = { cookie: adminCookie, "content-type": "application/json" };

    const testId = `TEST-${Date.now()}`;
    const createResponse = await fetch(`${gatewayUrl}/api/students`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        id: testId,
        name: "Distributed Test Student",
        email: `${testId.toLowerCase()}@example.test`,
        program: "Computer Science",
        campus: "Campus A",
        year: 2
      })
    });
    assert.equal(createResponse.status, 201);
    const created = await createResponse.json();
    assert.equal(created.acknowledged, true);
    assert.equal(created.writeConcern, "majority-local");
    const original = created.record;
    await waitFor(
      async () => (await fetch(`${gatewayUrl}/health`)).json(),
      (health) => health.replicationStatus?.pendingEvents === 0,
      children
    );
    for (const port of nodePorts) {
      const replicaResponse = await fetch(`http://127.0.0.1:${port}/internal/records/students/${original.id}`, {
        headers: { authorization: `Bearer ${internalKey}` }
      });
      assert.equal(replicaResponse.status, 200);
      assert.equal((await replicaResponse.json()).record.email, original.email);
    }

    const initialResponse = await fetch(`${gatewayUrl}/api/students`, { headers });
    const initial = await initialResponse.json();
    assert.equal(initialResponse.status, 200);
    assert.ok(initial.records.some((record) => record.id === original.id));
    const firstWrite = await fetch(`${gatewayUrl}/api/students/${original.id}`, {
      method: "PUT",
      headers,
      body: JSON.stringify({ name: "Version Two", expectedVersion: original.version })
    });
    assert.equal(firstWrite.status, 200);
    assert.equal((await firstWrite.json()).writeConcern, "majority-local");
    await waitFor(
      async () => (await fetch(`${gatewayUrl}/health`)).json(),
      (health) => health.replicationStatus?.pendingEvents === 0,
      children
    );

    const concurrentWrites = await Promise.all(["Concurrent A", "Concurrent B"].map((name) =>
      fetch(`${gatewayUrl}/api/students/${original.id}`, {
        method: "PUT",
        headers,
        body: JSON.stringify({ name, expectedVersion: 2 })
      })
    ));
    assert.ok(concurrentWrites.every((response) => [200, 409].includes(response.status)));
    assert.ok(concurrentWrites.some((response) => response.status === 200));
    await waitFor(
      async () => (await fetch(`${gatewayUrl}/health`)).json(),
      (health) => health.replicationStatus?.pendingEvents === 0,
      children
    );
    const convergedRecords = await Promise.all(nodePorts.map(async (port) => {
      const response = await fetch(`http://127.0.0.1:${port}/internal/records/students/${original.id}`, {
        headers: { authorization: `Bearer ${internalKey}` }
      });
      return (await response.json()).record;
    }));
    assert.deepEqual(convergedRecords[0], convergedRecords[1]);
    assert.deepEqual(convergedRecords[1], convergedRecords[2]);

    children[2].kill();
    await new Promise((resolve) => children[2].once("exit", resolve));
    const degradedHealth = await waitFor(
      async () => (await fetch(`${gatewayUrl}/health`)).json(),
      (health) => health.nodes?.filter((node) => node.online).length === 2,
      children.filter((_, index) => index !== 2)
    );
    assert.equal(degradedHealth.nodes.find((node) => node.name === "campus-c").online, false);

    const latestBeforeOutageWrite = (await (await fetch(`${gatewayUrl}/api/students/${original.id}`, { headers })).json()).record;
    const degradedWrite = await fetch(`${gatewayUrl}/api/students/${original.id}`, {
      method: "PUT",
      headers,
      body: JSON.stringify({ name: "Committed with two campuses", expectedVersion: latestBeforeOutageWrite.version })
    });
    assert.equal(degradedWrite.status, 200);
    assert.equal((await degradedWrite.json()).writeConcern, "majority-local");
    await waitFor(
      async () => (await fetch(`${gatewayUrl}/health`)).json(),
      (health) => health.replicationStatus?.pendingEvents > 0,
      children.filter((_, index) => index !== 2)
    );

    children[2] = startServer(nodeEnvironment[2]);
    await waitFor(
      async () => (await fetch(`${gatewayUrl}/health`)).json(),
      (health) => health.nodes?.every((node) => node.online) &&
        health.replicationStatus?.pendingEvents === 0,
      children
    );
    const campusRecords = await Promise.all(nodePorts.map(async (port) => {
      const campusRead = await fetch(`http://127.0.0.1:${port}/internal/records/students/${original.id}`, {
      headers: { authorization: `Bearer ${internalKey}` }
      });
      return (await campusRead.json()).record;
    }));
    assert.deepEqual(campusRecords[0], campusRecords[1]);
    assert.deepEqual(campusRecords[1], campusRecords[2]);

    const deleteResponse = await fetch(`${gatewayUrl}/api/students/${original.id}`, {
      method: "DELETE",
      headers,
      body: JSON.stringify({ expectedVersion: campusRecords[0].version })
    });
    assert.equal(deleteResponse.status, 200);
    assert.equal((await deleteResponse.json()).record.deleted, true);
    await waitFor(
      async () => (await fetch(`${gatewayUrl}/health`)).json(),
      (health) => health.replicationStatus?.pendingEvents === 0,
      children
    );
    for (const port of nodePorts) {
      const deletedRead = await fetch(`http://127.0.0.1:${port}/internal/records/students/${original.id}`, {
        headers: { authorization: `Bearer ${internalKey}` }
      });
      assert.equal(deletedRead.status, 404);
    }

    const signOut = await fetch(`${gatewayUrl}/auth/logout`, { method: "POST", headers });
    assert.equal(signOut.status, 200);
    const expiredSession = await fetch(`${gatewayUrl}/auth/me`, { headers });
    assert.equal(expiredSession.status, 401);
  } finally {
    for (const child of children) {
      if (child.exitCode === null) child.kill();
    }
    await Promise.all(children.map((child) => child.exitCode === null
      ? new Promise((resolve) => child.once("exit", resolve))
      : Promise.resolve()));
  }
});
