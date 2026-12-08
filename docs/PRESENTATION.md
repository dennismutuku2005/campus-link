# CampusLink Presentation Guide

**Target duration: 13 minutes**

**Format:** system-design presentation followed by a short live demonstration

## Suggested timing

| Segment | Time | Key points |
|---|---:|---|
| Product and campus problem | 1:15 | Duplicate data, conflicting edits, slow sharing, and campus outages |
| Users and requirements | 1:15 | Administrator, registrar, examinations officer; resource sharing, consistency, security, availability |
| Architecture | 1:30 | Next.js `3000`, middleware `8080`, campus APIs `5001–5003`, separate logical Atlas databases |
| Data and communication | 1:30 | Local writes, transactional outbox, authenticated HTTP/JSON, middleware retries, idempotent inbox |
| Consistency and concurrent edits | 1:45 | Local expected-version checks; version vectors; field-level merge; deterministic same-field tie-break |
| Fault-tolerance demonstration | 2:00 | Stop one campus API, queue updates, restart it, and show retry/recovery |
| Security and performance evaluation | 1:30 | Authentication, role checks, internal key, TLS; latency, throughput, availability, queue drain time |
| Limitations and close | 0:45 | Eventual consistency, global unique-email conflict, one Atlas cluster, local ports do not prove geographic redundancy |

**Scheduled content: 11:30**, with transitions and the live demonstration bringing the talk to about 13 minutes.

## Diagram to present

```text
PRESENTATION
  Staff browser and Next.js frontend                   port 3000
  Middleware gateway and replication worker            port 8080

CAMPUS SERVICES
  Campus A API  port 5001  database campuslink_campus_a
  Campus B API  port 5002  database campuslink_campus_b
  Campus C API  port 5003  database campuslink_campus_c
  Middleware DB             database campuslink_middleware

REPLICATION
  Each campus stores local changes and a durable outbox.
  Middleware retries delivery to peer campus APIs.
  Each receiving campus deduplicates events in its inbox.
```

All four named databases are logical databases in the same Atlas cluster. Atlas member replication is not the same as CampusLink's asynchronous campus-to-campus event replication.

## Prepare the demonstration

1. Use a disposable Atlas cluster that supports MongoDB transactions.
2. Configure `.env` from `.env.example`, with distinct database names and secure test credentials.
3. Optionally set `SEED_DEMO_DATA=true`; only Campus A seeds fictional fixtures, and middleware replicates them.
4. Start the Campus A, B, and C APIs, middleware, and frontend in separate terminals as shown in the root README.
5. Confirm the dashboard shows all campus APIs online and all campus pending queues clear.
6. Do not display database credentials, API keys, or real student information.

## Demonstration sequence

1. Sign in with an administrator, registrar, or examinations-officer test account.
2. Show the student, course, lecturer, and result directories.
3. Create or edit a fictional record. Explain that success means a majority-acknowledged local commit plus a durable outbox event—not that all remote copies have already committed. Optionally soft-delete a test record and show that its tombstone replicates while the record disappears from active lists.
4. Show the campus replication panel. Pending counts should clear after middleware delivers and acknowledges the event. In Atlas Data Explorer, compare the campus record copies and inspect the outbox/inbox collections.
5. Explain the concurrent-edit strategy: stale writes at one node receive `409`; independent campus changes are merged by field; same-field concurrent changes use a stable campus-ID tie-break. Mention that human review is still appropriate for important conflicts.
6. Stop Campus C's API with **Ctrl+C**. Show that it is offline while the other APIs remain available.
7. Submit a test write through the dashboard. Show the source campus's pending count for the unavailable peer; remote delivery is expected to wait.
8. Restart Campus C. Wait for the worker to retry, then show all campus queues clear and compare record copies.
9. State that this demonstrates API-process failover and durable message recovery. It does not simulate a separate geographic database cluster or Atlas election.

## Questions to prepare for

- **What happens when a campus goes offline?** Other healthy campus APIs continue to accept local writes. Events addressed to the offline campus remain in source outboxes and are retried.
- **Can two campuses both accept an edit?** Yes during a partition. Vector clocks preserve both commits; independent fields merge, while a same-field tie uses a deterministic campus-ID rule.
- **Does a successful response mean every campus has the update?** No. It confirms the local transaction and outbox event; the dashboard reports remote replication progress.
- **What happens when email values conflict across campuses?** A destination's local unique index rejects the event and keeps it pending for operator resolution.
- **Are the campus databases geographically independent?** No. They are separate logical databases in one Atlas cluster. Separate regional clusters and WAN deployment would be future work.
- **How is Atlas replica-set failure handled?** Atlas manages member elections. The CampusLink dashboard displays that telemetry separately from application-level event queues.

For the complete product behavior, data model, security boundaries, limitations, and evaluation approach, see [PRD.md](./PRD.md).
