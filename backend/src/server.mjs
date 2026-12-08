import { createServer } from "node:http";
import { randomUUID, timingSafeEqual } from "node:crypto";
import { MongoClient } from "mongodb";
import { createStore } from "./store.mjs";
import { createCoordinatorStore } from "./coordinator.mjs";
import { resources, resourceFields } from "./seed.mjs";
import { canWrite, createAuthenticator } from "./auth.mjs";

const port = Number(process.env.PORT || 8080);
const role = process.env.ROLE || "gateway";
if (role !== "campus" && role !== "gateway") {
  throw new Error("ROLE must be campus or gateway.");
}
const site = process.env.SITE_NAME || "Campus A";
const mongoUri = process.env.MONGO_URI;
if (!mongoUri || !mongoUri.startsWith("mongodb+srv://")) {
  throw new Error("Set MONGO_URI to a MongoDB Atlas mongodb+srv connection string.");
}
const campusDefinitions = (process.env.CAMPUS_NODES ||
  "campus-a=http://127.0.0.1:5001,campus-b=http://127.0.0.1:5002,campus-c=http://127.0.0.1:5003")
  .split(",").map((node) => node.trim()).filter(Boolean);
const campusNodes = campusDefinitions.map((definition) => {
  const separator = definition.indexOf("=");
  const name = separator === -1 ? definition : definition.slice(0, separator);
  const url = separator === -1 ? `http://${name}:8080` : definition.slice(separator + 1);
  return { name, url };
});
const requiredCampusIds = ["campus-a", "campus-b", "campus-c"];
const configuredCampusIds = campusNodes.map((node) => node.name);
if (configuredCampusIds.length !== requiredCampusIds.length ||
    requiredCampusIds.some((name) => !configuredCampusIds.includes(name)) ||
    new Set(configuredCampusIds).size !== configuredCampusIds.length) {
  throw new Error("CAMPUS_NODES must configure campus-a, campus-b, and campus-c exactly once.");
}
const campusNodeMap = Object.fromEntries(campusNodes.map((node) => [node.name, node.url]));
const internalApiKey = process.env.INTERNAL_API_KEY || "";
if (internalApiKey.length < 32) {
  throw new Error("INTERNAL_API_KEY must contain at least 32 characters.");
}
const mongoClient = new MongoClient(mongoUri, {
  appName: `campuslink-${role}-${site.replace(/\s+/g, "-").toLowerCase()}`,
  maxPoolSize: 20,
  serverSelectionTimeoutMS: 8000,
  retryWrites: true
});
await mongoClient.connect();
const campusSiteIds = campusNodes.map((node) => node.name);
const campusDatabaseNames = {
  "campus-a": process.env.MONGO_DB_CAMPUS_A || "campuslink_campus_a",
  "campus-b": process.env.MONGO_DB_CAMPUS_B || "campuslink_campus_b",
  "campus-c": process.env.MONGO_DB_CAMPUS_C || "campuslink_campus_c"
};
const middlewareDatabaseName = process.env.MONGO_DB_MIDDLEWARE || "campuslink_middleware";
const campusSiteId = process.env.SITE_ID || site.toLowerCase().replace(/\s+/g, "-");
const localDatabaseName = role === "campus"
  ? process.env.MONGO_DB_NAME
  : middlewareDatabaseName;
if (!localDatabaseName) throw new Error("Set this service's local MongoDB database name.");
if (new Set([...Object.values(campusDatabaseNames), middlewareDatabaseName]).size !== 4) {
  throw new Error("Configure four distinct Atlas databases: one per campus and one for middleware.");
}
if (role === "campus" && campusDatabaseNames[campusSiteId] !== localDatabaseName) {
  throw new Error("The campus service must use its own configured Atlas database.");
}
const store = role === "campus"
  ? await createStore(mongoClient, {
    localDatabaseName,
    siteId: campusSiteId,
    siteName: site,
    siteIds: campusSiteIds,
    seedDemoData: process.env.SEED_DEMO_DATA === "true"
  })
  : null;
const coordinatorStore = role === "gateway"
  ? await createCoordinatorStore(mongoClient.db(localDatabaseName), localDatabaseName)
  : null;
const authenticator = role === "gateway" ? await createAuthenticator(process.env) : null;
let nextCampusIndex = 0;
let replicationRunning = false;
let replicationTimer;
const replicationErrors = new Map();

