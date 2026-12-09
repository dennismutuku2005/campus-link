# CampusLink
## Product brief and distributed-system design

> **A shared academic workspace that keeps working across independent campus services.**

| | |
|---|---|
| Product | CampusLink Student Information System |
| Document | Product brief, architecture, and verification plan |
| Data platform | MongoDB Atlas |
| Runtime model | Independent JavaScript ES module services using Express.js; no Docker |
| Consistency model | Node-local majority commit followed by asynchronous replication |

## Product intent

CampusLink gives university staff a common interface for students, courses, lecturers, and examination results across multiple campuses. The design prioritizes a campus's ability to accept local work even when another campus API is unavailable. A write is durable in the responding campus database before it is reported as successful; middleware then propagates it to other campus databases and exposes the remaining queue.

The demonstration runs separate services on one machine. Their local ports make process separation visible, but do not by themselves simulate real geographic distance, independent power/network failures, or separate regional database clusters.

## Users, information, and operational problem

| User or team | Need |
|---|---|
| University administrator | Maintain all academic resources and review service health |
| Registrar | Maintain student, course, and lecturer records |
| Examinations officer | Maintain examination results |
| Campus operations team | Configure nodes, monitor replication, and recover failed services |

Maintaining separate campus systems without coordinated replication can produce duplicate records, stale course details, delayed results, and contradictory student information. Simultaneous edits can overwrite one another; a campus outage can also interrupt access to shared records. CampusLink distributes student, course, lecturer, and result records, along with version metadata and replication events. Accounts and sessions are managed by middleware in the current release.

Campus ownership is represented by each record's `campus` field. The current system does not use this field as a read-authorization boundary.

## Product behavior and quality goals

### Functional requirements

| ID | Requirement |
|---|---|
| F1 | Authenticate environment-configured staff accounts or opt-in demo accounts and maintain a signed browser session. |
| F2 | Enforce administrator, registrar, and examinations-officer write scopes in middleware. |
| F3 | List, search, create, update, and soft-delete students, courses, lecturers, and examination results. |
| F4 | Commit each write to the receiving campus's local database and durable outbox in one transaction. |
| F5 | Deliver outbox events to peer campus APIs and retry failed deliveries after recovery. |
| F6 | Make replication delivery idempotent so retries do not apply the same event twice. |
| F7 | Detect stale local versions and deterministically merge concurrent updates from different campuses. |
| F8 | Report campus API availability, local database health, and pending replication in the dashboard and `/health`. |
| F9 | Route requests through healthy campus APIs when another campus API process is offline. |

### Non-functional requirements

| Quality | Target behavior | Evidence |
|---|---|---|
| Consistency | Eventual convergence after connectivity returns; local writes are majority-acknowledged with their outbox entry | Observe matching record copies and cleared queues |
| Availability | A campus API outage does not block requests routed through another healthy API | Stop one process and continue reading/writing |
| Reliability | Outbox entries survive process restarts; duplicate delivery is harmless | Restart middleware/API and replay an event |
| Security | Sessions, role checks, internal authentication, and TLS for remote service traffic | Negative authorization tests and deployment configuration review |
| Scalability | Add campus API nodes through explicit endpoint configuration; measure before claiming capacity | Repeat workload at increasing concurrency |
| Observability | Distinguish campus API health, pending application-level events, and Atlas member telemetry | Inspect dashboard and `/health` while healthy and degraded |

Response-time, throughput, uptime, and recovery targets are not claimed as achieved. The evaluation plan defines how to measure them.

## Architecture and service boundaries

CampusLink is a **multi-tier client–server system** with a middleware-coordinated replication layer. Browser clients never access MongoDB. Middleware owns browser authentication, authorization, routing, health monitoring, and the asynchronous replication loop. Campus APIs own their local academic data and the associated outbox/inbox.

Backend services use Express.js routers with JSON request parsing, centralized error handling, authenticated gateway routes, and bearer-key-protected campus routes. Source modules use `.js` with Node.js ES modules.

