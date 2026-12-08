import { createServer } from "node:http";
import { randomUUID, timingSafeEqual } from "node:crypto";
import { MongoClient } from "mongodb";
import { createStore } from "./store.mjs";
import { resources, resourceFields } from "./seed.mjs";
import { createAuthenticator } from "./auth.mjs";

const port = Number(process.env.PORT || 8080);
const role = process.env.ROLE || "gateway";
const site = process.env.SITE_NAME || "Campus A";
const mongoUri = process.env.MONGO_URI;
if (!mongoUri || !mongoUri.startsWith("mongodb+srv://")) {
  throw new Error("Set MONGO_URI to a MongoDB Atlas mongodb+srv connection string.");
}
const campusDefinitions = (process.env.CAMPUS_NODES ||
  "campus-a=http://127.0.0.1:5001,campus-b=http://127.0.0.1:5002,campus-c=http://127.0.0.1:5003")
  .split(",").map((node) => node.trim()).filter(Boolean);
const campusUrls = Object.fromEntries(campusDefinitions.map((definition) => {
  const separator = definition.indexOf("=");
  const name = separator === -1 ? definition : definition.slice(0, separator);
  const url = separator === -1 ? `http://${name}:8080` : definition.slice(separator + 1);
  return [name, url];
}));
const campusNodes = Object.keys(campusUrls);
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
const databaseNames = [
  process.env.MONGO_DB_CAMPUS_A || "campuslink_campus_a",
  process.env.MONGO_DB_CAMPUS_B || "campuslink_campus_b",
  process.env.MONGO_DB_CAMPUS_C || "campuslink_campus_c"
];
const localDatabaseName = process.env.MONGO_DB_NAME;
if (!localDatabaseName || !databaseNames.includes(localDatabaseName)) {
  throw new Error("Set MONGO_DB_NAME to this service's configured campus database.");
}
const store = await createStore(mongoClient, {
  databaseNames,
  localDatabaseName,
  seedDemoData: role === "gateway" && process.env.SEED_DEMO_DATA === "true"
});
const authenticator = role === "gateway" ? await createAuthenticator(process.env) : null;
let nextCampusIndex = 0;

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
  const baseUrl = campusUrls[name];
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
    return {
      name,
      online: result.status === 200 && result.body.databaseStatus?.synchronized === true,
      site: result.body.site,
      database: result.body.database,
      databaseStatus: result.body.databaseStatus
    };
  } catch {
    return { name, online: false, site: name, database: "unavailable", databaseStatus: null };
  }
}

async function availableNodes() {
  const statuses = await Promise.all(campusNodes.map(nodeHealth));
  return statuses.filter((node) => node.online).map((node) => node.name);
}

async function dispatchToCampus(path, options = {}) {
  const nodes = await availableNodes();
  if (nodes.length === 0) {
    return { status: 503, body: { error: "No healthy, synchronized campus API is available." } };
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

async function handleCampus(request, response, pathname, method) {
  if (pathname === "/internal/health" && method === "GET") {
    const databaseStatus = await store.getDatabaseStatus();
    const healthy = databaseStatus.online && databaseStatus.synchronized;
    return json(response, healthy ? 200 : 503, {
      status: healthy ? "ok" : "degraded",
      role,
      site,
      database: store.localDatabaseName,
      databaseStatus
    });
  }
  if (!isAuthorized(request, internalApiKey)) return json(response, 401, { error: "Unauthorized internal request." });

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
  return json(response, 405, { error: "Method not allowed." });
}

function canWrite(user, resource) {
  if (user.role === "admin") return true;
  if (user.role === "registrar") return resource !== "results";
  if (user.role === "exams") return resource === "results";
  return false;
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
      Promise.all(campusNodes.map(nodeHealth)),
      store.getReplicaStatus(),
      store.getDatabaseStatus()
    ]);
    const onlineNodes = statuses.filter((node) => node.online).length;
    return json(response, 200, {
      status: onlineNodes > 0 && replicaSet.available &&
        databaseStatus.online && databaseStatus.synchronized ? "ok" : "degraded",
      role,
      nodes: statuses,
      onlineNodes,
      totalNodes: campusNodes.length,
      databaseStatus,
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
  if ((method === "POST" || method === "PUT") && !canWrite(user, resource)) {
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
      ...(result.status === 201 ? { acknowledged: true, writeConcern: "majority" } : {})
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
      ...(result.status === 200 ? { acknowledged: true, writeConcern: "majority" } : {})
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
          ? "The transaction outcome is unknown. Reload the record before retrying."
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
    server.close(() => {
      void mongoClient.close();
    });
  });
}

server.listen(port, "0.0.0.0", () => {
  console.log(`${role} server${role === "campus" ? ` (${site})` : ""} listening on ${port}`);
});
