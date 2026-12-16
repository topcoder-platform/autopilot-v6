# Autopilot Service

autopilot operations with Kafka integration.

## Features

- **Event-Driven Scheduling**: Dynamically schedules phase transitions using `@nestjs/schedule`.
- **Kafka Integration**: Utilizes Kafka with JSON serialization for robust, lightweight messaging.
- **Challenge Data Integration**: Fetches live challenge data directly from the Challenge database using Prisma for resilient, low-latency access.
- **Recovery and Synchronization**: Includes a recovery service on startup and a periodic sync service to ensure data consistency.
- **Health Checks**: Provides endpoints to monitor application and Kafka connection health.
- **Structured Logging**: Uses Winston for detailed and configurable logging.

## Installation

### 1. Prerequisites

- Node.js 26.13.1 or newer in the Node 26 line (the repository uses 26.12.1)
- Docker and Docker Compose

The production and development container images run as the unprivileged
`app` user with UID and GID `10001`.

### 2. Environment Setup

Create a `.env` file in the root directory:

```bash
cp .env.example .env
```

Open the `.env` file and configure the variables for your environment. It is crucial to set valid Auth0 credentials.

   ```plaintext
   # -------------------------------------
   # App Configuration
   # -------------------------------------
   NODE_ENV=development
   PORT=3000
   LOG_LEVEL=debug
   LOG_DIR=logs
   # Enable file logging in production environments (default: false)
   # In development environments, file logging is enabled by default
   ENABLE_FILE_LOGGING=false

   # -------------------------------------
   # Kafka Configuration
   # -------------------------------------
   KAFKA_BROKERS=localhost:9092
   KAFKA_CLIENT_ID=autopilot-service
   KAFKA_CONNECTION_TIMEOUT=10000
   KAFKA_REQUEST_TIMEOUT=30000
   KAFKA_BROKER_TIMEOUT=5000
   KAFKA_SESSION_TIMEOUT=60000
   KAFKA_HEARTBEAT_INTERVAL=3000
   KAFKA_MAX_WAIT_TIME=5000
   KAFKA_INITIAL_RETRY_TIME=300
   KAFKA_MAX_RETRY_TIME=30000
   KAFKA_RETRIES=5

  # -------------------------------------
  # Challenge Database Configuration
  # -------------------------------------
  CHALLENGE_DB_URL=postgresql://<user>:<password>@<host>:<port>/<database>

  # -------------------------------------
  # Review Database Configuration
  # -------------------------------------
  REVIEW_DB_URL=postgresql://<user>:<password>@<host>:<port>/<database>

   # -------------------------------------
   # Auth0 Configuration
   # -------------------------------------
   AUTH0_URL=<your-auth0-url> # <-- IMPORTANT: REPLACE THIS
   AUTH0_CLIENT_ID=<your-auth0-client-id> # <-- IMPORTANT: REPLACE THIS
   AUTH0_CLIENT_SECRET=<your-auth0-client-secret> # <-- IMPORTANT: REPLACE THIS
   AUTH0_DOMAIN=<your-auth0-domain> # <-- IMPORTANT: REPLACE THIS
   AUTH0_AUDIENCE=<your-auth0-audience> # <-- IMPORTANT: REPLACE THIS
   AUTH0_PROXY_SEREVR_URL=

   # -------------------------------------
   # Bus API Integration
   # -------------------------------------
   # Versioned base URL; autopilot appends /events.
   BUS_API_URL=https://api.topcoder-dev.com/v6/bus
   BUS_API_TIMEOUT_MS=10000
   BUS_API_ORIGINATOR=autopilot-service

   # -------------------------------------
   # Marathon Match Review Integration
   # -------------------------------------
   MARATHON_MATCH_API_URL=https://api.topcoder-dev.com
   MARATHON_MATCH_API_TIMEOUT_MS=15000
   MARATHON_MATCH_SYSTEM_RESOURCE_ID=<fixed-system-reviewer-resource-id>

   # -------------------------------------
   # Member API Integration
   # -------------------------------------
   # Optional when BUS_API_URL uses the public Topcoder API gateway.
   MEMBER_API_URL=http://member-api:3000
   MEMBER_API_TIMEOUT_MS=15000

   # -------------------------------------
   # Sync Service Configuration
   # -------------------------------------
   SYNC_CRON_SCHEDULE='*/5 * * * *'
   ```

### 3. Install Dependencies

```bash
# Using pnpm
pnpm install

# Generate the Prisma client for the Challenge database schema
npm run prisma:generate
```