```text
PRESENTATION TIER
  Staff browser and Next.js frontend                   port 3000
  Browser requests are proxied through middleware.

COORDINATION TIER
  Middleware gateway, health checks, and replication   port 8080
  Coordinator database: campuslink_middleware

CAMPUS DATA TIER
  Campus A API  port 5001  local database campuslink_campus_a
  Campus B API  port 5002  local database campuslink_campus_b
  Campus C API  port 5003  local database campuslink_campus_c

DATA PLATFORM
  One MongoDB Atlas cluster hosts the four logical databases.
  Each campus API writes to its own campus database.
  Middleware coordinates durable event delivery between campus APIs.
```

| Process | Demonstration port | Local database |
|---|---:|---|
| Frontend | `3000` | None |
| Middleware | `8080` | `campuslink_middleware` |
| Campus A API | `5001` | `campuslink_campus_a` |
| Campus B API | `5002` | `campuslink_campus_b` |
| Campus C API | `5003` | `campuslink_campus_c` |

All four names are logical databases in the **same Atlas cluster**. Atlas's physical replica-set replication and elections are a separate layer from CampusLink's inter-campus replication. Three database names in one cluster are not equivalent to three separately hosted geographic failure domains.

### Communication and coordination

| Link | Mechanism | Purpose |
|---|---|---|
| Browser to Next.js | Same-origin web requests | UI and session-aware requests |
| Next.js to middleware | HTTP/JSON | Server-side application API and protection of backend secrets |
| Middleware to campus API | Authenticated HTTP/JSON with internal bearer key | Health probes, user requests, outbox polling, event delivery, and acknowledgements |
| Campus API to local Atlas database | MongoDB Node.js driver over TLS | Local read, write, and transaction |
| Atlas members | Atlas-managed replica-set protocol | Database-member replication and elections |

The middleware polls each configured campus outbox, forwards each pending event to the named peers, then acknowledges successful delivery at the source. Delivery is at-least-once: the middleware may retry after a timeout or crash. Destination inbox records make event processing idempotent. The campus APIs do not call one another directly.

## Where records live

| Resource | Application distribution | Reason |
|---|---|---|
| Students | Replicated in Campus A, B, and C databases | All campus services need a shared student view |
| Courses | Replicated in Campus A, B, and C databases | Course information is shared across locations |
| Lecturers | Replicated in Campus A, B, and C databases | Enables cross-campus academic workflows |
| Examination results | Replicated in Campus A, B, and C databases | Authorized examination staff need current results |
| Outbox | Local to the originating campus database | A local write and its replication obligation commit atomically |
| Inbox | Local to each destination campus database | Records already-applied event IDs for retry deduplication |
| Middleware node status | `campuslink_middleware` | Persists the latest observed campus health |
| Staff accounts | Middleware process configuration | Environment-provisioned identities; optional demo accounts are loaded at startup |

Each campus database contains `students`, `courses`, `lecturers`, `results`, `_replication_outbox`, and `_replication_inbox`. The middleware database contains `_campus_node_status`. Student and lecturer email addresses have a unique index within each campus database. That unique index cannot enforce a global constraint while sites are disconnected.

## A record change from commit to convergence

| Stage | Operation |
|---:|---|
| 1 | Staff submits an authenticated change and expected record version. |
| 2 | Middleware checks the user's role and validates the fields. |
| 3 | Middleware selects a healthy campus API and forwards the request. |
| 4 | That campus commits the record and event to its local database in one majority-acknowledged transaction. |
| 5 | The user receives local success while remote replication remains pending. |
| 6 | Middleware polls the source outbox and sends the event to peer campus APIs. |
| 7 | Each peer merges the event and stores its event ID in a local inbox transaction. |
| 8 | Middleware acknowledges successful destinations at the source outbox; failed destinations remain queued for retry. |

The outbox and academic record are stored in the same local transaction. A successful response means that the local write and replication obligation were committed with majority write concern; it does **not** claim all campus databases have already converged. The response includes a local acknowledgement and pending replication status. The dashboard reports queue depth and campus state.

