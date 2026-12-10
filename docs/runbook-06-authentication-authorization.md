# autopilot-v6 — Authentication and authorization

## Trust decision

The HTTP operations controller uses JwtAuthGuard. Broker consumption uses the configured Kafka principal. Outbound service calls use a separate machine identity.

## Verification

For an authorized sample, compare the source principal, allowed operation and destination identity. Verify that stored event state and downstream credentials belong to the intended environment. Retain the policy revision and outcome. Omit credentials, raw claims and personal identifiers from audit evidence.

## References and evidence

- [src/kafka/controllers/kafka.controller.ts](../src/kafka/controllers/kafka.controller.ts) · [src/auth/guards/jwt-auth.guard.ts](../src/auth/guards/jwt-auth.guard.ts) · [src/kafka/msk-iam.ts](../src/kafka/msk-iam.ts)
- [src/kafka/msk-iam.spec.ts](../src/kafka/msk-iam.spec.ts)
- [Data flow and classification](runbook-04-data-classification.md)