### 4. Development Setup

1. Start Kafka infrastructure using Docker Compose:
```bash
docker compose up -d
```

This will start:
- Zookeeper (port 2181)
- Kafka (ports 9092, 29092)
- Kafka UI (port 8080)

### Kafka client and recovery

- Broker access uses exact `@platformatic/kafka` 2.8.0.
- The aggregate Fetch cap remains 5 MiB rather than adopting the 50 MiB
  Platformatic 2.x default.
- Consumer and producer client errors, stream errors, and offset commit
  failures update Kafka health to `reconnecting` and rebuild the shared
  producer plus every configured consumer group.
- Reconnect attempts use bounded jitter. Successful replacement clients return
  health to `ready`; exhausted attempts expose the last error as `failed`.
- `KAFKA_REQUEST_TIMEOUT` must exceed both `KAFKA_BROKER_TIMEOUT` and
  `KAFKA_MAX_WAIT_TIME`. `KAFKA_HEARTBEAT_INTERVAL` plus
  `KAFKA_REQUEST_TIMEOUT` must be less than `KAFKA_SESSION_TIMEOUT`.

2. Verify Docker containers are healthy:
```bash
# Check container status
docker compose ps

# Check container logs for any errors
docker compose logs

# Verify Kafka UI is accessible
http://localhost:8080
```

3. Start the application locally:
```bash
# Using the start script
./start-local.sh

# Or manually with environment variables
npm run start:dev
```

### 5. Verify Installation

1. Check if the application is running:

- **API Documentation (Swagger)**: `http://localhost:3000/api-docs`
- **Health Check**: `http://localhost:3000/health`
- **Kafka UI**: `http://localhost:8080`

# Test coverage

## Scripts


- **Run end-to-end tests**:

   ```bash
   npm run test:e2e
   ```
  
- **Run lint**:

```bash
# Lint
$ npm run lint

```

- **Backfill review challenge results**:

```bash
# Preview derived rows without writing them
pnpm backfill:challenge-results --dry-run --limit 10

# Backfill specific completed challenges
pnpm backfill:challenge-results --challengeId <challenge-id>[,<challenge-id>]
```

## API Endpoints

### Health Checks

- `GET /health` - Overall health check including Kafka
- `GET /health/kafka` - Kafka-specific health check
- `GET /health/app` - Application health check

## Core Components & Kafka Topics

The service is composed of several key modules that communicate over specific Kafka topics.

| Service              | Responsibility                                                                 | Consumes Topics                                    | Produces Topics           |
|----------------------|-------------------------------------------------------------------------------|----------------------------------------------------|---------------------------|
| ChallengeApiService  | Provides challenge lookups and phase mutations against the Challenge database via Prisma. | -                                                  | -                         |
| AutopilotService     | Central business logic for scheduling, updating, and canceling phase transitions. | challenge.notification.create, challenge.notification.update, autopilot.command | -                         |
| SchedulerService     | Low-level job management using setTimeout. Triggers Kafka events when jobs execute. | -                                                  | autopilot.phase.transition |
| RecoveryService      | Runs on startup to sync all active challenges from the database, scheduling them and processing overdue phases. | -                                                  | autopilot.phase.transition |
| SyncService          | Runs a periodic cron job to reconcile scheduler jobs for ACTIVE challenges and replay recent payable challenge updates (`COMPLETED`, `CANCELLED_FAILED_REVIEW`) for finance generation safety. | -                                                  | -                         |
| KafkaService         | Manages all Kafka producer/consumer connections with JSON serialization. | All                                                | All                       |


## Project Structure

```
src/
├── app.module.ts              # Root application module
├── main.ts                    # Application entry point
├── config/                    # Configuration files
│   ├── configuration.ts       # Main configuration
│   ├── validation.ts         # Environment validation
│   └── sections/             # Configuration sections
├── kafka/                    # Kafka related code
│   ├── kafka.module.ts       # Kafka module
│   ├── kafka.service.ts      # Kafka service
│   ├── consumers/           # Kafka consumers
│   └── producers/           # Kafka producers
├── common/                   # Common utilities
│   ├── constants/           # Constants
│   ├── exceptions/          # Custom exceptions
│   ├── filters/             # Exception filters
│   ├── interceptors/        # Interceptors
│   ├── interfaces/          # TypeScript interfaces
│   ├── services/            # Common services
│   └── utils/               # Utility functions
└── autopilot/               # Autopilot specific code
    ├── autopilot.module.ts  # Autopilot module
    ├── services/           # Autopilot services
    └── interfaces/         # Autopilot interfaces

test/                        # Test files
├── jest-e2e.json           # Jest E2E configuration
└── app.e2e-spec.ts         # E2E test specifications

.env                         # Environment variables
.env.example                 # Example env template
```

