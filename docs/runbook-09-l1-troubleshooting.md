# autopilot-v6 — L1 troubleshooting guide

## Initial triage

1. Record the UTC onset, affected operation, observed status and scope of impact. Identify the last successful request or event without collecting its payload.
2. Compare desired and running ECS task counts, deployment events and the latest task probe for `/health`. Determine whether the first failure coincided with a new task revision.
3. Track the oldest overdue phase, scheduler recovery outcomes, consumer lag and failures publishing transitions. Correlate by challenge and phase ID.

## Scheduled phase did not advance

A healthy process can have an overdue timer. Compare the persisted phase time, action history and consumer lag before requesting a replay.

If the affected state remains ambiguous, escalate to the service on-call with the revision, time window, correlation reference and dependency observations. Route suspected disclosure or incorrect authorization to Security through the restricted incident channel. Leave write retries, replay and rollback with the incident owner.

## Read-only ECS triage

With the production account and region selected, obtain the cluster and service from the linked target. This query returns rollout counts without fetching task environment values.

```bash
aws ecs describe-services --cluster "$ECS_CLUSTER" --services "$ECS_SERVICE" \
  --query 'services[].{desired:desiredCount,running:runningCount,pending:pendingCount,deployments:deployments[].[status,rolloutState,runningCount,desiredCount]}'
```

A healthy primary deployment with continuing business failures directs the investigation to the request or consumer path. Repeated task starts or a failed rollout directs it to the service events, stopped reason and application log stream.

## References and evidence

- [Production task probe](https://github.com/topcoder-platform/autopilot-v6/blob/c21163cd31bc13b28b2848da46b560e46a2e631e/deploy/prod-healthcheck.json)
- [docs/SCHEDULER.md](../docs/SCHEDULER.md) · [src/autopilot/services/scheduler.service.ts](../src/autopilot/services/scheduler.service.ts) · [src/recovery/recovery.service.ts](../src/recovery/recovery.service.ts)
- [Logging and monitoring](runbook-08-logging-monitoring.md)
- [Deployment and rollback](runbook-10-deployment-rollback.md)
- [Production target selection](https://github.com/topcoder-platform/autopilot-v6/blob/c21163cd31bc13b28b2848da46b560e46a2e631e/deploy/prod.json)
