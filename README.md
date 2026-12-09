# CampusLink

CampusLink is a multi-campus student information system with a Next.js interface, three independently running Express.js campus APIs, and an Express.js middleware coordinator. The backend is written in JavaScript using ES modules. Each campus API writes to its own MongoDB Atlas database. Middleware asynchronously replicates committed changes between campus APIs using durable outboxes, retryable HTTP messages, and idempotent inboxes.

The product brief and design report are in [docs/PRD.md](./docs/PRD.md), with a timed presentation outline in [docs/PRESENTATION.md](./docs/PRESENTATION.md).

## Architecture

```text
STAFF WORKSPACE
  Browser and Next.js frontend                 port 3000
  Middleware gateway and replication worker    port 8080

CAMPUS SERVICES
  Campus A API    port 5001    database: campuslink_campus_a
  Campus B API    port 5002    database: campuslink_campus_b
  Campus C API    port 5003    database: campuslink_campus_c
  Middleware DB               database: campuslink_middleware

DATA PLATFORM
  One MongoDB Atlas cluster contains all four logical databases.
  Each campus API accesses its own campus database.
  Middleware stores node health and coordinates event delivery.
```

| Process | Default port | Database | Responsibility |
|---|---:|---|---|
| Next.js frontend | `3000` | None | Browser UI; no direct database access |
| Middleware | `8080` | `campuslink_middleware` | Sessions, role checks, routing, health monitoring, and replication coordination |
| Campus A API | `5001` | `campuslink_campus_a` | Local academic reads/writes, durable outbox, replicated-event inbox |
| Campus B API | `5002` | `campuslink_campus_b` | Local academic reads/writes, durable outbox, replicated-event inbox |
| Campus C API | `5003` | `campuslink_campus_c` | Local academic reads/writes, durable outbox, replicated-event inbox |

These are separate processes and logical databases within **one Atlas cluster**, not three independent Atlas clusters. The local ports demonstrate process separation; real campus sites need separately hosted services and secure network routes.

The backend uses Express routers for the public gateway API and protected campus-internal API. Routers, request validation, data stores, and service startup are kept in separate JavaScript modules under `backend/src/`.

## How asynchronous replication works

1. Middleware authenticates the user, checks their role, and forwards a write to one healthy campus API.
2. The campus API writes the record and a replication event to its own database in one majority-acknowledged MongoDB transaction. It returns success after this **local commit**; remote campuses do not block the response.
3. Middleware polls each campus outbox. It forwards pending events to the other campus APIs over authenticated HTTP/JSON.
4. Each destination applies an event and records its event ID in a local inbox transaction. Repeated delivery is safe: an already-applied event is acknowledged without applying it again.
5. After a successful destination response, middleware acknowledges that destination in the source outbox. Failed deliveries remain queued and are retried.

Each event carries a record snapshot, a per-campus version vector, and per-field logical timestamps. This allows different-field updates made concurrently at two campuses to merge. If the same field changes concurrently with equal logical time, the campus ID provides a deterministic tie-break. Local optimistic version checks reject stale edits on the campus receiving the request. This is **eventual consistency**, not a cross-campus atomic transaction; the dashboard shows pending event counts.

Student and lecturer email uniqueness is enforced within each campus database. Two disconnected campuses can temporarily accept the same email for different record IDs; the destination then rejects that event and keeps it pending for operator resolution. Review this limitation before using real records.

Records can also be soft-deleted with a version-checked `DELETE` request. The campus commits a tombstone and its outbox event together; peers hide the record after receiving the event. Tombstones prevent delayed updates from resurrecting deleted records and keep the record ID reserved.

## Requirements

- Node.js 22 or later and npm.
- One MongoDB Atlas cluster that supports multi-document transactions.
- An Atlas database user with `readWrite` access to all four logical databases.
- Atlas network access configured for each machine that runs a service.

## Configure MongoDB Atlas and the application

1. Create one Atlas cluster that supports transactions.
2. Create an application database user with `readWrite` access to:
   - `campuslink_campus_a`
   - `campuslink_campus_b`
   - `campuslink_campus_c`
   - `campuslink_middleware`
