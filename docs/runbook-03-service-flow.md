# autopilot-v6 — Service flow

## Processing sequence

1. On challenge updates, read the persisted phase schedule. Register or replace the in-process timer for the applicable phase.
2. When the timer fires, compare the current phase state with the intended transition. On restart, recovery enumerates active challenges and reconstructs outstanding work.

## Failure at the boundary

A healthy process can have an overdue timer. Compare the persisted phase time, action history and consumer lag before requesting a replay.

Track the oldest overdue phase, scheduler recovery outcomes, consumer lag and failures publishing transitions. Correlate by challenge and phase ID.

## References and evidence

- [docs/SCHEDULER.md](../docs/SCHEDULER.md) · [src/autopilot/services/scheduler.service.ts](../src/autopilot/services/scheduler.service.ts) · [src/recovery/recovery.service.ts](../src/recovery/recovery.service.ts)
- [L1 troubleshooting guide](runbook-09-l1-troubleshooting.md)
