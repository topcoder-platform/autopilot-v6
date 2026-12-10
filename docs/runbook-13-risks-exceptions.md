# autopilot-v6 — Known risks and security exceptions

## Operational risk

A healthy process can have an overdue timer. Compare the persisted phase time, action history and consumer lag before requesting a replay.

## Exception status

Formal acceptance requires the restricted Security exception register. No approval identifier, expiry or residual-risk sign-off for this scenario was established by this source review.

The expected public documentation route was unavailable to an unauthenticated reader at review time. See the [API reference](runbook-05-api-reference.md) for the observed status and source contract.

## Accountability

The service owner tracks mitigation and closure evidence. Security maintains any formal acceptance, affected environment and artifact, compensating control, review date and expiry. Confirm current status in that register for the audit period.

## References and evidence

- [docs/SCHEDULER.md](../docs/SCHEDULER.md) · [src/autopilot/services/scheduler.service.ts](../src/autopilot/services/scheduler.service.ts)
- [README.md](../README.md)
- [Vulnerability and patch management](runbook-12-vulnerability-patch-management.md)
