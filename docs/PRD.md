# CampusLink — Product Requirements and System Design

| Document control | Value |
|---|---|
| Product | CampusLink Student Information System |
| Version | 2.0 |
| Updated | 8 December 2026 |
| Status | Product and technical design |
| Database | MongoDB Atlas; three campus databases in one cluster |
| Runtime | Separate Node.js processes; Docker is not required |

This document defines the CampusLink system, its distributed design, operating model, and verification plan. It describes the intended behavior and identifies limitations that must be resolved before production use. Performance values are targets or evaluation methods, not measured results.

## 1. Executive summary

CampusLink is a web-based student information system for three university campuses. The Next.js frontend connects to a middleware gateway. The gateway authenticates users and routes data operations to three separately running campus APIs:

| Process | Default port | Campus database |
|---|---:|---|
| Campus A API | `5001` | `campuslink_campus_a` |
| Campus B API | `5002` | `campuslink_campus_b` |
| Campus C API | `5003` | `campuslink_campus_c` |
| Middleware | `8080` | Uses Campus A database for cluster telemetry |
| Next.js frontend | `3000` | No direct database access |

The three campus databases are separate logical databases in the **same MongoDB Atlas cluster**. Each contains a copy of the student, course, lecturer, and examination-result collections. Create and update operations run in a MongoDB multi-document transaction that writes all three copies and increments a synchronization sequence in each database. Writes use majority acknowledgement. A failed or partial transaction is not reported as a successful update.

The Atlas replica set provides database-member replication and elections. CampusLink's transaction provides cross-database campus synchronization. These are separate layers and must not be presented as the same mechanism.

## 2. Problem analysis

### 2.1 Current problems addressed

When campuses maintain independent student systems without a synchronization design, the university can experience:

- Multiple records for the same student, course, or lecturer.
- Different values for the same record at different campuses.
- Lost changes when two users update a record concurrently.
- Slow manual reconciliation and delayed access to examination results.
- Campus service outages that prevent users from reaching shared records.
- Unclear responsibility for authorization, consistency, backup, and recovery.
- Difficulty measuring whether the campus services and stored copies are healthy.

### 2.2 Users

| User | Primary tasks | Current access |
|---|---|---|
| Administrator | Manage all academic resources and review system status | Read and write all four resources |
| Registrar | Maintain students, courses, and lecturer records | Read all resources; write students, courses, and lecturers |
| Examinations officer | Maintain examination results | Read all resources; write results |
| System operator | Start services, configure Atlas, observe health, and restore service | Environment and infrastructure access; no separate operator UI |

The current role model does not filter records by user or campus. Campus assignment shown in the UI is contextual information, not an authorization boundary.

### 2.3 Shared resources and distributed information

| Resource | Shared information |
|---|---|
| Student records | Identifier, name, university email, programme, campus, year |
| Course information | Identifier, name, department, credits, campus |
| Lecturer information | Identifier, name, university email, department, campus |
| Examination results | Identifier, student ID, course ID, grade, semester, campus |
| Operational state | Campus API availability, database availability, synchronization sequence, Atlas replica-set telemetry |

### 2.4 Distributed-environment challenges

- **Concurrent writes:** two campuses may submit changes based on the same old version.
- **Cross-database atomicity:** every campus database must receive a mutation, or none may be acknowledged as committed.
- **Partial outages:** an API process can fail while Atlas remains available; a campus database can be unreachable while the APIs remain up.
- **Stale reads:** local reads must not be presented as synchronized when database copies disagree.
- **Network latency and partitions:** timeouts can leave a client uncertain whether a transaction committed.
- **Identity and authorization:** shared data requires role checks and an internal service credential.
- **Operational transparency:** API health must not be confused with Atlas member health or campus database synchronization.
- **Scope limits:** the three campus databases reside in one cluster and are not three independent geographic failure domains.

## 3. Goals, scope, and requirements

### 3.1 Goals

1. Provide shared access to student, course, lecturer, and examination-result records.
2. Run each campus API independently on a separate local port.
3. Keep three logical campus databases synchronized for successful writes.
4. Reject stale or conflicting updates rather than silently overwrite data.
5. Continue routing through healthy APIs when one campus API process is stopped.
6. Make API status, campus database status, synchronization state, and Atlas telemetry visible.
7. Keep deployment and demonstration possible without Docker.

### 3.2 Functional requirements