3. Add the public egress IP addresses of the machines running the services under Atlas **Network Access**. Avoid `0.0.0.0/0` except for temporary, isolated testing.
4. Copy the example environment file:

   ```powershell
   Copy-Item .env.example .env
   ```

5. Set `MONGO_URI` and unique secrets in `.env`. With the demo seed flags enabled, demo accounts are available without configuring staff account passwords. URL-encode special characters in the Atlas username and password. Keep `.env` private.

Generate secret values with:

```powershell
node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"
```

| Variable | Purpose |
|---|---|
| `MONGO_URI` | Atlas `mongodb+srv://` URI shared by backend processes |
| `MONGO_DB_CAMPUS_A/B/C` | Each campus API's local logical database |
| `MONGO_DB_MIDDLEWARE` | Middleware coordinator and node-health database |
| `SEED_DEMO_DATA` | Seeds three fictional students and related records on Campus A; middleware replicates them |
| `SEED_DEMO_USERS` | Enables the nine development-only demo logins below |
| `CAMPUS_NODES` | Optional comma-separated middleware target list; local ports are the default |
| `SESSION_SECRET` | Session-signing secret, at least 32 characters |
| `INTERNAL_API_KEY` | Middleware-to-campus bearer key, at least 32 characters |
| `SIS_ADMIN_EMAIL/PASSWORD` | Administrator account |
| `SIS_REGISTRAR_EMAIL/PASSWORD` | Optional registrar account |
| `SIS_EXAMS_EMAIL/PASSWORD` | Optional examinations-officer account |
| `COOKIE_SECURE` | Set `true` when the browser is served over HTTPS |
| `REPLICATION_INTERVAL_MS` | Optional middleware polling interval; defaults to `1000` |

Atlas replica-set topology telemetry may require a monitoring role for `replSetGetStatus`. This permission is optional; the dashboard shows unknown telemetry when it is unavailable.

### Development demo logins

The `.env.example` enables both demo seed flags. Campus A inserts the three students and related sample academic records into Atlas on startup; middleware replicates them to the other campus databases. Seeding is insert-only: existing records are never overwritten or deleted. The middleware also provisions these demo accounts at startup:

| Role | Email | Password |
|---|---|---|
| Administrator | `admin1@campuslink.local` | `AdminDemo01!` |
| Administrator | `admin2@campuslink.local` | `AdminDemo02!` |
| Administrator | `admin3@campuslink.local` | `AdminDemo03!` |
| Registrar | `registrar1@campuslink.local` | `RegistrarDemo01!` |
| Registrar | `registrar2@campuslink.local` | `RegistrarDemo02!` |
| Registrar | `registrar3@campuslink.local` | `RegistrarDemo03!` |
| Examinations officer | `exams1@campuslink.local` | `ExamsDemo01!` |
| Examinations officer | `exams2@campuslink.local` | `ExamsDemo02!` |
| Examinations officer | `exams3@campuslink.local` | `ExamsDemo03!` |

These are public development credentials, not private or production accounts. Set `SEED_DEMO_DATA=false` and `SEED_DEMO_USERS=false` before using real university data, then configure staff accounts with unique passwords of at least 12 characters.

## Install and start

Install dependencies from the repository root:

```powershell
npm --prefix backend install
npm --prefix frontend install
```

Run each command in its own terminal:

```powershell
npm --prefix backend run start:campus-a
npm --prefix backend run start:campus-b
npm --prefix backend run start:campus-c
npm --prefix backend run start:middleware
npm --prefix frontend run dev
```

