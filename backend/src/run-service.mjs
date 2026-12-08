const services = {
  "campus-a": { role: "campus", site: "Campus A", port: "5001", portVariable: "CAMPUS_A_PORT" },
  "campus-b": { role: "campus", site: "Campus B", port: "5002", portVariable: "CAMPUS_B_PORT" },
  "campus-c": { role: "campus", site: "Campus C", port: "5003", portVariable: "CAMPUS_C_PORT" },
  middleware: { role: "gateway", site: "Middleware", port: "8080", portVariable: "MIDDLEWARE_PORT" }
};

const serviceName = process.argv[2];
const service = services[serviceName];
if (!service) {
  throw new Error(`Choose a service: ${Object.keys(services).join(", ")}.`);
}

const databaseNames = {
  "campus-a": process.env.MONGO_DB_CAMPUS_A || "campuslink_campus_a",
  "campus-b": process.env.MONGO_DB_CAMPUS_B || "campuslink_campus_b",
  "campus-c": process.env.MONGO_DB_CAMPUS_C || "campuslink_campus_c"
};
const campusPorts = {
  "campus-a": process.env.CAMPUS_A_PORT || "5001",
  "campus-b": process.env.CAMPUS_B_PORT || "5002",
  "campus-c": process.env.CAMPUS_C_PORT || "5003"
};
const defaultCampusNodes = Object.entries(campusPorts)
  .map(([name, port]) => `${name}=http://127.0.0.1:${port}`)
  .join(",");

process.env.ROLE = service.role;
process.env.SITE_NAME = service.site;
process.env.PORT = process.env[service.portVariable] || service.port;
if (service.role === "campus") {
  process.env.SITE_ID = serviceName;
  process.env.MONGO_DB_NAME = databaseNames[serviceName];
  process.env.SEED_DEMO_DATA = serviceName === "campus-a" && process.env.SEED_DEMO_DATA === "true"
    ? "true"
    : "false";
}
if (serviceName === "middleware") {
  process.env.CAMPUS_NODES = process.env.CAMPUS_NODES || defaultCampusNodes;
  process.env.MONGO_DB_MIDDLEWARE = process.env.MONGO_DB_MIDDLEWARE || "campuslink_middleware";
}

await import("./server.mjs");