| ID | Requirement | Acceptance evidence |
|---|---|---|
| FR-01 | Authenticate configured users and provide sign-out | Valid credentials issue a signed session; invalid credentials receive `401`; logout revokes the session |
| FR-02 | Enforce role-based write permissions on the server | Unauthorized role/resource combinations receive `403` |
| FR-03 | List, retrieve, create, and update the four academic resource types | API and UI return valid records and report missing records with `404` |
| FR-04 | Store a copy of every resource in each campus database | A committed write through one API can be read through all three APIs |
| FR-05 | Commit writes to all three campus databases atomically | A successful write acknowledges majority commit; a transaction failure produces no success response |
| FR-06 | Reject duplicate IDs, unique emails, and stale versions | Duplicate or stale updates return `409` |
| FR-07 | Detect API/database availability and synchronization state | `/health` and the dashboard distinguish offline, synchronized, mismatched, and unknown states |
| FR-08 | Route requests through available campus APIs | Stopping one campus API leaves the other APIs available to the gateway |
| FR-09 | Seed fictional demo data only when explicitly enabled | `SEED_DEMO_DATA=true` inserts fixtures; false leaves records unchanged |
| FR-10 | Expose Atlas replica-set telemetry only when the Atlas user permits it | Missing monitoring permission is shown as unknown, not as healthy or zero-lag |

### 3.3 Non-functional requirements

| Area | Requirement | Verification |
|---|---|---|
| Consistency | Every successful mutation is committed to all configured campus databases in one transaction | Compare record versions and `_campus_sync.sequence` values |
| Reliability | If a write cannot reach every campus database, abort and report a service error | Stop or restrict a test database and verify no success acknowledgement |
| Availability | If one campus API process fails while Atlas is reachable, route through another healthy API | Stop one local API and submit a read and write |
| Security | Keep Atlas URI and signing keys on the server; verify roles at middleware | Configuration review and negative authorization tests |
| Scalability | API processes remain independently deployable and the data model can be load-tested under increasing concurrency | Add a campus API process/port configuration and run a benchmark; horizontal autoscaling is not currently implemented |
| Performance | Collect p50/p95/p99 latency, throughput, and failure rates; do not claim values before measurement | Benchmark under a recorded Atlas tier, region, dataset, and concurrency |
| Observability | Report API process, database reachability, sync sequence, and Atlas topology separately | Inspect `/health` and dashboard during normal and degraded operation |

## 4. Selected distributed architecture

### 4.1 Architecture choice

CampusLink uses a **multi-tier client–server architecture**:

1. **Presentation tier:** Next.js browser UI on port `3000`.
2. **Middleware tier:** authentication, authorization, health checks, and campus API routing on port `8080`.
3. **Campus service tier:** three independent Node.js API processes on ports `5001`, `5002`, and `5003`.
4. **Data tier:** one MongoDB Atlas cluster containing three logical campus databases.

This is not a peer-to-peer architecture. Campus APIs expose application endpoints; Atlas hosts the data and transaction boundary. The campus servers are separate runtime processes, not separate source-code copies. Each process uses the same service implementation with campus-specific configuration.

### 4.2 Architecture diagram

```mermaid
flowchart LR
  Browser[Browser] -->|HTTP :3000| UI[Next.js UI]
  UI -->|same-origin rewrites| Gateway[Middleware :8080]
  Gateway -->|health-aware HTTP/JSON| A[Campus A API :5001]
  Gateway -->|health-aware HTTP/JSON| B[Campus B API :5002]
  Gateway -->|health-aware HTTP/JSON| C[Campus C API :5003]

  A -->|read A; transactional writes A+B+C| Atlas[(One Atlas cluster)]
  B -->|read B; transactional writes A+B+C| Atlas
  C -->|read C; transactional writes A+B+C| Atlas
  Gateway -->|health and topology| Atlas

  subgraph Logical databases
    DB_A[(campuslink_campus_a)]
    DB_B[(campuslink_campus_b)]
    DB_C[(campuslink_campus_c)]
  end
  Atlas --- DB_A
  Atlas --- DB_B
  Atlas --- DB_C
```

### 4.3 Communication

| From / to | Mechanism | Purpose |
|---|---|---|
| Browser ↔ Next.js | HTTPS in deployment; local HTTP for development | Render UI and keep browser calls same-origin |
| Next.js → middleware | HTTP/JSON proxy | Forward login, health, and academic API calls |
| Middleware → campus APIs | HTTP/JSON with an internal bearer key | Health probes and application operations |
| Campus APIs → Atlas | MongoDB Node.js driver over TLS | Local database reads, indexes, transactions, topology discovery |
| Atlas members ↔ members | Atlas-managed replica-set protocol | Database-member replication and election |
| Campus database A ↔ B ↔ C | MongoDB transaction initiated by a campus API | Atomic cross-database record and checkpoint writes within one cluster |