### Concurrent edits and conflict behavior

For ordinary edits, a client submits the version it read as `expectedVersion`. The receiving campus API compares it with that campus's current version and returns `409 Conflict` if it is stale.

Two campuses may be temporarily disconnected and both accept edits to the same record. Each record carries a version vector with one counter per campus and per-field logical timestamps:

1. A destination merges each version-vector component using the maximum observed counter. The public record version is the sum of those counters, so it increases to include both independent commits.
2. Fields changed independently are merged separately, preserving both values.
3. If both events changed the same field at equal logical time, the lexically greater stable campus ID wins. This deterministic tie-break ensures replicas converge, but it does not replace human review for business-critical disagreements.
4. An event that violates a destination's unique email constraint is not acknowledged. It remains pending and is logged for operator resolution; the application does not silently discard it.

Deletes require the client's expected record version. A successful delete marks the record as a tombstone in the same local transaction as its outbox event. Campus APIs omit tombstones from normal reads and lists; replicas preserve the marker when merging events, so delayed older snapshots cannot resurrect a deleted record. The identifier and any unique email remain reserved; restoration and reuse are not supported by this release.

This design intentionally trades immediate cross-campus consistency for local write availability during a peer outage. Reads are served by a healthy campus replica and can be stale until its queue catches up.

## Failure handling and recovery

| Site | State during Campus C outage |
|---|---|
| Middleware | Routes user requests through the healthy campus APIs and retries queued deliveries. |
| Campus A and Campus B | Continue local reads/writes; their outboxes retain events awaiting Campus C. |
| Campus C API | Offline and excluded from routing. |
| Campus C database | Retains previously committed data and its inbox. The API resumes event processing after restart. |

| Failure | Expected behavior |
|---|---|
| One campus API process is stopped | Middleware excludes it from routing. Other reachable campus APIs continue serving their local data. |
| A destination campus API is offline | Source outbox entries remain pending; middleware retries on later polling cycles. |
| A source campus API is offline after committing | Its outbox remains in its Atlas database; the worker can poll it after the API returns. |
| Middleware restarts | Campus outboxes retain delivery work; event IDs make retry safe. Middleware sessions are lost because current session state is in memory. |
| A campus database is unavailable | That node cannot serve local requests or commit writes. Other campus databases continue to serve available local work. |
| Middleware database is unavailable | Browser gateway reports degraded health; local campus data/outboxes remain intact, but gateway coordination needs recovery. |
| Atlas cluster is unavailable | Campus APIs cannot commit or read local data; local majority durability depends on Atlas availability. |
| Atlas member fails | Atlas handles its own replica-set election/recovery; restarting a CampusLink API is not an Atlas election. |
| Duplicate email appears at separate sites | Destination rejects the conflicting event and leaves it pending for manual resolution. |

Outbox/inbox persistence provides retry and deduplication, not backup. Configure Atlas automated backups, retention, point-in-time recovery, and tested restore procedures according to institutional RPO/RTO. Never conduct destructive restore tests against production.

## Security and privacy

| Control | Current behavior |
|---|---|
| Authentication | Environment-configured email/password accounts; Node.js `scrypt` password hashing |
| Browser session | Signed eight-hour `HttpOnly`, `SameSite=Lax` cookie; in-memory session state |
| Authorization | Middleware checks administrator, registrar, and examinations-officer write scopes |
| Internal API | Campus data/replication endpoints require a bearer key of at least 32 characters |
| Confidentiality | MongoDB driver uses TLS; remote browser and API links must use HTTPS |
| Integrity | Field allowlists, local expected-version checks, unique indexes, transactions, event IDs, and field stamps |
| Secrets | Atlas URI, account passwords, session secret, and internal key are environment values; `.env` must remain private |
| Database access | Application user should have `readWrite` on only the four CampusLink databases |
| Monitoring | Atlas replica-set telemetry is optional and displayed as unknown when unavailable |