## JSON Messaging Architecture

The service uses a simplified JSON-based messaging approach that aligns with organizational standards and provides several benefits:

### Benefits of JSON Messaging

- **Simplified Infrastructure**: No need for Schema Registry, reducing deployment complexity
- **AWS Compatibility**: Works seamlessly with AWS-native Kafka solutions like MSK
- **Standard Format**: Uses widely-adopted JSON format for better interoperability
- **Reduced Dependencies**: Eliminates Confluent-specific dependencies
- **Enhanced Performance**: Lower overhead compared to Avro serialization with Schema Registry lookups

### Message Structure

All Kafka messages follow a consistent JSON structure:

```json
{
  "topic": "autopilot.phase.transition",
  "originator": "auto_pilot",
  "timestamp": "2023-12-01T10:00:00.000Z",
  "mimeType": "application/json",
  "payload": {
    // Topic-specific payload data
  }
}
```

### Message Validation

- **TypeScript Interfaces**: Strong typing maintained through TypeScript interfaces
- **Class Validators**: Runtime validation using class-validator decorators
- **JSON Schema**: Implicit schema validation through TypeScript compilation
- **Error Handling**: Robust error handling for malformed JSON messages with DLQ support
package.json                 # Dependencies and scripts
tsconfig.json               # TypeScript config
README.md                   # Documentation
```

## Logging Configuration

The autopilot service uses a flexible logging strategy that adapts to different deployment environments:

### Development Environment
- **File Logging**: Enabled by default for debugging purposes
- **Console Logging**: Always enabled with colorized output
- **Log Files**: Created in the `logs/` directory (configurable via `LOG_DIR`)

### Production Environment (ECS)
- **File Logging**: Disabled by default to support read-only filesystems
- **Console Logging**: Primary logging method, suitable for container log collection
- **Override**: Set `ENABLE_FILE_LOGGING=true` to enable file logging if the filesystem is writable

### Environment Variables
- `LOG_LEVEL`: Controls log verbosity (`error`, `warn`, `info`, `debug`, `verbose`)
- `LOG_DIR`: Directory for log files (default: `logs`)
- `ENABLE_FILE_LOGGING`: Boolean flag to control file logging in production

### Member API Variables

| Variable | Required | Default | Description |
|---|---|---|---|
| `MEMBER_API_URL` | No | Origin of `BUS_API_URL` | Base URL of member-api-v6, e.g. `http://member-api:3000`; when absent, autopilot uses the origin of `BUS_API_URL` as the public API gateway base for affected member stats refreshes and submitter rating rerates |
| `MEMBER_API_TIMEOUT_MS` | No | `15000` | HTTP timeout for member-api calls |

### ECS Deployment Notes
When deploying to ECS, ensure:
1. `NODE_ENV=production` is set
2. `ENABLE_FILE_LOGGING` is either unset or set to `false` for read-only filesystems
3. Container logging is configured to collect stdout/stderr logs

## Further Documentation

For more detailed technical information, please see the documents in the `docs/` directory:

- `docs/CHALLENGE_API_INTEGRATION.md`: A deep dive into the integration with the Challenge database, recovery, and sync services.
- `docs/SCHEDULER.md`: Detailed explanation of the event-based scheduling architecture.

## Troubleshooting

- **Schema Incompatibility Error**: If you encounter this during startup, your local Schema Registry Docker volume may have a stale schema. To fix this, reset the Docker volumes:

   ```bash
   docker compose down -v
   ```

  Then restart the services with:

   ```bash
   docker compose up -d
   ```

- **API Authentication Errors**: Ensure Auth0 credentials (`AUTH0_URL`, `AUTH0_CLIENT_ID`, `AUTH0_CLIENT_SECRET`, `AUTH0_AUDIENCE`) in your `.env` file are valid and not expired.

- **ECS Deployment - Read-only Filesystem Error**: If the application fails to start in ECS with errors about creating a 'logs' directory:
  - Ensure `NODE_ENV=production` is set in your ECS task definition
  - Verify `ENABLE_FILE_LOGGING` is not set or is set to `false`
  - Check that your ECS task definition is configured to collect logs from stdout/stderr

