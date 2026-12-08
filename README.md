# CampusLink Student Information System

CampusLink is a multi-campus student information system with separate backend processes for Campus A, Campus B, Campus C, and the middleware gateway. Each campus backend runs on its own port and reads from its own MongoDB Atlas database. A majority-acknowledged MongoDB transaction writes each change to all three campus databases as one atomic operation.

The project runs directly with Node.js. **Docker is not required.**

The full project report is [docs/PRD.md](./docs/PRD.md); the timed talk and demo sequence are in [docs/PRESENTATION.md](./docs/PRESENTATION.md).

## What the system includes

- A responsive Next.js dashboard for students, courses, lecturers, and examination results.
- Configured administrator, registrar, and examinations-officer accounts.
- Three independently running campus APIs and a separate middleware service.
- Three logical MongoDB databases in the same MongoDB Atlas cluster:
  - `campuslink_campus_a`
  - `campuslink_campus_b`
  - `campuslink_campus_c`
- Transactional cross-database writes with a shared sync sequence and version-checked updates.
- Health reporting for each API and each campus database.
- Routing to the remaining healthy campus APIs when one campus API process is stopped.

## Architecture

```mermaid
flowchart LR
  Browser[Browser] -->|port 3000| UI[Next.js frontend]
  UI -->|same-origin proxy| Gateway[Middleware :8080]
  Gateway -->|health-aware HTTP| APIA[Campus A API :5001]
  Gateway -->|health-aware HTTP| APIB[Campus B API :5002]
  Gateway -->|health-aware HTTP| APIC[Campus C API :5003]

  APIA -->|reads local database; transaction writes all three| Atlas[(One MongoDB Atlas cluster)]
  APIB -->|reads local database; transaction writes all three| Atlas
  APIC -->|reads local database; transaction writes all three| Atlas
  Gateway -->|health and replica-set telemetry| Atlas

  subgraph AtlasDatabases[Separate logical databases in the same cluster]
    DBA[(campuslink_campus_a)]
    DBB[(campuslink_campus_b)]
    DBC[(campuslink_campus_c)]
  end
  Atlas --- DBA
  Atlas --- DBB
  Atlas --- DBC
```

| Process | Default port | Purpose |
|---|---:|---|
| Next.js frontend | `3000` | Dashboard and browser UI |
| Middleware | `8080` | Sign-in, authorization, health checks, and campus API routing |
| Campus A API | `5001` | Reads Campus A's database; participates in cross-database transactions |
| Campus B API | `5002` | Reads Campus B's database; participates in cross-database transactions |
| Campus C API | `5003` | Reads Campus C's database; participates in cross-database transactions |

These are separate running processes, configured through one maintainable backend codebase. Each API has a separate local port and database identity. Atlas's own replica set is a separate layer from the three logical campus databases.

### How campus database synchronization works

Each campus database contains a copy of the four academic collections. A create or update runs in one MongoDB multi-document transaction that:

1. Inserts or updates the record in all three campus databases.
2. Uses the expected record version to reject stale writes.
3. Increments the `_campus_sync` sequence in all three databases.
4. Commits with majority write concern.

The dashboard and `/health` endpoint compare database reachability and sync sequences. A missing database or mismatched sequence is reported as degraded; the system does not report it as synchronized. Transactions span databases only within the same MongoDB deployment. Do not configure separate Atlas clusters for the three campus database names.

**Availability trade-off:** campus API processes can fail independently and the other APIs can continue serving data. A cross-database write requires all three databases to be reachable and in sync. The service fails the transaction rather than acknowledge a partial update if any copy cannot be written.

## Requirements

- Node.js 22 or later.
- npm.
- One MongoDB Atlas cluster with replica-set and multi-document transaction support.
- Atlas network access configured for the machine running the applications.
- An Atlas database user with `readWrite` access to all three campus databases.

## Configure MongoDB Atlas

1. Create one Atlas cluster that supports MongoDB multi-document transactions.
2. Create a database user with read/write privileges for `campuslink_campus_a`, `campuslink_campus_b`, and `campuslink_campus_c`. Use a separate application user, not an Atlas project-owner account.
3. Add the public egress IP address of your development machine under **Network Access**. Avoid `0.0.0.0/0` except for a temporary, isolated test.
4. Copy the Atlas Node.js connection string. Use the same `MONGO_URI` for each backend process.
5. To display replica-set member details, grant an appropriate monitoring role for `replSetGetStatus` (commonly `clusterMonitor` on `admin`). This permission is optional; the dashboard must show unknown telemetry when it is unavailable.

The three database names are logical databases inside one Atlas cluster. Atlas replicates cluster data at its database-member layer; CampusLink's multi-database transaction keeps the campus-level copies synchronized.

After starting the services, open **Atlas → Data Explorer** and inspect the three campus database names and their `students`, `courses`, `lecturers`, `results`, and `_campus_sync` collections. The dashboard's **Campus database copies** panel shows whether each database is reachable and whether the committed sync sequences agree; it is not just a generic API health check.