The application currently lacks campus-scoped read authorization, persistent user management, MFA/SSO, persistent/shared sessions, audit history, rate limiting, a formal CSRF token flow, and automated secret rotation. Use synthetic data for demonstrations. Before real student information is introduced, complete institutional privacy, access-control, retention, audit, and incident-response reviews.

## Evaluation plan

| Measure | Collection method |
|---|---|
| Response time | Timestamp reads and local writes; report p50, p95, and p99 separately |
| Throughput | Count successful operations per second at fixed concurrency; include conflicts and failures |
| Availability | Sample `/health`; calculate middleware and each campus API's uptime independently |
| Replication lag | Record event commit and destination receipt times; report pending count and time-to-clear |
| Recovery time | Stop a campus API, measure detection and retry recovery after restart |
| Network latency | Measure middleware-to-campus API round trips and Atlas command durations |
| Conflict rate | Count stale-version responses and concurrent same-field merges |
| Scalability | Repeat controlled workloads with more clients, larger datasets, and configured nodes |

For each run, record Atlas tier/region, Node.js version, dataset size, concurrency, duration, retry policy, timeouts, and failures. Do not claim a performance target has been met until the benchmark has been run and reported.

## Running and reviewing the project

Configure `.env` using the root `.env.example`, then start each process in a separate terminal:

```powershell
npm --prefix backend run start:campus-a
npm --prefix backend run start:campus-b
npm --prefix backend run start:campus-c
npm --prefix backend run start:middleware
npm --prefix frontend run dev
```

Open [http://localhost:3000](http://localhost:3000). Set `SEED_DEMO_DATA=true` to create fictional fixtures at Campus A; the middleware will distribute them to B and C. Use Atlas Data Explorer to compare the four logical databases and observe outbox/inbox entries.

Automated checks:

```powershell
npm --prefix backend test
npm --prefix frontend run build
```

The optional multi-process integration test requires `MONGO_TEST_URI` pointed to a **disposable** Atlas cluster that supports transactions. It creates `<prefix>_campus_a`, `<prefix>_campus_b`, `<prefix>_campus_c`, and `<prefix>_middleware` with synthetic data. Remove these test databases after testing; never use production data.

### Acceptance evidence

- Each service starts on its documented port and connects only to its own logical database.
- Local writes commit an outbox event before returning success.
- Duplicate event delivery does not apply the same event twice.
- Independent concurrent field updates converge; same-field tie resolution is deterministic.
- Stopping a campus API does not prevent work through the remaining healthy APIs.
- The recovered API receives queued events and reports an empty pending queue when caught up.
- Unique-field replication conflicts remain visible as pending work rather than being reported as synchronized.
- Atlas topology health is not confused with application-level replication health.

## Boundaries and next increments

This project demonstrates resource sharing, independent processes, message passing, concurrency, eventual consistency, retries, fault detection, and security boundaries. It does not claim regional disaster recovery: the four logical databases share one Atlas cluster, and local processes are usually on one computer during the demo.

Recommended future work includes campus-scoped authorization, persistent identity and sessions, audit/event review workflows, conflict-resolution tooling, global unique-value allocation, multiple independent regional database deployments, backup/restore drills, and measured performance objectives.

## Project structure

```text
backend/
  src/
    routes/
      campus.js        Protected campus API endpoints
      gateway.js       Authenticated staff API endpoints
      helpers.js       Request validation, auth guards, and response helpers
    auth.js            Session authentication and role configuration
    coordinator.js     Middleware health-state persistence and Atlas telemetry
    run-service.js     Campus-specific ports, database names, and seed behavior
    seed.js            Fictional records and field allowlists
    server.js          Express startup and replication worker
    store.js           Local records, transactional outbox/inbox, and conflict merge
  test/
    auth.test.js
    distributed.test.js
    routes.test.js
    store.test.js
frontend/
  src/app/              Next.js dashboard and styles
docs/
  PRD.md                This product brief and distributed-system design
  PRESENTATION.md       Timed presentation and demo guide
.env.example            Safe configuration template
README.md               Setup and operator guide
```