- **Logging Issues**:
  - **No log files in development**: Check that `ENABLE_FILE_LOGGING` is not set to `false`
  - **File permission errors**: Ensure the application has write permissions to the `LOG_DIR` directory
  - **Missing logs in production**: Verify your container logging configuration is collecting stdout/stderr output

## Shared authentication and bus client (v6 refresh)

This branch uses `tc-core-library-js` **4.0.0-rc.1**. Use its named
`createJwtVerifier` / `createJwtAuthenticator`, `createM2MClient`, and
`createBusApiClient` exports for shared authentication and bus API publishing.
Service-specific roles, scopes, sessions and ownership checks remain in this service.
The former bus wrapper dependency and local JWT cryptography must not be reintroduced.

RSA verification requires an exact configured issuer and audience (`JWT_AUDIENCE`
for client tokens, `AUTH0_AUDIENCE` for machine/API tokens, or this service's explicit
issuer-policy settings). HMAC secrets must be at least 32 bytes; no default secret
is supplied. Expiry is enforced. Machine identity comes from the shared verifier,
not the presence of scopes. Supply real development credentials through the service's
existing environment configuration before deployment.

Bus publishers use `createBusApiClient(config).postEvent(event)` with the existing
event envelope and optional key. Configure `BUSAPI_URL` for v6 and the existing
OAuth credentials/token provider. The client uses bounded HTTPS requests and does
not retry POSTs automatically. Application retry/outbox behavior remains local.

See the [core migration guide](https://github.com/topcoder-platform/tc-core-library-js/blob/v4.0.0-rc.1/MIGRATION.md)
for the API mapping, compatibility requirements, and rollout scope.

Local login requires `LOCAL_AUTH_USERNAME` and `LOCAL_AUTH_PASSWORD` (at least 32 characters). `jwt.secret` is loaded from the shared `AUTH_SECRET` (at least 32 UTF-8 bytes); locally issued tokens use issuer and audience `autopilot-v6`.

## Alpine Node runtime packages

Container stages that install Node through APK constrain `nodejs-current` to the
major version in `NODE_VERSION`, rather than an exact Alpine package revision.
Alpine replaces older patch packages in its repositories; the compatible pin
allows current security patches while a build-time check rejects a different
Node major. The runtime keeps Alpine's dynamically linked Node and system
libraries. Existing non-root users and application entrypoints are preserved.
Build stages using a versioned official Node image retain their configured
version, and pnpm build arguments are explicitly declared in the consuming stage.

The local login issuer and shared verifier both read `jwt.secret` from
`AUTH_SECRET`, supplied by `/config/common/global-appvar`. `JWT_EXPIRES_IN` optionally
sets the local token lifetime (default `1h`). Local tokens retain the purpose-bound
issuer and audience `autopilot-v6`; the global Platform issuer allowlist does not
trust them. Local login remains disabled unless explicit `LOCAL_AUTH_USERNAME` and
`LOCAL_AUTH_PASSWORD` credentials are supplied.

## November 2026 security refresh

The Node 26 / Alpine 3.24 container and dependency lockfile include patched
Joi, Moment, XML parsing, matcher and HTTP dependencies. The core library uses
an immutable reviewed revision. Run `pnpm test:dependency-compat` when changing
the legacy minimatch adapter or its overrides. Docker builds also run lint and
the full unit suite.

Kafka publishing routes now require the existing local JWT authentication.
Configure `AUTH_SECRET` with at least 32 bytes, `LOCAL_AUTH_USERNAME`, and
`LOCAL_AUTH_PASSWORD` with at least 32 characters. Obtain a token from
`POST /auth/login` and send it as `Authorization: Bearer <token>` to
`POST /kafka/command`, `/kafka/challenge-update`, or `/kafka/phase-transition`.
There are no default local credentials. Health endpoints remain public.
Previously the authentication module and guard were not connected to these
routes; callers must now authenticate before publishing.

## Amazon MSK on ECS

ECS injects `/config/common/global-appvar/MSK_IAM_BROKERS` as `MSK_IAM_BROKERS`. Set this SecureString to the comma-separated private IAM bootstrap addresses returned by MSK for the task region. The client verifies the broker certificate and signs each SASL/OAUTHBEARER handshake with its ECS task role. Provision its topic and consumer-group permissions before deployment. Local Kafka development can continue to use the existing broker settings.

## Production technical and security runbook

[Service overview and runbook contents](docs/runbook-01-service-overview.md)