Middleware health-checks campus APIs concurrently. It uses round-robin ordering among healthy APIs. It retries failed reads where safe. It does not send an uncertain write a second time after losing the response; the UI is told to reload and check the record.

### 4.4 Three-campus communication diagram

```mermaid
flowchart LR
  Gateway[Middleware :8080]
  A[Campus A API :5001]
  B[Campus B API :5002]
  C[Campus C API :5003]
  Atlas[(MongoDB Atlas transaction boundary)]

  Gateway <-->|HTTP/JSON, health probes| A
  Gateway <-->|HTTP/JSON, health probes| B
  Gateway <-->|HTTP/JSON, health probes| C
  A -->|MongoDB driver| Atlas
  B -->|MongoDB driver| Atlas
  C -->|MongoDB driver| Atlas
  Atlas --> DB_A[(Database A)]
  Atlas --> DB_B[(Database B)]
  Atlas --> DB_C[(Database C)]
```

Campus A, Campus B, and Campus C share records through the Atlas transaction boundary. The campus APIs do not call each other directly; the middleware routes client requests and Atlas coordinates the atomic database transaction.

## 5. Resource distribution and database design

### 5.1 Distribution decision

| Resource | Storage model | Reason |
|---|---|---|
| Student records | Replicated to A, B, and C databases | Each campus API can read shared student data locally; transactional updates prevent partial copies |
| Course information | Replicated to A, B, and C databases | A shared catalogue is available across campuses |
| Lecturer information | Replicated to A, B, and C databases | Teaching staff can be referenced across campus workflows |
| Examination results | Replicated to A, B, and C databases | Authorized users at each campus can read current results |
| Authentication accounts | Centralized in middleware environment configuration | Current sign-in accounts are provisioned as environment variables |
| Atlas physical replication | Managed by Atlas | Atlas maintains its own cluster member copies and elections |

Each campus database contains these collections: `students`, `courses`, `lecturers`, `results`, and `_campus_sync`. Each academic record has a stable `_id`/`id`, integer `version`, and `updatedAt` timestamp. Campus assignment is a data attribute; it is not physical sharding.

### 5.2 Why use separate databases in one cluster?

- Gives each campus API a clear local database target for reads and a visible database identity.
- Allows the dashboard to show the three logical campus database names and sync checkpoints.
- Demonstrates cross-database transactions independently of Atlas's physical replica-set mechanics.
- Retains a shared Atlas transaction boundary.

This design does **not** isolate each campus into a separate Atlas cluster, region, account, or independent disaster-recovery boundary. Do not treat logical database separation as geographic database distribution.

## 6. Communication, synchronization, and consistency

### 6.1 Transaction protocol

For create or update, a campus API:

1. Validates the resource fields and record ID.
2. Starts a MongoDB transaction using snapshot read concern and majority+journaled commit concern.
3. Applies the insert or version-conditional update to all three campus databases.
4. Increments the `_campus_sync` sequence in all three databases.
5. Commits once; returns success only after the transaction commit succeeds.

The three databases must be in the **same Atlas cluster** because MongoDB transactions do not span separate clusters. Database names are configured separately through `.env`.

### 6.2 Concurrent update scenario

Suppose Campus A and Campus C read student version `7`.

1. Campus A submits an update with `expectedVersion: 7`.
2. Its transaction matches version `7` in all three databases, writes the new fields, increments each record to version `8`, and advances each sync sequence.
3. Campus C then submits an update with `expectedVersion: 7`.
4. The version condition no longer matches. Campus C's transaction aborts and the API returns `409 Conflict`.

If any campus database contains a different version, the transaction aborts rather than silently choosing one copy. The health endpoint also reports a sync-sequence mismatch as degraded. Administrators must investigate a mismatch; the application does not automatically overwrite a database to hide it.

### 6.3 Synchronization health

Each campus API health check:

- Pings all three configured campus databases.
- Reads the `_campus_sync` sequence from each database with majority read concern.
- Reports synchronized only when all databases are reachable and all three sequences match.

The middleware reports `online`, `synchronized`, the last agreed sequence, and each database status. Sequence equality is a synchronization checkpoint for writes made through this application; it is not a cryptographic proof that someone has not manually edited records outside the application. Do not modify the campus collections directly.