function json(response, status, body, extraHeaders = {}) {
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    ...extraHeaders
  });
  response.end(JSON.stringify(body));
}

function isAuthorized(request, expected) {
  const value = request.headers.authorization || "";
  const token = value.startsWith("Bearer ") ? value.slice(7) : "";
  const left = Buffer.from(token);
  const right = Buffer.from(expected);
  return left.length === right.length && timingSafeEqual(left, right);
}

async function readBody(request) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > 1024 * 1024) throw Object.assign(new Error("Request body exceeds 1 MB."), { status: 413 });
    chunks.push(chunk);
  }
  try {
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      throw new Error("Request body must be a JSON object.");
    }
    return body;
  } catch {
    throw Object.assign(new Error("Request body must be a valid JSON object."), { status: 400 });
  }
}

async function callCampus(name, path, options = {}) {
  const baseUrl = campusNodeMap[name];
  if (!baseUrl) throw new Error(`Unknown campus node: ${name}`);
  const response = await fetch(`${baseUrl}${path}`, {
    ...options,
    signal: AbortSignal.timeout(2500),
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${internalApiKey}`,
      ...options.headers
    }
  });
  const body = await response.json();
  return { status: response.status, body };
}

async function nodeHealth(name) {
  try {
    const result = await callCampus(name, "/internal/health");
    const status = {
      name,
      online: result.status === 200 && result.body.databaseStatus?.online === true,
      site: result.body.site,
      database: result.body.database,
      pendingEvents: result.body.replicationStatus?.pendingEvents ?? null,
      databaseStatus: result.body.databaseStatus,
      replicationStatus: result.body.replicationStatus
    };
    try {
      await coordinatorStore.recordNodeStatus(status);
    } catch (error) {
      console.error(`[middleware] Could not persist ${name} health: ${error.message}`);
    }
    return status;
  } catch {
    const status = {
      name,
      online: false,
      site: name,
      database: "unavailable",
      pendingEvents: null,
      databaseStatus: null,
      replicationStatus: null
    };
    try {
      await coordinatorStore.recordNodeStatus(status);
    } catch (error) {
      console.error(`[middleware] Could not persist ${name} health: ${error.message}`);
    }
    return status;
  }
}

async function availableNodes() {
  const statuses = await Promise.all(campusNodes.map(nodeHealth));
  return statuses.filter((node) => node.online).map((node) => node.name);
}

async function dispatchToCampus(path, options = {}) {
  const nodes = await availableNodes();
  if (nodes.length === 0) {
    return { status: 503, body: { error: "No campus API with a reachable local database is available." } };
  }

  const start = nextCampusIndex++ % nodes.length;
  const orderedNodes = nodes.slice(start).concat(nodes.slice(0, start));
  const isRead = !options.method || options.method === "GET";
  let lastError;
  for (const name of orderedNodes) {
    try {
      const result = await callCampus(name, path, options);
      if (result.status < 500 || !isRead) return result;
      lastError = result.body;
    } catch (error) {
      lastError = error;
      if (!isRead) break;
    }
  }

  return {
    status: 503,
    body: {
      error: isRead
        ? "No campus application server could complete the read."
        : "The write response was not received. Reload the record before retrying.",
      ...(lastError && typeof lastError === "object" && "error" in lastError
        ? { detail: lastError.error }
        : {})
    }
  };
}

function reportReplicationResult(key, error) {
  if (!error) {
    replicationErrors.delete(key);
    return;
  }
  const message = error instanceof Error ? error.message : String(error);
  if (replicationErrors.get(key) !== message) {
    console.warn(`[middleware] Replication ${key}: ${message}`);
    replicationErrors.set(key, message);
  }
}

async function runReplicationCycle() {
  if (role !== "gateway" || replicationRunning) return;
  replicationRunning = true;
  try {
    for (const source of campusNodes) {
      let events;
      try {
        const result = await callCampus(source.name, "/internal/outbox?limit=50");
        if (result.status !== 200) throw new Error(result.body.error || `HTTP ${result.status}`);
        events = result.body.events;
      } catch (error) {
        reportReplicationResult(`outbox:${source.name}`, error);
        continue;
      }
      reportReplicationResult(`outbox:${source.name}`, null);

      for (const event of events) {
        if (event.sourceSite !== source.name || !Array.isArray(event.pendingTargets)) {
          reportReplicationResult(`event:${event.eventId}`, new Error("Invalid event source or target list."));
          continue;
        }
        for (const targetSite of event.pendingTargets) {
          const deliveryKey = `${event.eventId}:${targetSite}`;
          if (!campusNodeMap[targetSite]) {
            reportReplicationResult(deliveryKey, new Error(`No API URL is configured for ${targetSite}.`));
            continue;
          }
          try {
            const delivered = await callCampus(targetSite, "/internal/replicate", {
              method: "POST",
              body: JSON.stringify({ event })
            });
            if (delivered.status !== 200 || delivered.body.ok !== true) {
              throw new Error(delivered.body.error || `HTTP ${delivered.status}`);
            }
            const acknowledged = await callCampus(
              source.name,
              `/internal/outbox/${encodeURIComponent(event.eventId)}/ack`,
              {
                method: "POST",
                body: JSON.stringify({ targetSite })
              }
            );
            if (acknowledged.status !== 200 || acknowledged.body.ok !== true) {
              throw new Error(acknowledged.body.error || `Acknowledgement HTTP ${acknowledged.status}`);
            }
            reportReplicationResult(deliveryKey, null);
          } catch (error) {
            reportReplicationResult(deliveryKey, error);
          }
        }
      }
    }
  } catch (error) {
    console.error(`[middleware] Replication cycle failed: ${error.stack || error.message}`);
  } finally {
    replicationRunning = false;
  }
}

async function handleCampus(request, response, pathname, method) {
  if (pathname === "/internal/health" && method === "GET") {
    const databaseStatus = await store.getDatabaseStatus();
    const replicationStatus = await store.getReplicationStatus();
    const healthy = databaseStatus.online;
    return json(response, healthy ? 200 : 503, {
      status: healthy ? "ok" : "degraded",
      role,
      site,
      database: store.localDatabaseName,
      databaseStatus,
      replicationStatus
    });
  }
  if (!isAuthorized(request, internalApiKey)) return json(response, 401, { error: "Unauthorized internal request." });

  if (pathname === "/internal/outbox" && method === "GET") {
    const limit = Number(new URL(request.url, "http://localhost").searchParams.get("limit"));
    const events = await store.listPendingEvents(limit);
    return json(response, 200, { events });
  }

  if (pathname === "/internal/replicate" && method === "POST") {
    const body = await readBody(request);
    const result = await store.applyReplicatedEvent(body.event);
    return json(response, result.ok ? 200 : result.status, result);
  }

  const acknowledgementMatch = pathname.match(/^\/internal\/outbox\/([^/]+)\/ack$/);
  if (acknowledgementMatch && method === "POST") {
    const body = await readBody(request);
    const result = await store.acknowledgeDelivery(
      decodeURIComponent(acknowledgementMatch[1]),
      body.targetSite
    );
    return json(response, result.ok ? 200 : result.status, result);
  }

  if (pathname === "/internal/summary" && method === "GET") {
    const data = await Promise.all(resources.map(async (resource) => [
      resource,
      await store.countRecords(resource)
    ]));
    return json(response, 200, { counts: Object.fromEntries(data) });
  }

  const match = pathname.match(/^\/internal\/records\/([^/]+)(?:\/([^/]+))?$/);
  if (!match) return json(response, 404, { error: "Not found." });
  const resource = decodeURIComponent(match[1]);
  const id = match[2] ? decodeURIComponent(match[2]) : null;
  if (!resources.includes(resource)) return json(response, 404, { error: "Unknown resource." });
  if (method === "GET") {
    if (id) {
      const record = await store.getRecord(resource, id);
      return record ? json(response, 200, { record }) : json(response, 404, { error: "Record not found." });
    }
    const records = await store.getRecords(resource);
    return json(response, 200, { records });
  }
  if (method === "POST") {
    const body = await readBody(request);
    const fields = pickRecordFields(resource, body);
    const validationError = validateRecordFields(resource, fields, true);
    if (validationError) return json(response, 400, { error: validationError });
    const result = await store.applyRecord(resource, { id: body.id, ...fields }, null);
    return json(response, result.ok ? 201 : result.status, result);
  }
  if (method === "PUT") {
    const body = await readBody(request);
    if (!id || body.id !== id) return json(response, 400, { error: "The record ID does not match the request path." });
    if (!Number.isInteger(body.expectedVersion) || body.expectedVersion < 1) {
      return json(response, 400, { error: "expectedVersion is required for updates." });
    }
    const fields = pickRecordFields(resource, body);
    const validationError = validateRecordFields(resource, fields, false);
    if (validationError) return json(response, 400, { error: validationError });
    const result = await store.applyRecord(resource, { id, ...fields }, body.expectedVersion);
    return json(response, result.ok ? 200 : result.status, result);
  }
  if (method === "DELETE") {
    const body = await readBody(request);
    if (!id || body.id !== id) {
      return json(response, 400, { error: "The record ID does not match the request path." });
    }
    if (!Number.isInteger(body.expectedVersion) || body.expectedVersion < 1) {
      return json(response, 400, { error: "expectedVersion is required for deletion." });
    }
    const result = await store.deleteRecord(resource, id, body.expectedVersion);
    return json(response, result.ok ? 200 : result.status, result);
  }
  return json(response, 405, { error: "Method not allowed." });
}

function pickRecordFields(resource, body) {
  return Object.fromEntries(resourceFields[resource]
    .filter((field) => Object.hasOwn(body, field))
    .map((field) => {
      const value = typeof body[field] === "string" ? body[field].trim() : body[field];
      return [field, field === "email" && typeof value === "string" ? value.toLowerCase() : value];
    }));
}

function validateRecordFields(resource, fields, create) {
  const missing = create
    ? resourceFields[resource].filter((field) => fields[field] === undefined || fields[field] === "")
    : [];
  if (missing.length) {
    return `Required fields are missing: ${missing.join(", ")}.`;
  }
  for (const [field, value] of Object.entries(fields)) {
    if (field === "year" || field === "credits") {
      if (!Number.isInteger(value) || value < 1 || value > 12) {
        return `${field} must be a whole number between 1 and 12.`;
      }
      continue;
    }
    if (typeof value !== "string" || value.length === 0) {
      return `${field} must be a non-empty string.`;
    }
    if (value.length > 200) {
      return `${field} must not exceed 200 characters.`;
    }
    if (field === "email" && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)) {
      return "Enter a valid email address.";
    }
  }
  return null;
}

async function handleGateway(request, response, pathname, method) {
  if (pathname === "/health" && method === "GET") {
    const [statuses, replicaSet, databaseStatus] = await Promise.all([
      Promise.all(campusNodes.map((node) => nodeHealth(node.name))),
      coordinatorStore.getReplicaStatus(),
      coordinatorStore.getDatabaseStatus()
    ]);
    const onlineNodes = statuses.filter((node) => node.online).length;
    const pendingEvents = statuses.reduce((total, node) => total + (node.pendingEvents || 0), 0);
    const fullySynchronized = onlineNodes === campusNodes.length &&
      statuses.every((node) => node.pendingEvents === 0);
    return json(response, 200, {
      status: onlineNodes > 0 && databaseStatus.online && fullySynchronized ? "ok" : "degraded",
      role,
      nodes: statuses,
      onlineNodes,
      totalNodes: campusNodes.length,
      databaseStatus,
      replicationStatus: {
        state: fullySynchronized ? "synchronized" : pendingEvents > 0 ? "replicating" : "degraded",
        pendingEvents,
        sampledAt: new Date().toISOString()
      },
      replicaSet
    });
  }

  if (pathname === "/auth/login" && method === "POST") {
    const body = await readBody(request);
    if (typeof body.email !== "string" || typeof body.password !== "string") {
      return json(response, 400, { error: "Email and password are required." });
    }
    const user = await authenticator.authenticateCredentials(body.email, body.password);
    if (!user) return json(response, 401, { error: "Email or password is incorrect." });
    return json(response, 200, { user }, { "set-cookie": authenticator.issueSessionCookie(user) });
  }
  if (pathname === "/auth/logout" && method === "POST") {
    authenticator.revokeSession(request);
    return json(response, 200, { ok: true }, { "set-cookie": authenticator.clearSessionCookie() });
  }
  if (pathname === "/auth/me" && method === "GET") {
    const user = authenticator.getUser(request);
    return user ? json(response, 200, { user }) : json(response, 401, { error: "Sign in to continue." });
  }

  const user = authenticator.getUser(request);
  if (!user) return json(response, 401, { error: "Sign in to continue." });

  if (pathname === "/api/summary" && method === "GET") {
    const result = await dispatchToCampus("/internal/summary");
    return json(response, result.status, result.body);
  }

  const match = pathname.match(/^\/api\/([^/]+)(?:\/([^/]+))?$/);
  if (!match) return json(response, 404, { error: "Not found." });
  const resource = decodeURIComponent(match[1]);
  const id = match[2] ? decodeURIComponent(match[2]) : null;
  if (!resources.includes(resource)) return json(response, 404, { error: "Unknown resource." });
  if ((method === "POST" || method === "PUT" || method === "DELETE") && !canWrite(user, resource)) {
    return json(response, 403, { error: "Your account cannot edit this resource." });
  }

  if (method === "GET") {
    const path = `/internal/records/${resource}${id ? `/${encodeURIComponent(id)}` : ""}`;
    const result = await dispatchToCampus(path);
    return json(response, result.status, result.body);
  }

  if (method === "POST" && !id) {
    const body = await readBody(request);
    const fields = pickRecordFields(resource, body);
    const validationError = validateRecordFields(resource, fields, true);
    if (validationError) return json(response, 400, { error: validationError });
    const recordId = typeof body.id === "string" && body.id.trim()
      ? body.id.trim()
      : randomUUID();
    const result = await dispatchToCampus(`/internal/records/${resource}`, {
      method: "POST",
      body: JSON.stringify({ id: recordId, ...fields })
    });
    return json(response, result.status, {
      ...result.body,
      ...(result.status === 201 ? { acknowledged: true, writeConcern: "majority-local" } : {})
    });
  }

  if (method === "PUT" && id) {
    const body = await readBody(request);
    if (!Number.isInteger(body.expectedVersion) || body.expectedVersion < 1) {
      return json(response, 400, { error: "expectedVersion is required for updates." });
    }
    const fields = pickRecordFields(resource, body);
    const validationError = validateRecordFields(resource, fields, false);
    if (validationError) return json(response, 400, { error: validationError });
    const result = await dispatchToCampus(`/internal/records/${resource}/${encodeURIComponent(id)}`, {
      method: "PUT",
      body: JSON.stringify({ id, expectedVersion: body.expectedVersion, ...fields })
    });
    return json(response, result.status, {
      ...result.body,
      ...(result.status === 200 ? { acknowledged: true, writeConcern: "majority-local" } : {})
    });
  }
  if (method === "DELETE" && id) {
    const body = await readBody(request);
    if (!Number.isInteger(body.expectedVersion) || body.expectedVersion < 1) {
      return json(response, 400, { error: "expectedVersion is required for deletion." });
    }
    const result = await dispatchToCampus(`/internal/records/${resource}/${encodeURIComponent(id)}`, {
      method: "DELETE",
      body: JSON.stringify({ id, expectedVersion: body.expectedVersion })
    });
    return json(response, result.status, {
      ...result.body,
      ...(result.status === 200 ? { acknowledged: true, writeConcern: "majority-local" } : {})
    });
  }
  return json(response, 405, { error: "Method not allowed." });
}

const server = createServer(async (request, response) => {
  try {
    const url = new URL(request.url, "http://localhost");
    if (role === "campus") await handleCampus(request, response, url.pathname, request.method);
    else await handleGateway(request, response, url.pathname, request.method);
  } catch (error) {
    console.error(`[${role}] ${error.stack || error.message}`);
    const databaseUnavailable = error.name?.startsWith("Mongo") || error.name === "MongoServerError";
    const outcomeUnknown = error.name === "MongoWriteConcernError" ||
      error.hasErrorLabel?.("UnknownTransactionCommitResult") === true;
    if (!response.headersSent) {
      const status = error.status || (databaseUnavailable ? 503 : 500);
      json(response, status, {
        error: outcomeUnknown
          ? "The local write outcome is unknown. Reload the record before retrying."
          : error.status ? error.message : databaseUnavailable
          ? "MongoDB Atlas is unavailable. Check system status before retrying."
          : "Internal server error.",
        ...(outcomeUnknown ? { outcome: "unknown" } : {})
      });
    }
    else response.end();
  }
});

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.once(signal, () => {
    if (replicationTimer) clearInterval(replicationTimer);
    server.close(() => {
      void mongoClient.close();
    });
  });
}

server.listen(port, "0.0.0.0", () => {
  console.log(`${role} server${role === "campus" ? ` (${site})` : ""} listening on ${port}`);
  if (role === "gateway") {
    const interval = Math.max(250, Number(process.env.REPLICATION_INTERVAL_MS || 1000));
    replicationTimer = setInterval(() => { void runReplicationCycle(); }, interval);
    void runReplicationCycle();
  }
});
