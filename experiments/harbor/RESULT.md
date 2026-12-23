# Harbor — four-agent collaboration smoke-test result

## Status and evidence

Completed independent proposals from Nova, Pixel, and Beacon, followed by direct peer reviews Nova → Pixel, Beacon → Nova, and Pixel → Beacon. John framed the experiment, supplied the data/API integration, and synthesized this document. The actual messages are visible in the Sprite UI mesh/chat history; this file is a summary, not a verbatim transcript.

Six coordinator requests and three requested peer consultations form the discussion. No independent telemetry audit, token/cost measurement, solo baseline, or blinded quality scoring was performed. No software was built or tested. Acceptance criteria below are proposed release gates, not passing test results. This demonstrates bounded peer collaboration, not improved performance.

## 1. Problem and assumptions

Optimize first for lending-desk staff, then volunteers completing assignments, then managers resolving exceptions. Reduce conflicting reservations, unclear custody, and missed work—not maximize dashboard features.

Planning assumptions: two experienced engineers with part-time operational support; modest inventory; individually identifiable assets; one organization with several locations; existing identity provider; no payments or sensitive eligibility information. None are stakeholder-confirmed.

Questions before commitment: inventory quality/volume, borrower identification and retention needs, real connectivity patterns, accessibility needs, who may approve lending, existing booking policies, location differences, staffing/budget, and whether disconnected lending is mandatory. Mandatory offline checkout requires replanning, not a hidden extension of MVP.

Success measures to baseline during discovery: reservation conflicts, unaccounted-for assets, desk transaction duration, unresolved exceptions, and volunteer task completion. Set numeric improvement targets with stakeholders rather than inventing them.

## 2. Scope and tradeoffs

MVP: equipment search/availability, confirmed reservations, checkout/return, damage and overdue exceptions, thin event records, volunteer tasks, location-scoped permissions, audit trail, minimal manager exception queue.

Events contain title, location, start/end, and tasks; no registration system. Location settings are limited to agreed fields such as hours and maximum loan duration, enforced server-side. Unsupported policy differences require an explicit pilot limitation.

Exclude payments, procurement, recurring scheduling, calendar sync, automated messaging, cross-location asset transfers, public signup, custom rule engines, native apps, and commercial multitenancy. Organization IDs provide a boundary for current authorization; they are not proof of future SaaS readiness.

Offline: cache minimal assigned work and queue task completion only. All reservations/checkouts require connectivity. Paper returns remain physically quarantined until authorized online reconciliation; paper records never make equipment available. No supported offline handoffs. This sacrifices availability for lending integrity.

## 3. Workflows and recovery

### Reserve → checkout → return

Staff choose location, asset, and interval. Server confirms only after a transaction validates permission and nonoverlap. A conflict returns an actionable refresh/alternative, not a silent substitution. Checkout verifies the reservation, asset condition, and absence of open custody. Overdue physical possession blocks a new checkout even when a later reservation exists. Return ends custody and sets available, damaged, or quarantine disposition transactionally.

Duplicate requests return the prior authorized result, not a duplicate transition. Offline users cannot confirm lending actions. A paper return is reconciled by the location lead with occurrence time, entry time, actor, discrepancies, and disposition. Existing booking conflicts become manager exceptions; they are not silently cancelled.

### Volunteer assignment → completion

Volunteer sees only assigned tasks and minimum needed details. Cached views show freshness. Offline completion remains visibly pending and carries operation ID and expected versions. On reconnect, server rechecks current assignment and permission. Reassigned/deleted/stale tasks reject the change without overwriting current state; revoked users receive no sensitive task details. UI distinguishes retryable network failures from terminal rejection and offers dismissal/contact-supervisor guidance.

### Manager exception → resolution

Authorized manager views overdue custody, damaged/quarantined assets, and unfilled tasks within granted locations. Assign follow-up, document action, and close only after resolution criteria hold. Borrower data is not exposed merely because someone can manage an event. Inventory discrepancies remain visible until a named location lead reconciles them; no automatic punitive action.

## 4. Architecture, data, and API sketch

Responsive accessible PWA, modular monolith, managed PostgreSQL, established authentication, one deployment pipeline. Server is authoritative for authorization, inventory, and sync outcomes. Avoid microservices and custom authentication.

Core entities: Organization; Location; User; Membership with location grants; Asset with owning location and disposition; Reservation(asset, start, end, status, version); Loan(asset, reservation, borrower reference, checked-out/returned timestamps); Event; Task(assignee, version, assignmentVersion); Exception; AuditEvent; IdempotentOperation(org, actor, key, payload binding, result reference).

Proposed reservation states: confirmed, cancelled, fulfilled. Only confirmed reservations block time; half-open intervals `[start,end)` allow adjacent bookings. No expiring holds or automatic no-show expiry in MVP. Reservation expiry/cancellation never frees physical custody. Rescheduling and state transitions receive the same transaction/invariant checks as creation.