## Configure the application

Copy the example environment file at the repository root:

```powershell
Copy-Item .env.example .env
```

Set the values in `.env`:

| Variable | Required | Description |
|---|---:|---|
| `MONGO_URI` | Yes | Atlas `mongodb+srv://` URI for the shared cluster |
| `MONGO_DB_CAMPUS_A` | No | Campus A database name; defaults to `campuslink_campus_a` |
| `MONGO_DB_CAMPUS_B` | No | Campus B database name; defaults to `campuslink_campus_b` |
| `MONGO_DB_CAMPUS_C` | No | Campus C database name; defaults to `campuslink_campus_c` |
| `SEED_DEMO_DATA` | No | Set `true` to insert fictional sample records into each campus DB |
| `CAMPUS_NODES` | No | Middleware's comma-separated campus API URLs; local loopback ports are the default |
| `SESSION_SECRET` | Yes | Random session-signing secret, at least 32 characters |
| `INTERNAL_API_KEY` | Yes | Independent middleware-to-campus API key, at least 32 characters |
| `SIS_ADMIN_EMAIL` | Yes | Administrator sign-in email |
| `SIS_ADMIN_PASSWORD` | Yes | Administrator password, at least 12 characters |
| `SIS_REGISTRAR_EMAIL` / `SIS_REGISTRAR_PASSWORD` | Optional | Enable a registrar account when a password is configured |
| `SIS_EXAMS_EMAIL` / `SIS_EXAMS_PASSWORD` | Optional | Enable an examinations-officer account when a password is configured |
| `COOKIE_SECURE` | No | Set `true` when the browser is served over HTTPS; local default is `false` |

Generate a different secret for each secret value:

```powershell
node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"
```

Example Atlas URI format:

```text
mongodb+srv://<database-user>:<url-encoded-password>@<cluster-host>/?retryWrites=true&w=majority&authSource=admin
```

URL-encode special characters in the database username and password. Keep `.env` private and never commit it. The example database names must be distinct. Set `SEED_DEMO_DATA=false` for an existing or production dataset. Seeding inserts fictional records only when their IDs are absent; it does not overwrite existing records.

## Install dependencies

Run these commands once from the repository root:

```powershell
npm --prefix backend install
npm --prefix frontend install
```

## Start the application

Start each service in a separate terminal. Keep all four backend terminals and the frontend terminal running.

**Terminal 1 — Campus A API**

```powershell
npm --prefix backend run start:campus-a
```

**Terminal 2 — Campus B API**

```powershell
npm --prefix backend run start:campus-b
```

**Terminal 3 — Campus C API**

```powershell
npm --prefix backend run start:campus-c
```

**Terminal 4 — Middleware**

```powershell
npm --prefix backend run start:middleware
```

**Terminal 5 — Frontend**

```powershell
npm --prefix frontend run dev
```