### 6.4 Failure outcomes

| Condition | Expected behavior |
|---|---|
| One campus API process unavailable | Middleware routes through a different healthy process |
| One campus database unavailable | Campus health is degraded; writes fail without partial success |
| Cross-database sequence mismatch | Campus API is not considered healthy for normal routing; investigate the mismatch |
| Two stale updates race | One commits; the other receives `409` |
| Atlas transaction/majority unavailable | Return a service error; do not fabricate acknowledgement |
| Client loses response after submit | Outcome may be uncertain; refetch the record before retrying |
| Atlas member failure | Atlas manages member health and election; app failover is a separate event |

## 7. Fault tolerance and recovery

### 7.1 Campus API failure

The middleware probes all configured API ports. If Campus B API stops:

1. Its health probe fails.
2. Middleware excludes it from routing.
3. Reads and writes go through Campus A or Campus C API.
4. Those APIs access the same Atlas cluster and transactionally write all three logical campus databases.
5. When Campus B restarts, it serves the already-synchronized Campus B database.

This provides application-process failover as long as Atlas remains available and synchronized.

### 7.2 Atlas database failure

Atlas manages its replica-set member replication and primary election according to the selected Atlas tier and topology. The MongoDB driver discovers topology changes. CampusLink does not manually elect a primary or simulate Atlas database members. If a transaction cannot satisfy required commit concerns, the operation fails or reports an uncertain outcome.

### 7.3 Backups and recovery

Atlas backup, point-in-time recovery, retention, and restore drills must be configured for the chosen Atlas tier and institutional policy. This application does not create database backups or automate restore. Before real records are used:

- Define RPO and RTO.
- Enable an appropriate Atlas backup policy.
- Test restoring a backup to a separate test environment.
- Document verification and recovery ownership.
- Never test restore or destructive operations on production data.

### 7.4 API failure illustration

```mermaid
flowchart LR
  Client[Authorized user] --> Gateway[Middleware gateway]
  Gateway -->|healthy| APIA[Campus A API :5001]
  Gateway -->|unavailable; excluded| APIB[Campus B API :5002 - offline]
  Gateway -->|healthy| APIC[Campus C API :5003]
  APIA -->|transaction| Atlas[(Atlas cluster)]
  APIC -->|transaction| Atlas
  Atlas --> DBA[(Campus A DB)]
  Atlas --> DBB[(Campus B DB)]
  Atlas --> DBC[(Campus C DB)]
```

The Campus B **API process** is unavailable in this example; its logical Atlas database remains reachable. Campus A or Campus C can still commit records to all three databases. If an Atlas database becomes unreachable instead, the transaction fails closed.

## 8. Security design

| Security property | Current design |
|---|---|
| Authentication | Environment-configured email/password accounts; password hashes use Node.js `scrypt` |
| Session | Signed, eight-hour `HttpOnly`, `SameSite=Lax` cookie; in-memory middleware session state |
| Authorization | Middleware checks administrator, registrar, and examinations-officer write scopes |
| Internal service access | Campus data endpoints require an independent bearer key of at least 32 characters |
| Confidentiality in transit | MongoDB Atlas driver uses TLS; enable HTTPS for browser and service traffic in deployment |
| Integrity | Request field allowlists, record version checks, transactions, unique indexes, majority commit |
| Secrets | Atlas URI, session secret, internal key, and passwords are environment values; `.env` is ignored |
| Database access | Atlas application user should have `readWrite` only for the three campus databases |
| Monitoring | Atlas `replSetGetStatus` requires an additional monitoring privilege; absence is reported as unknown |

### 8.1 Security gaps before production

- No persistent user directory, invitation workflow, password reset, MFA, or SSO.
- No record-level campus authorization; authenticated roles can currently read all resources.
- In-memory sessions are not shared across multiple middleware processes and are lost on middleware restart.
- No dedicated audit log or immutable record history.
- No configured rate limiting, formal CSRF token flow, or automated secret rotation.
- Local development uses HTTP and `COOKIE_SECURE=false`; production must use HTTPS and secure cookies.
- Real student data requires institutional privacy review, retention rules, least privilege, auditability, and a tested incident process.

## 9. User interface and system behavior

The dashboard provides:

- Sign-in and role-aware controls.
- Directories and search for students, courses, lecturers, and exam results.
- Create and edit forms with server-side validation.
- Conflict messages when a record version is stale.
- Separate views for campus API health, each campus database name/sequence, and Atlas replica-set telemetry.
- Unknown or degraded labels when the system cannot verify a status.

