# autopilot-v6 — Service overview

Schedules challenge phases and coordinates the side effects of opening and closing them. Kafka consumers, timers and startup recovery can all act on the same challenge.

CircleCI promotes an image digest to ECS. The production manifest identifies the service, task family and container-to-image mapping.

Reviewed against [`develop@d37c2013`](https://github.com/topcoder-platform/autopilot-v6/tree/d37c2013b5632e49a01f7f38c6b30008433a76ed) and [`master@c21163cd`](https://github.com/topcoder-platform/autopilot-v6/tree/c21163cd31bc13b28b2848da46b560e46a2e631e) on 10 December 2026. The release job identifies the artifact deployed for a particular run.

## Runbook

- [Architecture diagram](runbook-02-architecture.md)
- [Service flow](runbook-03-service-flow.md)
- [Data flow and classification](runbook-04-data-classification.md)
- [API and Swagger reference](runbook-05-api-reference.md)
- [Authentication and authorization](runbook-06-authentication-authorization.md)
- [Secrets and certificate management](runbook-07-secrets-certificates.md)
- [Logging and monitoring](runbook-08-logging-monitoring.md)
- [L1 troubleshooting guide](runbook-09-l1-troubleshooting.md)
- [Deployment and rollback](runbook-10-deployment-rollback.md)
- [Backup, recovery and disaster recovery](runbook-11-backup-recovery-dr.md)
- [Vulnerability and patch management](runbook-12-vulnerability-patch-management.md)
- [Known risks and security exceptions](runbook-13-risks-exceptions.md)

## References and evidence

- [README.md](../README.md) · [.nvmrc](../.nvmrc)
- [Production workflow](https://github.com/topcoder-platform/autopilot-v6/blob/c21163cd31bc13b28b2848da46b560e46a2e631e/.circleci/config.yml) · [Production target selection](https://github.com/topcoder-platform/autopilot-v6/blob/c21163cd31bc13b28b2848da46b560e46a2e631e/deploy/prod.json) · [Production deployment job](https://app.circleci.com/workflow/3720b9bb-4a3a-4c64-8cc4-b9b5799fa474/job/74452ac8-8c1d-478c-b7f7-ce389f0d1c62) · [Merged production PR](https://github.com/topcoder-platform/autopilot-v6/pull/103)