Open [http://localhost:3000](http://localhost:3000). The middleware health report is at [http://localhost:8080/health](http://localhost:8080/health). The campus health endpoints are `http://localhost:5001/internal/health`, `http://localhost:5002/internal/health`, and `http://localhost:5003/internal/health`.

The backend launch scripts load the repository-root `.env` file and assign each campus its own default port and database. To override ports, set `CAMPUS_A_PORT`, `CAMPUS_B_PORT`, `CAMPUS_C_PORT`, and/or `MIDDLEWARE_PORT`; the middleware's default campus API URLs follow the three campus port settings. Keep all ports distinct. If you change `MIDDLEWARE_PORT`, also set `BACKEND_URL` in the frontend terminal before starting Next.js, for example `$env:BACKEND_URL = "http://localhost:8081"`.

The default `CAMPUS_NODES` values use `127.0.0.1` for a single-machine demonstration. For a geographically distributed deployment, set `CAMPUS_NODES` to the reachable campus API hostnames. The Node.js API uses HTTP locally; put an HTTPS reverse proxy or equivalent TLS termination in front of remote APIs, restrict network access, and keep the internal bearer key private.

## Demonstrate API failover

1. Start all five processes and sign in to the dashboard.
2. Confirm all campus APIs and all three campus databases appear healthy and synchronized.
3. Stop the Campus B API by pressing **Ctrl+C** in its terminal.
4. Refresh the dashboard or call `/health`; Campus B should show offline while A and C remain available.
5. Create or update a test record. The middleware routes the request through an available API; the API transaction still writes all three Atlas databases.
6. Restart Campus B with `npm --prefix backend run start:campus-b`. It reads its already-synchronized database copy when it returns.

Stopping a campus API demonstrates application-process failover. It does not stop or simulate the failure of an Atlas database member. Demonstrate Atlas elections only through an Atlas-supported test environment and describe its tier and configuration accurately.

## Data model and consistency

| Resource | Collection | Campus database copies |
|---|---|---|
| Students | `students` | A, B, and C |
| Courses | `courses` | A, B, and C |
| Lecturers | `lecturers` | A, B, and C |
| Examination results | `results` | A, B, and C |
| Transaction checkpoint | `_campus_sync` | A, B, and C |

Every academic record has an ID, version, and update timestamp. Student and lecturer email addresses are unique within each database. Writes check the current version and update every database in one transaction. If two users submit the same version, only one can commit; the other receives `409 Conflict`. Successful mutations return the list of campus database names included in the transaction.

The `campus` field identifies the record's academic campus; it does not limit where the replicated copy is stored. The system currently has no campus-specific record visibility rules.

## Accounts and access

- Sign-in accounts are configured through environment variables and their passwords are hashed with Node.js `scrypt`.
- Browser sessions use a signed, `HttpOnly`, `SameSite=Lax` cookie.
- Administrator can write all resources.
- Registrar can write students, courses, and lecturers.
- Examinations officer can write exam results.
- The middleware checks write permissions before forwarding a request. Campus APIs require the internal bearer key for data operations.

Accounts are environment-provisioned. Sessions are held in middleware memory, so restarting middleware signs users out. Campus/object-level authorization, user management, MFA/SSO, persistent sessions, audit history, and CSRF protections are not included. Do not use real student records until institutional privacy and access-control requirements are reviewed.

## API overview

The browser uses the middleware API through the Next.js same-origin proxy.

| Method | Path | Purpose |
|---|---|---|
| `POST` | `/auth/login` | Sign in |
| `POST` | `/auth/logout` | Sign out |
| `GET` | `/auth/me` | Read the current session |
| `GET` | `/health` | Campus API, database sync, and Atlas status |
| `GET` | `/api/summary` | Collection counts |
| `GET` | `/api/students` | List students |
| `GET` | `/api/courses` | List courses |
| `GET` | `/api/lecturers` | List lecturers |
| `GET` | `/api/results` | List results |
| `POST` | `/api/{resource}` | Create a record |
| `PUT` | `/api/{resource}/{id}` | Update a record with `expectedVersion` |

Expected errors include `400` invalid input, `401` unauthenticated, `403` insufficient role, `404` missing record, `409` stale version or duplicate ID/email, and `503` database or transaction unavailability.

## Tests and verification

Run backend tests:

```powershell
npm --prefix backend test
```

Run a frontend production build:

```powershell
npm --prefix frontend run build
```

The unit tests use an in-memory test double to exercise version conflicts, demo seeding, and copying writes to the three database views. The multi-process integration test requires a **disposable** Atlas cluster that supports transactions:

```powershell
$env:MONGO_TEST_URI = "mongodb+srv://<test-user>:<encoded-password>@<test-cluster>/?retryWrites=true&w=majority"
$env:MONGO_TEST_DB_NAME = "campuslink_integration_test"
npm --prefix backend test
```

The integration test creates `<prefix>_campus_a`, `<prefix>_campus_b`, and `<prefix>_campus_c` databases and writes synthetic test records. Remove those test databases from Atlas after the test. Do not point the integration test at production data. Mocks and tests do not prove Atlas elections or performance.

## Performance and operational evaluation

Measure, rather than assume, the following:

| Measure | How to obtain it |
|---|---|
| Request latency | Record request start and response time for reads and transactional writes at increasing concurrency |
| Throughput | Count successful operations per second while recording `409` and `503` responses |
| API availability | Compare health-check samples with healthy API count and uptime |
| Database synchronization | Compare the three `_campus_sync.sequence` values and observe the dashboard status |
| Failure recovery time | Stop one campus API and measure until requests succeed through another API |
| Transaction latency | Measure from mutation request to majority-acknowledged commit response |

Report Atlas tier, region, dataset size, number of concurrent clients, test duration, timeouts, and failed requests. No performance numbers are claimed until a benchmark is run.

## Repository layout

```text
backend/
  src/
    auth.mjs           Session authentication and role configuration
    run-service.mjs    Separate campus and middleware launch profiles
    seed.mjs           Fictional demo records and field allowlists
    server.mjs         HTTP APIs, gateway routing, and health endpoints
    store.mjs          Atlas databases, transactions, sync checkpoints
  test/
    auth.test.mjs
    distributed.test.mjs
    store.test.mjs
frontend/
  src/app/              Next.js dashboard and styles
docs/
  PRD.md                Project report and full system design
  PRESENTATION.md       Timed presentation outline and demo checklist
.env.example            Safe configuration template
README.md               Setup, operation, and verification guide
```

## Known limitations

- All three campus databases must be reachable and synchronized for a cross-database write to commit. This is intentionally fail-closed to prevent partial updates.
- All three databases live in one Atlas cluster; this is logical database separation, not three geographically independent clusters.
- Atlas replica-set failover and CampusLink cross-database transactions are different mechanisms.
- Automated backup, point-in-time recovery, restore drills, and production monitoring must be configured separately in Atlas.
- Real deployment requires HTTPS, secure cookie settings, secrets management, database/network least privilege, rate limiting, audit logging, and campus-level authorization.
