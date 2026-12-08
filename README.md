# CampusLink — Distributed Student Information System

A classroom-ready distributed-systems demonstration: three independently running campus servers, a middleware/API gateway, and a Next.js web client. Each campus owns a persistent local replica. The gateway coordinates versioned writes, requires a majority for successful writes, serves reads from surviving replicas, and repairs stale replicas when they return.

## Run the five-container system

Requirements: Docker Desktop with Docker Compose v2.

```powershell
Copy-Item .env.example .env
# Edit .env and replace both example keys before using the demo.
docker compose up --build
```

Open [http://localhost:3000](http://localhost:3000), then sign in with the `SIS_API_KEY` value from `.env`. For a quick local-only classroom demonstration, the default key is `local-demo-key-change-me`.

The five containers are `campus-a`, `campus-b`, `campus-c`, `middleware`, and `frontend`. They use the same backend image for the three campus processes and the gateway process; each process has its own server, environment, and campus data volume. This keeps the demo reproducible while still showing independent distributed nodes.

Useful commands:

```powershell
docker compose ps
docker compose logs -f middleware
docker compose stop campus-b
docker compose start campus-b
docker compose down
```

Stop one campus and refresh the dashboard: the campus list shows it offline while reads and majority writes continue through the remaining two. Restore it and refresh a resource list to trigger replica repair. Volumes retain campus data across container restarts. `docker compose down -v` also deletes the demo's persistent data.

## Project layout

```text
frontend/                 Next.js dashboard and record editor
backend/src/server.mjs    Campus server and middleware gateway roles
backend/src/store.mjs     Atomic, per-campus JSON persistence and version checks
backend/src/seed.mjs      Sample students, courses, lecturers and results
backend/test/             Store, conflict, recovery and persistence tests
docker-compose.yml        Five isolated services and three persistent volumes
```

## 1. Problem analysis

Separate campus databases lead to duplicated records, stale copies, conflicting edits, slow inter-campus requests, and isolated data when a link or server fails. Manual reconciliation can also cause lost updates, expose records to unauthorized users, and make university-wide reporting unreliable.

| Concern | Design response |
|---|---|
| Users | Students (read their own records in a production extension), lecturers, campus registrars, examination officers, and central administrators |
| Shared resources | Student profiles, course catalogue, lecturer directory, examination results, and campus/node health |
| Distributed information | Every campus keeps a local copy of each resource; the gateway presents a consolidated view and propagates accepted changes |
| Main challenges | Concurrent edits, network partitions, unavailable nodes, replica lag, confidentiality, data sovereignty, and growth in users/campuses |

The included demo seeds the same sample dataset into each campus. In a real deployment, student/lecturer information should be partitioned or access-filtered by campus and protected by a university identity provider; the sample records and single shared demo key are not production data or authentication.

## 2. System requirements

### Functional

1. Authenticate a dashboard/API request before it can read or change academic records.
2. Read and search student, course, lecturer, and examination-result records across campuses.
3. Create and edit records through a single gateway API.
4. Reject stale concurrent updates using an expected record version; return an explicit conflict for refresh/retry.
5. Replicate accepted updates to a majority of campus nodes and report the number of acknowledgements.
6. Show live campus health and continue serving reads when at least one replica is available.
7. Repair unavailable or stale replicas from the newest record version after connectivity returns.
8. Persist each campus's data independently across container restarts.

### Non-functional

* **Availability and fault tolerance:** With three nodes, two acknowledgements form a write quorum; one unavailable campus does not prevent reads or quorum writes.
* **Consistency:** Optimistic version checks prevent lost updates; majority acknowledgements and read repair provide replicated, eventual convergence. A stale client receives HTTP 409 instead of silently overwriting new data.
* **Security:** Bearer-key authentication at the gateway; a separate internal service key; campus traffic isolated on a Docker network; CORS restricted to the UI origin; request bodies limited to 1 MB. Production deployment must add HTTPS, university SSO/RBAC, audit logs, encryption at rest, and managed secrets.
* **Scalability:** Gateway and campus roles are separate processes; campus nodes can be added by configuring `CAMPUS_NODES` and scaling storage/health checks. A production system should use a service registry and a database designed for concurrent writes.
* **Performance:** Campus requests have a bounded 2.5-second timeout; the gateway queries campuses concurrently and UI/API failures are surfaced rather than hidden.

## 3. Distributed architecture

**Selected architecture: multi-tier client–server with replicated campus services.** The browser is the presentation tier, the middleware is the coordination/API tier, and each campus process is a data/service tier. This is preferable to peer-to-peer for the practical because the gateway gives clients one endpoint, enforces authorization and write rules, and coordinates replicas. Campus servers remain independent and keep serving when a peer fails.

```text
┌──────────────────────┐       HTTPS in production / HTTP in local demo
│ Next.js web client   │ ──────────────────────────────────────┐
└──────────────────────┘                                      │
                                                              ▼
                                                   ┌────────────────────┐
                                                   │ Middleware / API   │
                                                   │ Auth · routing     │
                                                   │ quorum · versions  │
                                                   └─────────┬──────────┘
                                  internal HTTP/JSON ┌────────┼────────┐
                                                     ▼        ▼        ▼
                                               ┌─────────┐┌─────────┐┌─────────┐
                                               │Campus A ││Campus B ││Campus C │
                                               │server + ││server + ││server + │
                                               │local DB ││local DB ││local DB │
                                               └─────────┘└─────────┘└─────────┘
```

There are five Compose services/containers. The three campuses and middleware run the same backend image in different roles; the frontend has its own Next.js image. Each campus has a separate persistent volume.

## 4. Resource distribution

| Resource | Placement | Why |
|---|---|---|
| Student records | Replicated to all campuses; each copy has a campus attribute | Fast campus-local reads and continuity; versioned updates prevent silent overwrites |
| Course information | Replicated to all campuses | Shared catalog, frequently read, and relatively infrequently changed |
| Lecturer information | Replicated to all campuses | Cross-campus teaching and directory lookup remain available during outages |
| Examination results | Replicated to all campuses with record version checks | Supports authorized cross-campus review and backup; majority writes guard against a single stale copy |
| Campus-specific database files | Distributed: one independent persistent JSON file/volume per campus | Storage failure or stop of one campus does not stop the others |
| API coordination and demo access key | Centralized at middleware | One policy enforcement and conflict arbitration point for clients |

This all-replica layout is deliberately easy to demonstrate and is not the recommended way to store real sensitive student data. A production design can partition personally identifiable fields by home campus and replicate only the minimum required data.

## 5. Communication and coordination

The browser calls the middleware REST API using JSON over HTTP and a bearer access key. Middleware-to-campus calls use internal HTTP/JSON with a distinct service key over the private Compose network. Each campus exposes internal health and record endpoints. The gateway makes peer requests concurrently, applies timeouts, and synchronizes replicas after quorum writes or when a read discovers a returning campus. No direct campus-to-campus client protocol is needed in this small coordinator-based design.

```text
                         ┌─────────── Middleware ──────────┐
                         │ health probes / concurrent RPC  │
                         └──────┬────────────┬──────────────┘
                                │            │
                         HTTP/JSON       HTTP/JSON
                        + service key  + service key
                                │            │
Browser ── REST/JSON ──► Campus A ◄──────► Campus B
                          ▲  │               ▲
                          │  └── versioned ──┘
                          │       replication
                          └──────── Campus C

Client response: JSON over HTTP; 401 unauthorized, 409 conflict,
503 when quorum is unavailable.
```

## 6. Data consistency and concurrent updates

Every record carries a monotonically increasing `version` and `updatedAt`. When editing, the client submits the version it read. The gateway serializes writes to the same record, reads the latest available version, compares it with `expectedVersion`, increments the version, and sends a compare-and-set write to each reachable campus. The request succeeds only after a majority acknowledges. Stale campus replicas reject a compare-and-set; the gateway returns HTTP 409 to a client whose version is old. This is optimistic concurrency control, not last-write-wins.

**Example:** Campus A and Campus B both read student `STU-24001` at version 1. A saves first and the gateway commits version 2 to at least two of three replicas. B's version-1 update is rejected with 409 and the latest version is returned; the user reloads and reapplies the intended change. A later read repairs a lagging replica from the highest version. A production system should make this coordination durable (consensus-backed log/transactional database) and preserve an audit trail.

## 7. Fault tolerance and recovery

Each campus is an independent server and data volume. The gateway probes node health and uses request timeouts. With three replicas the write quorum is two; if a node fails, the remaining pair continue. Reads are served from surviving nodes; a read with no surviving nodes returns 503. If fewer than two nodes are available, writes return 503 rather than claiming a quorum commit. A successful write that does not reach every replica schedules a repair attempt; subsequent reads also reconcile lagging/offline copies from the highest version. Restarting a campus reloads its JSON file from its persistent Docker volume.

```text
             normal: quorum 2 of 3
          ┌─────────┐     ┌─────────┐
          │Campus A│     │Campus B│
          │online  │     │online  │
          └────┬────┘     └────┬────┘
               └──────┬────────┘
                      ▼
               ┌───────────┐           ┌─────────┐
               │Middleware │           │Campus C │
               │2 ACK = OK │           │offline  │
               └───────────┘           └────┬────┘
                                            │ restart + health check
                      read repair ──────────┘
                newest version copied to C
```

Compose volumes are persistence, not a backup strategy. Production should use scheduled encrypted backups, point-in-time recovery, tested restore drills, and replication across separate failure domains.

## 8. Security

* The gateway validates a bearer access key with a constant-time comparison. The frontend keeps the entered demo key in session storage and sends it only to the API.
* Middleware-to-campus requests use a separate internal bearer key; campus services are not published to the host and are reachable only on the private Compose network.
* CORS is restricted to `http://localhost:3000` in the Compose demo. The gateway enforces JSON requests and a 1 MB request-body limit.
* Set independent, long random values for `SIS_API_KEY` and `INTERNAL_API_KEY` in `.env`; do not commit `.env` or use the sample key outside a local demo.
* For real student records: use HTTPS/TLS, SSO (OIDC/SAML), role- and campus-scoped authorization, MFA for administrators, audit trails, secret rotation, encryption at rest, least privilege, retention rules, and privacy/regulatory review. The shared demo key is intentionally not per-user identity or role-based authorization.

## 9. Performance evaluation

| Measure | How to obtain it |
|---|---|
| Response time | Record client request start/end and report p50/p95/p99 for list, create, and update API calls under a fixed dataset and load. |
| Availability | Probe `/health` on a fixed interval; calculate successful probes / total probes, then repeat while stopping one campus container. |
| Throughput | Run a fixed-duration concurrent read/write load test and count successful requests per second; separately record 409 and 503 responses. |
| Network latency | Measure gateway-to-campus health/read round trips; compare normal, high-latency, and timed-out campus conditions. |
| Recovery time | Stop one campus, restore it, then measure from container health recovery until its record versions match the newest replica. |
| Scalability | Repeat the same load at increasing client concurrency and campus counts; compare p95 latency and successful operations per second. |

For a reproducible practical, record dataset size, client count, test duration, campus outage schedule, and all results; avoid reporting measurements from an unmeasured run.

## 10. Run tests and inspect APIs

Backend uses only Node.js built-ins:

```powershell
Set-Location backend
npm test
```

The tests cover optimistic conflict detection, stale-replica repair, and data persistence. After Compose starts, the unauthenticated health view is available at `http://localhost:8080/health`. Authenticated requests use:

```powershell
$headers = @{ Authorization = "Bearer local-demo-key-change-me" }
Invoke-RestMethod http://localhost:8080/api/students -Headers $headers
```

Example update with optimistic concurrency:

```powershell
$headers = @{ Authorization = "Bearer local-demo-key-change-me" }
$body = @{ name = "Updated Name"; email = "updated@university.edu"; program = "Computer Science"; campus = "Campus A"; year = 2; expectedVersion = 1 } | ConvertTo-Json
Invoke-RestMethod -Method Put -Uri http://localhost:8080/api/students/STU-24001 -Headers $headers -ContentType "application/json" -Body $body
```

## 11. Presentation outline (10–15 minutes)

1. **Problem and requirements (2 min):** Explain isolated campus databases, duplicate records, consistency, and outage risks.
2. **Architecture and resource placement (3 min):** Show the five containers, gateway, per-campus data volumes, and replicated resources.
3. **Live system (3 min):** Sign in, switch resource tabs, edit a record, and show its version/replica acknowledgement.
4. **Concurrency (2 min):** Submit an old `expectedVersion` and demonstrate the HTTP 409 stale-update response.
5. **Failure and recovery (2 min):** Stop Campus B, show health and continued service, restart it, then show repair.
6. **Security and evaluation (1–3 min):** Explain demo-key limitations, production controls, and the measurements you would collect.