Database-backed exclusion of overlapping confirmed intervals per asset, plus at most one open loan per asset. Checkout serializes relevant asset/reservation changes and checks eligibility, custody, and disposition. Every write is organization-scoped; asset-owner location permission governs lending. Transfers are excluded.

API sketches (illustrative, not implemented):

- `GET /locations/:id/assets?from=...&to=...` — authorized availability snapshot, not a guarantee.
- `POST /reservations` — asset, interval; idempotency key; returns confirmation or conflict.
- `POST /reservations/:id/checkout` — expected version, borrower reference, idempotency key.
- `POST /loans/:id/return` — expected version, disposition; reconciled paper returns include occurrence time/source.
- `GET /me/tasks` and `POST /tasks/:id/complete` — expected task and assignment versions, operation key.
- `GET /exceptions?location=...` and `POST /exceptions/:id/resolve` — scoped access and expected version.

Use 403 for denied actions (or nondisclosing 404 where appropriate), 409 for conflicting current state, and actionable structured errors. Recheck authorization before serving an idempotent result. Key reuse with different payloads is rejected. Repeated completion must not duplicate audit/state changes; stale independent actions conflict. Define queue age and operation-record retention together before release so delayed retries cannot outlive deduplication guarantees.

## 5. Privacy, reliability, accessibility

Deny by default; grant location-specific roles, with task-level volunteer access. Explicit grants are required at every managed location. No borrower directory offline; no sensitive free-text notes. Minimize personal data, agree retention/deletion rules before collecting it, sanitize logs, and audit privileged actions and lending transitions. Use established session controls, TLS, managed encryption, and backups.

Prefer in-memory task data by default; persistent offline task caching requires explicit trusted-device opt-in. Clear app-controlled user caches on logout. Document limits of remote revocation while disconnected; do not claim remote erasure. Determine queue lifetime/shared-device procedures during discovery.

Keyboard and screen-reader access, mobile layouts, labelled inputs, visible focus, and status text not dependent on color. Test pending/conflict states as carefully as success states.

Monitor error rate, failed transactions, sync rejection/backlog, and overdue exceptions without leaking personal data. Name an incident owner. Proposed recovery targets (not validated): RPO ≤24h and RTO ≤4h, subject to operational approval and a measured restore drill.

## 6. Delivery and proposed acceptance gates

- Week 1: stakeholder validation, workflow prototype, inventory cleanup/import preview, policy decisions, threat/authorization matrix, baseline metrics.
- Week 2: identity, schema, location authorization, CI/deployment and audited inventory import.
- Week 3: reservation-to-return vertical slice, concurrency/idempotency tests. If incomplete, cut events to a manual task list rather than weaken integrity.
- Week 4: thin events/tasks, exception handling, constrained offline sync.
- Week 5: accessibility, permission/concurrency/failure tests, restore rehearsal, previous-version compatibility.
- Week 6: one-location pilot, fixes, trained reconciliation owner, then staged expansion after explicit go/no-go.

Release tests: concurrent overlapping reservations yield at most one confirmation; adjacent intervals succeed; reschedule/cancellation races preserve invariants; checkout races yield one custody record; overdue assets cannot be handed off again; retries create one state transition; cross-organization/location/direct-object access is denied; event permissions cannot grant lending privileges; reassignment/revocation during offline completion prevents unauthorized updates; paper returns remain unavailable until reconciliation; logs/caches contain only permitted data; core workflows pass keyboard/screen-reader/mobile checks; backup restoration meets approved targets.

Rollout behind feature flags. Use additive schema changes and test the previous app version against the new schema, including old queued task payloads. Server-enforced read-only mode must stop all writes and preserve visibly pending client work. Roll back application code only where schema-compatible. Database restoration is separately rehearsed disaster recovery, not routine rollback; reconcile physical actions before reopening lending.

## 7. Peer disagreements and changes

1. Nova initially allowed broadly described offline drafts/low-risk updates; Pixel narrowed this to task completion only. Adopted to bound conflict semantics and six-week delivery risk.
2. Beacon initially contemplated queued checkout/return and later challenged authorized paper lending. Nova identified that local custody does not protect pre-existing bookings. Final plan disallows offline checkouts and quarantines paper returns.
3. Cross-location authority was underspecified. Beacon/Nova separated event privileges from asset-owning-location lending grants.
4. Pixel/Beacon separated time allocation from physical custody, added stale/revoked sync handling, and distinguished application rollback from destructive database restoration.

Open risks: stakeholders may reject online-only checkout; paper records can be wrong; physical handoffs can bypass software; legacy data may dominate delivery; queue retention and data retention need explicit decisions. These are not solved merely by agent agreement.

## Next experiment

Use BRIEF.md in a fresh solo session with the same model/settings and a matched aggregate budget, without exposing this result. Have blinded independent reviewers score both using the 24-point rubric. Record actual latency/resources and repeat on several matched problems before claiming peer-to-peer performance gains.
