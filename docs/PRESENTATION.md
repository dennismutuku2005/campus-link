# CampusLink Presentation Outline

**Target duration: 13 minutes**

**Audience:** distributed-systems reviewers
**Format:** short presentation plus live application demonstration

## Slide plan

| Slide | Time | Talking points |
|---|---:|---|
| 1. CampusLink overview | 1:00 | Three campuses, shared student information, separate campus API processes, and one Atlas cluster |
| 2. Problem, users, and resources | 1:15 | Duplicate records, inconsistent updates, outage risk; administrator, registrar, examinations officer; students, courses, lecturers, results |
| 3. Distributed requirements | 1:15 | Resource sharing, role security, concurrency safety, availability, reliability, synchronization visibility, and scalability goals |
| 4. Architecture selection | 1:30 | Multi-tier client–server design; frontend `3000`, middleware `8080`, APIs `5001–5003`; why peer-to-peer was not selected |
| 5. Data distribution | 1:30 | Three logical databases in the same Atlas cluster; each holds all four resource collections; Atlas member replication differs from application database synchronization |
| 6. Communication and consistency | 1:45 | HTTP/JSON routing, MongoDB driver, one cross-database transaction, sync sequence, and version-based conflict response |
| 7. Conflict demonstration | 1:30 | Two updates use the same record version; one commits, one receives `409`; show the resulting version and sync sequence |
| 8. Fault-tolerance demonstration | 2:00 | Stop Campus B API; gateway routes through A/C; submit a change; restart B; explain that this is API failover, not an Atlas election |
| 9. Security and evaluation | 1:45 | Login, roles, HttpOnly cookie, internal bearer key, TLS/secret requirements; response time, throughput, availability, sync state, recovery time |
| 10. Limitations and conclusion | 0:30 | One Atlas cluster is not three geographic failure domains; backups and production authorization still require work |

**Total: 13 minutes.**

## Live demonstration checklist

Before the presentation:

1. Configure `.env` with a disposable Atlas cluster that supports multi-document transactions.
2. Ensure the three campus database names are unique and the Atlas user can read/write all three.
3. Set `SEED_DEMO_DATA=true` only when using an empty demonstration database.
4. Start each campus API, the middleware, and the frontend in separate terminals using the commands in the root README.
5. Confirm the dashboard shows all campus APIs online, all three database sequences synchronized, and Atlas status separately.
6. Prepare a non-production account for each role; do not show secrets in terminal output.

During the demonstration:

1. Sign in and open the student directory.
2. Edit one record and show its version increment plus synchronization across the three database views.
3. Show the role restriction by attempting an operation unavailable to the selected role.
4. Demonstrate a stale update with two requests based on the same record version; show one success and one `409 Conflict`. The backend integration test can be used if the UI workflow is not convenient.
5. Stop the Campus B API with **Ctrl+C** in its terminal. Show its API status change while A and C remain online.
6. Submit a test update through the dashboard and verify it appears in the Campus B database copy in Atlas Data Explorer.
7. Restart Campus B and explain that its application process recovers using the already-synchronized database.
8. State clearly that stopping an API process does not trigger or demonstrate Atlas replica-set election.

## Key diagram to present

Use the final-system and fault-tolerance diagrams in [the project report](./PRD.md). Emphasize that the campus APIs do not call each other directly: middleware routes requests, and Atlas transactions coordinate the campus database copies within one cluster.

## Questions to prepare for

- **Why use three databases?** To give each campus API a local logical data view and demonstrate synchronization; they remain within one Atlas transaction boundary.
- **What happens if two campuses update at once?** A version-conditional transaction allows one update and rejects the stale one with `409`.
- **What if one API stops?** The middleware routes via another healthy API, which can still transact across all three databases.
- **What if one campus database is unreachable?** The multi-database transaction fails closed; the service does not report partial success.
- **Is this geographic failover?** No. Separate local ports demonstrate process separation. Real geographic deployment needs campus hosts, secure WAN endpoints, and separate regional failure testing.
