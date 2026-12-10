# autopilot-v6 — Architecture diagram

Schedules challenge phases and coordinates the side effects of opening and closing them. Kafka consumers, timers and startup recovery can all act on the same challenge.

```mermaid
flowchart LR
    inputNode["Kafka challenge events"] -.->|"consume"| serviceNode["autopilot-v6 on ECS"]
    httpOps["Authenticated operations client"] -->|"HTTP"| serviceNode
    serviceNode -->|"read phase state and record actions"| dep0["Challenge and Autopilot PostgreSQL"]
    serviceNode -.->|"publish phase transitions"| dep1["Kafka"]
```

CircleCI promotes an image digest to ECS. The production manifest identifies the service, task family and container-to-image mapping.

## References and evidence

- [docs/SCHEDULER.md](../docs/SCHEDULER.md) · [src/autopilot/services/scheduler.service.ts](../src/autopilot/services/scheduler.service.ts) · [src/recovery/recovery.service.ts](../src/recovery/recovery.service.ts)
- [Production target selection](https://github.com/topcoder-platform/autopilot-v6/blob/c21163cd31bc13b28b2848da46b560e46a2e631e/deploy/prod.json)
- [Restricted infrastructure evidence](https://github.com/topcoder-platform/v6-services-iac/blob/dee28e8a34b08f5c049c863f49560f96f01b7ae7/services/autopilot-v6/deploy/prod-baseline.json)