Open [http://localhost:3000](http://localhost:3000). Middleware health is available at [http://localhost:8080/health](http://localhost:8080/health). The campus APIs expose internal health endpoints on ports `5001`, `5002`, and `5003`.

The launch scripts load the repository-root `.env` file. Port overrides are `CAMPUS_A_PORT`, `CAMPUS_B_PORT`, `CAMPUS_C_PORT`, and `MIDDLEWARE_PORT`; keep all five ports distinct. If middleware uses a non-default port, set `BACKEND_URL` for the frontend before starting it.

For campuses on separate hosts, set `CAMPUS_NODES` to their reachable API URLs, for example:

```text
campus-a=https://campus-a.example.edu,campus-b=https://campus-b.example.edu,campus-c=https://campus-c.example.edu
```

Use TLS termination, private network access, and a secret manager for remote deployments. The internal bearer key must remain private.

## Accounts and access

- Administrator: may write all four resources.
- Registrar: may write student, course, and lecturer records.
- Examinations officer: may write examination results.
- All authenticated roles can currently read all records.

Passwords are hashed with Node.js `scrypt`; browser sessions use a signed `HttpOnly`, `SameSite=Lax` cookie. Accounts are environment-provisioned and middleware sessions are held in memory. Campus-scoped read authorization, MFA/SSO, persistent sessions, audit history, and user administration are not implemented. Do not use real student records until institutional privacy and access-control requirements are reviewed.

## Demonstrate outage recovery

1. Start the five processes and sign in.
2. Confirm all three campus APIs and the middleware database are online, and campus pending queues are empty.
3. Stop one campus API with **Ctrl+C**. Middleware marks it offline and routes new requests through the remaining healthy APIs.
4. Create or update a test record. The write commits to the responding campus database and is queued for the offline campus.
5. Restart the stopped API. Middleware resumes delivery; the dashboard should show the pending queue clear after successful replication.
6. Inspect each campus database in Atlas Data Explorer to compare the record copies and the `_replication_outbox` / `_replication_inbox` collections.

The outbox and inbox are persistent in the campus databases. If a campus API is unavailable, middleware cannot poll that campus's outbox until its API returns. A middleware outage stops browser traffic and replication coordination, but it does not erase already committed campus outbox events.

## API and verification

The browser accesses middleware through the Next.js same-origin proxy:

| Method | Path | Purpose |
|---|---|---|
| `POST` | `/auth/login` | Sign in |
| `POST` | `/auth/logout` | Sign out |
| `GET` | `/auth/me` | Read current session |
| `GET` | `/health` | Campus API, database, replication-queue, and Atlas telemetry |
| `GET` | `/api/summary` | Resource counts from one healthy campus replica |
| `GET` | `/api/{students\|courses\|lecturers\|results}` | List one resource |
| `GET` | `/api/{resource}/{id}` | Read one record |
| `POST` | `/api/{resource}` | Locally commit and queue a new record |
| `PUT` | `/api/{resource}/{id}` | Locally commit and queue an update with `expectedVersion` |
| `DELETE` | `/api/{resource}/{id}` | Soft-delete with `expectedVersion` and replicate a tombstone |

Run backend tests and the frontend production build:

```powershell
npm --prefix backend test
npm --prefix frontend run build
```

The multi-process Atlas integration test is skipped unless `MONGO_TEST_URI` points to a **disposable** transaction-capable test cluster:

```powershell
$env:MONGO_TEST_URI = "mongodb+srv://<test-user>:<encoded-password>@<test-cluster>/?retryWrites=true&w=majority"
$env:MONGO_TEST_DB_NAME = "campuslink_integration_test"
npm --prefix backend test
```

The integration test creates `<prefix>_campus_a`, `<prefix>_campus_b`, `<prefix>_campus_c`, and `<prefix>_middleware` with synthetic data. Remove these test databases after testing. Never run this test against production records.

Useful evaluation measures include request p50/p95/p99 latency, successful requests per second, campus API availability, pending replication events and time-to-clear, and recovery time after restarting a campus API. Record Atlas tier/region, dataset size, concurrency, test duration, timeouts, and failures; no benchmark figures are claimed until measured.

## Project files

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
    server.js          Express startup, routing dependencies, and replication worker
    store.js           Local records, transactional outbox/inbox, and conflict merge
  test/
    auth.test.js
    distributed.test.js
    routes.test.js
    store.test.js
  package.json         Express and MongoDB dependencies and service commands
  package-lock.json    Locked backend dependencies
frontend/
  src/app/              Next.js dashboard and styles
docs/
  PRD.md                Product brief and system design
  PRESENTATION.md       Timed presentation and demo guide
.env.example            Safe configuration template
README.md               Setup and operator guide
```
