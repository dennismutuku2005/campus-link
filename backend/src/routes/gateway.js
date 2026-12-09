import { randomUUID } from "node:crypto";
import { Router } from "express";
import { canWrite } from "../auth.js";
import {
  asyncHandler,
  requireExpectedVersion,
  requireResource,
  requireSession,
  sendJson,
  pickRecordFields,
  validateRecordFields
} from "./helpers.js";

export function createGatewayRouter({
  authenticator,
  coordinatorStore,
  campusNodes,
  dispatchToCampus,
  nodeHealth,
  role
}) {
  const router = Router();

  router.get("/health", asyncHandler(async (_request, response) => {
    const [statuses, replicaSet, databaseStatus] = await Promise.all([
      Promise.all(campusNodes.map((node) => nodeHealth(node.name))),
      coordinatorStore.getReplicaStatus(),
      coordinatorStore.getDatabaseStatus()
    ]);
    const onlineNodes = statuses.filter((node) => node.online).length;
    const pendingEvents = statuses.reduce((total, node) => total + (node.pendingEvents || 0), 0);
    const fullySynchronized = onlineNodes === campusNodes.length &&
      statuses.every((node) => node.pendingEvents === 0);

    return sendJson(response, 200, {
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
  }));

  router.post("/auth/login", asyncHandler(async (request, response) => {
    const { email, password } = request.body || {};
    if (typeof email !== "string" || typeof password !== "string") {
      return sendJson(response, 400, { error: "Email and password are required." });
    }
    const user = await authenticator.authenticateCredentials(email, password);
    if (!user) return sendJson(response, 401, { error: "Email or password is incorrect." });
    return sendJson(response, 200, { user }, {
      "set-cookie": authenticator.issueSessionCookie(user)
    });
  }));

  router.post("/auth/logout", (request, response) => {
    authenticator.revokeSession(request);
    return sendJson(response, 200, { ok: true }, {
      "set-cookie": authenticator.clearSessionCookie()
    });
  });

  router.get("/auth/me", (request, response) => {
    const user = authenticator.getUser(request);
    return user
      ? sendJson(response, 200, { user })
      : sendJson(response, 401, { error: "Sign in to continue." });
  });

  router.use(requireSession(authenticator));

  router.get("/api/summary", asyncHandler(async (_request, response) => {
    const result = await dispatchToCampus("/internal/summary");
    return sendJson(response, result.status, result.body);
  }));

  router.use("/api/:resource", requireResource, (request, response, next) => {
    const writeMethod = ["POST", "PUT", "DELETE"].includes(request.method);
    if (writeMethod && !canWrite(request.user, request.params.resource)) {
      return sendJson(response, 403, { error: "Your account cannot edit this resource." });
    }
    next();
  });

  router.get("/api/:resource", asyncHandler(async (request, response) => {
    const result = await dispatchToCampus(`/internal/records/${request.params.resource}`);
    return sendJson(response, result.status, result.body);
  }));

  router.post("/api/:resource", asyncHandler(async (request, response) => {
    const { resource } = request.params;
    const body = request.body || {};
    const fields = pickRecordFields(resource, body);
    const validationError = validateRecordFields(resource, fields, true);
    if (validationError) return sendJson(response, 400, { error: validationError });

    const recordId = typeof body.id === "string" && body.id.trim()
      ? body.id.trim()
      : randomUUID();
    const result = await dispatchToCampus(`/internal/records/${resource}`, {
      method: "POST",
      body: JSON.stringify({ id: recordId, ...fields })
    });
    return sendJson(response, result.status, {
      ...result.body,
      ...(result.status === 201 ? { acknowledged: true, writeConcern: "majority-local" } : {})
    });
  }));

  router.get("/api/:resource/:id", asyncHandler(async (request, response) => {
    const { resource, id } = request.params;
    const result = await dispatchToCampus(
      `/internal/records/${resource}/${encodeURIComponent(id)}`
    );
    return sendJson(response, result.status, result.body);
  }));

  router.put(
    "/api/:resource/:id",
    requireExpectedVersion,
    asyncHandler(async (request, response) => {
      const { resource, id } = request.params;
      const fields = pickRecordFields(resource, request.body);
      const validationError = validateRecordFields(resource, fields, false);
      if (validationError) return sendJson(response, 400, { error: validationError });

      const result = await dispatchToCampus(
        `/internal/records/${resource}/${encodeURIComponent(id)}`,
        {
          method: "PUT",
          body: JSON.stringify({ id, expectedVersion: request.body.expectedVersion, ...fields })
        }
      );
      return sendJson(response, result.status, {
        ...result.body,
        ...(result.status === 200 ? { acknowledged: true, writeConcern: "majority-local" } : {})
      });
    })
  );

  router.delete(
    "/api/:resource/:id",
    requireExpectedVersion,
    asyncHandler(async (request, response) => {
      const { resource, id } = request.params;
      const result = await dispatchToCampus(
        `/internal/records/${resource}/${encodeURIComponent(id)}`,
        {
          method: "DELETE",
          body: JSON.stringify({ id, expectedVersion: request.body.expectedVersion })
        }
      );
      return sendJson(response, result.status, {
        ...result.body,
        ...(result.status === 200 ? { acknowledged: true, writeConcern: "majority-local" } : {})
      });
    })
  );

  router.all("/api/:resource", (_request, response) =>
    sendJson(response, 405, { error: "Method not allowed." }));
  router.all("/api/:resource/:id", (_request, response) =>
    sendJson(response, 405, { error: "Method not allowed." }));
  router.all("*", (_request, response) =>
    sendJson(response, 404, { error: "Not found." }));

  return router;
}