The browser never connects directly to MongoDB. Data requests pass through the same-origin Next.js proxy to the middleware.

## 10. API contract

### 10.1 Browser-facing middleware endpoints

| Method | Path | Purpose |
|---|---|---|
| `POST` | `/auth/login` | Authenticate and issue session cookie |
| `POST` | `/auth/logout` | Revoke current session |
| `GET` | `/auth/me` | Return signed-in user |
| `GET` | `/health` | Report campus API, campus database synchronization, and Atlas status |
| `GET` | `/api/summary` | Return resource counts |
| `GET` | `/api/{students\|courses\|lecturers\|results}` | List a resource |
| `GET` | `/api/{resource}/{id}` | Read one record |
| `POST` | `/api/{resource}` | Create and replicate a record |
| `PUT` | `/api/{resource}/{id}` | Update using `expectedVersion` |

### 10.2 Internal campus API endpoints

| Method | Path | Purpose |
|---|---|---|
| `GET` | `/internal/health` | Database reachability and sync checkpoint |
| `GET` | `/internal/summary` | Resource counts |
| `GET` | `/internal/records/{resource}` | List from the campus-local database |
| `GET` | `/internal/records/{resource}/{id}` | Read from the campus-local database |
| `POST` | `/internal/records/{resource}` | Transactional create across campus databases |
| `PUT` | `/internal/records/{resource}/{id}` | Transactional, version-checked update |

Internal resource endpoints require the `INTERNAL_API_KEY` bearer token.

### 10.3 Error behavior

| HTTP status | Meaning |
|---|---|
| `400` | Invalid fields, ID, or missing `expectedVersion` |
| `401` | Missing/invalid session or internal bearer key |
| `403` | Role cannot write the requested resource |
| `404` | Requested record does not exist |
| `409` | Duplicate ID/email or stale record version |
| `503` | No healthy campus API, database unavailable, or transaction unavailable |

If a transaction commit response is lost, the operation's outcome can be uncertain. The client must reload the record before another update.

## 11. Performance evaluation plan

| Measure | Collection method |
|---|---|
| Response time | Timestamp each request; report p50, p95, and p99 separately for reads and writes |
| Throughput | Count successful CRUD operations per second at fixed concurrency |
| Network latency | Measure middleware-to-campus API round trips and API-to-Atlas command duration |
| Availability | Sample `/health`; calculate healthy API, database, and synchronized-database percentages independently |
| Failure recovery time | Stop one campus API; time until the next successful request through another API |
| Transaction latency | Measure from mutation request to majority-acknowledged transaction response |
| Conflict rate | Count `409` responses under concurrent versioned updates |
| Synchronization state | Record all three `_campus_sync.sequence` values and time to detect any mismatch |
| Scalability | Repeat the same benchmark with increasing concurrent clients and dataset sizes |

Every benchmark report should state Atlas cluster tier, region, Node.js version, dataset size, client concurrency, test duration, timeouts, retries, and failed requests. No performance threshold is claimed to have been measured by the current project.

## 12. Configuration and operation

Configuration is kept in the repository-root `.env` file. Start processes in separate terminals:

```powershell
npm --prefix backend run start:campus-a
npm --prefix backend run start:campus-b
npm --prefix backend run start:campus-c
npm --prefix backend run start:middleware
npm --prefix frontend run dev
```

Each command runs in its own terminal; do not paste all five commands into one foreground terminal. The API processes use ports `5001`, `5002`, and `5003`; middleware uses `8080`; frontend development uses `3000`.

See the root [README](../README.md) for Atlas setup, environment variables, dependency installation, test commands, failover demonstration, and troubleshooting.

## 13. Testing and acceptance plan

### Unit tests

- Authentication, invalid credentials, session issuance, logout, and configuration validation.
- Demo data seeding and public record serialization.
- Version increment and stale-version rejection.
- Duplicate record rejection and field allowlists.
- Writes visible through the independent in-memory campus database views.
- Sync-sequence agreement and mismatch status.

### Atlas-backed integration test

The optional integration test starts three campus APIs and the gateway as separate local processes. It verifies sign-in, authorization, writes across all three Atlas databases, concurrent version conflict handling, API process failure and recovery, and reading the stored record through another campus API. It requires a disposable Atlas test cluster that supports multi-document transactions and the `MONGO_TEST_URI` variable.

### Acceptance checklist

