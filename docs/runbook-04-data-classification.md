# autopilot-v6 — Data flow and classification

## Personally identifiable information (PII)

**Reviewer notifications.** Autopilot uses member IDs and handles from challenge resources to look up opted-in reviewers’ email addresses. It deduplicates recipients by email and publishes a phase-change notification for each recipient through the Bus API. [phase-change-notification.service.ts](../src/autopilot/services/phase-change-notification.service.ts)

**Handling.** Treat the address and its association with a reviewer, challenge and phase as restricted PII. Use the challenge or phase reference when investigating delivery and omit recipient lists from general incident evidence.

## Data in motion

On challenge updates, read the persisted phase schedule. Register or replace the in-process timer for the applicable phase. When the timer fires, compare the current phase state with the intended transition. On restart, recovery enumerates active challenges and reconstructs outstanding work.

| Boundary | Data or operation | Handling |
| --- | --- | --- |
| Business data | Challenge identifiers, phase dates, reviewer assignments and action history | Internal operations and member-linked competition records. |
| Challenge and action storage | Phase times, challenge references, operator and transition outcome | Keep the action trail internal. Use the persisted schedule to rebuild process-local timers. |
| Kafka and notification consumers | Phase and challenge references | Propagate the minimum transition metadata required by the consumer. |
| Diagnostic record | Time, operation, status and redacted correlation reference | Internal operational data. Restrict access to any identifier that can be joined back to a person. |
| Authentication boundary | Credentials, tokens and signed capabilities used by this workload | Restricted. Keep values out of URLs shared for support, exports and scan evidence. |

## Persistence and disclosure

The HTTP operations controller uses JwtAuthGuard. Broker consumption uses the configured Kafka principal. Outbound service calls use a separate machine identity.

Use the classifications above as engineering handling guidance. The data owner supplies the applicable retention period and deletion schedule for each production store and export.

## References and evidence

- [prisma/autopilot.schema.prisma](../prisma/autopilot.schema.prisma) · [docs/SCHEDULER.md](../docs/SCHEDULER.md) · [src/autopilot/services/scheduler.service.ts](../src/autopilot/services/scheduler.service.ts) · [src/recovery/recovery.service.ts](../src/recovery/recovery.service.ts)
- [Architecture diagram](runbook-02-architecture.md)
- [Backup, recovery and disaster recovery](runbook-11-backup-recovery-dr.md)
