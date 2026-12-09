import express from "express";
import { MongoClient } from "mongodb";
import { createStore } from "./store.js";
import { createCoordinatorStore } from "./coordinator.js";
import { createAuthenticator } from "./auth.js";
import { createCampusRouter } from "./routes/campus.js";
import { createGatewayRouter } from "./routes/gateway.js";
import { sendJson } from "./routes/helpers.js";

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

const campusNodes = (process.env.CAMPUS_NODES ||
  "campus-a=http://127.0.0.1:5001,campus-b=http://127.0.0.1:5002,campus-c=http://127.0.0.1:5003")
  .split(",")
  .map((node) => node.trim())
  .filter(Boolean)
  .map((definition) => {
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
  const statuses = await Promise.all(campusNodes.map((node) => nodeHealth(node.name)));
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

const app = express();
app.disable("x-powered-by");
app.use(express.json({ limit: "1mb", strict: true }));
app.use((_request, response, next) => {
  response.set("cache-control", "no-store");
  next();
});

if (role === "campus") {
  app.use("/internal", createCampusRouter({ store, internalApiKey, role, site }));
} else {
  app.use("/", createGatewayRouter({
    authenticator,
    coordinatorStore,
    campusNodes,
    dispatchToCampus,
    nodeHealth,
    role
  }));
}

app.use((_request, response) => {
  sendJson(response, 404, { error: "Not found." });
});

app.use((error, _request, response, _next) => {
  console.error(`[${role}] ${error.stack || error.message}`);
  const databaseUnavailable = error.name?.startsWith("Mongo") || error.name === "MongoServerError";
  const outcomeUnknown = error.name === "MongoWriteConcernError" ||
    error.hasErrorLabel?.("UnknownTransactionCommitResult") === true;
  if (response.headersSent) return response.end();

  const status = error.status || (databaseUnavailable ? 503 : 500);
  const errorMessage = error.type === "entity.too.large"
    ? "Request body exceeds 1 MB."
    : outcomeUnknown
      ? "The local write outcome is unknown. Reload the record before retrying."
      : error.status
        ? error.message
        : databaseUnavailable
          ? "MongoDB Atlas is unavailable. Check system status before retrying."
          : "Internal server error.";
  return sendJson(response, status, {
    error: errorMessage,
    ...(outcomeUnknown ? { outcome: "unknown" } : {})
  });
});

const server = app.listen(port, "0.0.0.0", () => {
  console.log(`${role} server${role === "campus" ? ` (${site})` : ""} listening on ${port}`);
  if (role === "gateway") {
    const interval = Math.max(250, Number(process.env.REPLICATION_INTERVAL_MS || 1000));
    replicationTimer = setInterval(() => { void runReplicationCycle(); }, interval);
    void runReplicationCycle();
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