- [ ] Each service starts on its documented port without Docker.
- [ ] All three campus databases report reachable and synchronized.
- [ ] A write through any campus API appears in all three databases.
- [ ] Concurrent writes with the same version cannot both commit.
- [ ] One stopped campus API does not prevent operations through the remaining APIs.
- [ ] A database outage or sync mismatch is shown as degraded and does not receive a false success.
- [ ] Role restrictions are enforced by the middleware.
- [ ] Atlas member telemetry is reported separately from API and database-copy status.
- [ ] Atlas backup and recovery settings are configured and restore-tested before production.

## 14. Deployment boundaries and roadmap

Current scope is a development/demo deployment on one machine with separate local processes and one remote Atlas cluster. Running processes on separate ports demonstrates service separation; it does not simulate geographic network partitions, independent campus power/network failures, separate Atlas clusters, or institutional disaster recovery. For remote sites, configure `CAMPUS_NODES` with the campus API hostnames and place TLS termination and network controls in front of the HTTP campus services.

Production planning should add:

1. User provisioning, MFA/SSO, persistent shared sessions, and campus-level record authorization.
2. HTTPS termination, formal CSRF protection, rate limiting, centralized secret management, and rotation.
3. Immutable audit history, retention policy, and change attribution.
4. Atlas backup policy, restore automation, and tested RPO/RTO.
5. Structured metrics, alerting, tracing, and a measured capacity plan.
6. A reviewed migration tool for existing student databases and a controlled reconciliation procedure.

## 15. Final system design

The system implements **Campus A ↔ Campus B ↔ Campus C** as shared, synchronized sites. The arrows represent information sharing through the middleware and common Atlas transaction—not direct campus-to-campus API calls.

```mermaid
flowchart LR
  Browser[Authorized campus users] --> UI[Next.js :3000]
  UI --> Gateway[Middleware :8080]
  Gateway <-->|health-aware requests| A[Campus A :5001]
  Gateway <-->|health-aware requests| B[Campus B :5002]
  Gateway <-->|health-aware requests| C[Campus C :5003]

  A -->|local reads; multi-database transaction writes| Atlas[(One MongoDB Atlas cluster)]
  B -->|local reads; multi-database transaction writes| Atlas
  C -->|local reads; multi-database transaction writes| Atlas
  Gateway -->|database status and Atlas telemetry| Atlas

  Atlas --> DBA[(campuslink_campus_a)]
  Atlas --> DBB[(campuslink_campus_b)]
  Atlas --> DBC[(campuslink_campus_c)]
```

| Design concern | Final decision |
|---|---|
| Distributed resources | Students, courses, lecturers, and results are copied to all three campus databases |
| Communication | Browser to Next.js same-origin proxy; middleware to campus APIs over HTTP/JSON; services to Atlas through the MongoDB driver |
| Storage | Three separate logical Atlas databases in one cluster; each API reads its own campus database |
| Replication | A majority-acknowledged transaction writes each mutation and its sync checkpoint to all campus databases; Atlas independently replicates cluster data |
| Synchronization | Expected record version, atomic transaction, and matching `_campus_sync.sequence` values |
| Fault tolerance | Middleware detects failed campus API processes and routes through a healthy API; Atlas provides database-member failover |
| Security | Signed HttpOnly sessions, role checks, internal bearer key, Atlas TLS, environment-held secrets, least-privilege database access |
| Recovery | Atlas backups and restore drills must be enabled and tested separately; CampusLink does not claim to implement backup automation |
| Geographic limitation | Local ports simulate independent campus services, not geographically separated networks. Deploy each process at its campus host and configure `CAMPUS_NODES` with reachable endpoints behind TLS termination for a real WAN demonstration |

This design supports resource sharing, concurrency control, service communication, transparency, consistency, and API-process fault tolerance. It does not claim independent regional database failure isolation because the three logical databases share one Atlas cluster.

## 16. Repository structure

```text
backend/
  src/
    auth.mjs           Session authentication and role configuration
    run-service.mjs    Campus-specific process and port configuration
    seed.mjs           Demo data and field allowlists
    server.mjs         Middleware and campus HTTP APIs
    store.mjs          Atlas database transactions and synchronization checks
  test/
    auth.test.mjs
    distributed.test.mjs
    store.test.mjs
frontend/
  src/app/              Next.js UI and styles
docs/
  PRD.md                Project report and full system design
  PRESENTATION.md       Timed 10–15 minute presentation outline
.env.example            Safe environment-variable template
README.md               Setup and operator guide
```
