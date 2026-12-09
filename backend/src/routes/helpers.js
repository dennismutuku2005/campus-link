import { timingSafeEqual } from "node:crypto";
import { resources, resourceFields } from "../seed.js";

export function asyncHandler(handler) {
  return (request, response, next) => {
    Promise.resolve(handler(request, response, next)).catch(next);
  };
}

export function sendJson(response, status, body, extraHeaders = {}) {
  response.status(status).set({
    "cache-control": "no-store",
    ...extraHeaders
  }).json(body);
}

export function isAuthorized(request, expected) {
  const value = request.get("authorization") || "";
  const token = value.startsWith("Bearer ") ? value.slice(7) : "";
  const left = Buffer.from(token);
  const right = Buffer.from(expected);
  return left.length === right.length && timingSafeEqual(left, right);
}

export function requireInternalKey(internalApiKey) {
  return (request, response, next) => {
    if (!isAuthorized(request, internalApiKey)) {
      return sendJson(response, 401, { error: "Unauthorized internal request." });
    }
    next();
  };
}

export function requireSession(authenticator) {
  return (request, response, next) => {
    const user = authenticator.getUser(request);
    if (!user) return sendJson(response, 401, { error: "Sign in to continue." });
    request.user = user;
    next();
  };
}

export function pickRecordFields(resource, body = {}) {
  return Object.fromEntries(resourceFields[resource]
    .filter((field) => Object.hasOwn(body, field))
    .map((field) => {
      const value = typeof body[field] === "string" ? body[field].trim() : body[field];
      return [field, field === "email" && typeof value === "string" ? value.toLowerCase() : value];
    }));
}

export function validateRecordFields(resource, fields, create) {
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

export function requireResource(request, response, next) {
  if (!resources.includes(request.params.resource)) {
    return sendJson(response, 404, { error: "Unknown resource." });
  }
  next();
}

export function requireRecordIdMatch(request, response, next) {
  if (request.body?.id !== request.params.id) {
    return sendJson(response, 400, { error: "The record ID does not match the request path." });
  }
  next();
}

export function requireExpectedVersion(request, response, next) {
  if (!Number.isInteger(request.body?.expectedVersion) || request.body.expectedVersion < 1) {
    const operation = request.method === "DELETE" ? "deletion" : "updates";
    return sendJson(response, 400, { error: `expectedVersion is required for ${operation}.` });
  }
  next();
}
