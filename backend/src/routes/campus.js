import { Router } from "express";
import { resources } from "../seed.js";
import {
  asyncHandler,
  requireExpectedVersion,
  requireInternalKey,
  requireRecordIdMatch,
  requireResource,
  sendJson,
  pickRecordFields,
  validateRecordFields
} from "./helpers.js";

export function createCampusRouter({ store, internalApiKey, role, site }) {
  const router = Router();

  router.get("/health", asyncHandler(async (_request, response) => {
    const databaseStatus = await store.getDatabaseStatus();
    const replicationStatus = await store.getReplicationStatus();
    const healthy = databaseStatus.online;
    return sendJson(response, healthy ? 200 : 503, {
      status: healthy ? "ok" : "degraded",
      role,
      site,
      database: store.localDatabaseName,
      databaseStatus,
      replicationStatus
    });
  }));

  router.use(requireInternalKey(internalApiKey));

  router.get("/outbox", asyncHandler(async (request, response) => {
    const events = await store.listPendingEvents(Number(request.query.limit));
    return sendJson(response, 200, { events });
  }));

  router.post("/replicate", asyncHandler(async (request, response) => {
    const result = await store.applyReplicatedEvent(request.body?.event);
    return sendJson(response, result.ok ? 200 : result.status, result);
  }));

  router.post("/outbox/:eventId/ack", asyncHandler(async (request, response) => {
    const result = await store.acknowledgeDelivery(
      request.params.eventId,
      request.body?.targetSite
    );
    return sendJson(response, result.ok ? 200 : result.status, result);
  }));

  router.get("/summary", asyncHandler(async (_request, response) => {
    const counts = await Promise.all(resources.map(async (resource) => [
      resource,
      await store.countRecords(resource)
    ]));
    return sendJson(response, 200, { counts: Object.fromEntries(counts) });
  }));

  router.get("/records/:resource", requireResource, asyncHandler(async (request, response) => {
    const records = await store.getRecords(request.params.resource);
    return sendJson(response, 200, { records });
  }));

  router.post("/records/:resource", requireResource, asyncHandler(async (request, response) => {
    const { resource } = request.params;
    const body = request.body || {};
    const fields = pickRecordFields(resource, body);
    const validationError = validateRecordFields(resource, fields, true);
    if (validationError) return sendJson(response, 400, { error: validationError });

    const result = await store.applyRecord(resource, { id: body.id, ...fields }, null);
    return sendJson(response, result.ok ? 201 : result.status, result);
  }));

  router.get("/records/:resource/:id", requireResource, asyncHandler(async (request, response) => {
    const record = await store.getRecord(request.params.resource, request.params.id);
    return record
      ? sendJson(response, 200, { record })
      : sendJson(response, 404, { error: "Record not found." });
  }));

  router.put(
    "/records/:resource/:id",
    requireResource,
    requireRecordIdMatch,
    requireExpectedVersion,
    asyncHandler(async (request, response) => {
      const { resource, id } = request.params;
      const fields = pickRecordFields(resource, request.body);
      const validationError = validateRecordFields(resource, fields, false);
      if (validationError) return sendJson(response, 400, { error: validationError });

      const result = await store.applyRecord(resource, { id, ...fields }, request.body.expectedVersion);
      return sendJson(response, result.ok ? 200 : result.status, result);
    })
  );

  router.delete(
    "/records/:resource/:id",
    requireResource,
    requireRecordIdMatch,
    (request, response, next) => {
      if (!Number.isInteger(request.body?.expectedVersion) || request.body.expectedVersion < 1) {
        return sendJson(response, 400, { error: "expectedVersion is required for deletion." });
      }
      next();
    },
    asyncHandler(async (request, response) => {
      const result = await store.deleteRecord(
        request.params.resource,
        request.params.id,
        request.body.expectedVersion
      );
      return sendJson(response, result.ok ? 200 : result.status, result);
    })
  );

  return router;
}
