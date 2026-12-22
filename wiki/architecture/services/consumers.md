# Consumers

This document explains the key consumer options and why you would use each one.

Consumers are implemented in the sibling repository `MD-consumers` and connect MessyDesk queue messages to services via rest api.

## Repositories and paths

- MessyDesk backend: `../MessyDesk`
- Consumers: `../MD-consumers`
- Main consumer entry points:
  - `../MD-consumers/src/index.mjs` (default)
  - `../MD-consumers/src/index-db.mjs` (SQLite-backed queue processing)

## Default run

Use this for most services.

Run from `MD-consumers`:

```bash
TOPIC=md-sharp node `src/main.ts`
```

What it does:

- Registers service descriptor to MessyDesk.
- Registers consumer adapter heartbeat to MessyDesk.
- Consumes from `TOPIC` and `TOPIC_batch`.
- Resolves service endpoint from descriptor `local_url` (or Nomad when enabled).
- Triggers service help ingestion after registration.

## Queue backend option

### Option A: JetStream loop (`index.mjs`)

Why needed:

- Lowest operational complexity.
- Fits default MessyDesk deployments.
- Directly consumes from NATS JetStream subjects.

### Option B: SQLite-backed queue worker (`index-db.mjs`)

Why needed:

- More explicit local job state and retry/lease behavior.
- Easier to inspect queue state from SQLite file.
- Useful when debugging long-running or retrying jobs.

Run from `MD-consumers`:

```bash
TOPIC=md-sharp node src/index-db.mjs
```

Useful env vars:

- `QUEUE_DB_PATH` (default `/tmp/messydesk-queue.sqlite`)
- `QUEUE_DB_POLL_MIN_MS`
- `QUEUE_DB_POLL_MAX_MS`
- `QUEUE_DB_LEASE_SECONDS`
- `QUEUE_DB_MAX_ATTEMPTS`

## Service URL resolution options

### Option A: Descriptor/Nomad-based resolution (default)

Why needed:

- Works with normal MessyDesk + Nomad service lifecycle.
- Keeps service location in descriptor config.

### Option B: Direct development URL (`DEV_URL`)

Why needed:

- Fast local development against manually started service.
- Bypasses service discovery issues.

Preflight behavior:

- When `DEV_URL` is set and `NOMAD` is not enabled, consumer requires service reachability before startup.
- Reachability check accepts runtime `/config` or healthy `/health`.
- If service is down, consumer exits early instead of running adapter against unavailable service.
- Temporary bypass: `REQUIRE_DEV_URL_UP=false`.

Example:

```bash
TOPIC=md-sharp DEV_URL=http://localhost:9000 node `src/main.ts`
```

## Descriptor source options

### Option A: Runtime `/config` descriptor (preferred)

Why needed:

- Service is source of truth for its current runtime config.

### Option B: Explicit descriptor path (`SERVICE_JSON_PATH`)

Why needed:

- Service does not expose `/config`.
- Descriptor is outside default adapter descriptor locations.
- External/API services (for example Azure AI).
- Future-proofing when descriptors are not stored under `MessyDesk/services`.

Important:

- If your service does not provide runtime `/config`, you must provide an explicit descriptor file path (`SERVICE_JSON_PATH` or `SERVICE_DESCRIPTOR_PATH`).

Supported variables:

- `SERVICE_JSON_PATH`
- `SERVICE_DESCRIPTOR_PATH` (alias)

Descriptor fallback order:

1. Runtime `/config`
2. Explicit descriptor path (`SERVICE_JSON_PATH` / `SERVICE_DESCRIPTOR_PATH`)
3. Local adapter descriptors (`descriptors/*.json`, `src/adapters/*.service.json`)
4. Backend registry descriptor
5. Topic fallback descriptor

Preferred descriptor locations for long-term use:

- `MD-consumers/descriptors/<topic>.json`
- `MD-consumers/src/adapters/<adapter>.service.json`

Explicit descriptor examples:

```bash
TOPIC=md-azure-ai SERVICE_JSON_PATH=./descriptors/md-azure-ai.json node `src/main.ts`
```

```bash
TOPIC=md-azure-ai SERVICE_DESCRIPTOR_PATH=./descriptors/md-azure-ai.json node `src/main.ts`
```

## Help source options

### Option A: Service `/help` endpoint (default)

Why needed:

- Best for first-party services that provide markdown help.

### Option B: Explicit help URL (`HELP_URL`)

Why needed:

- External API service does not have `/help` endpoint.
- You want to ingest vendor docs page directly.

Help source selection order:

1. `HELP_URL`
2. Markdown file from the `help` field in `CONFIG_JSON_PATH`
3. Descriptor `help_url`
4. `/help` on the service URL resolved by the consumer

The backend fetches URL-based help, so the chosen URL must be reachable from the backend container.
Set `HELP_URL` to a backend-reachable URL if the consumer connects through a different network.
The backend stores ingested bundles under `DATA_DIR/service-help` and can still read existing
bundles under `public/help/services`. If a page is already missing, restart its consumer to trigger
ingest again, or call `POST /api/services/{id}/help/ingest` as a service or admin with the reachable
`help_url`.

## Infrastructure options

### Option A: Local/default URLs

Why needed:

- Development on one machine with default ports.

### Option B: Custom environment URLs

Why needed:

- Running components in containers, remote hosts, or custom ports.

Common variables:

- `MD_URL` (default `http://localhost:8200`)
- `NATS_URL` (default `nats://localhost:4222`)
- `NOMAD_URL` (default `http://localhost:4646/v1`)
- `NOMAD` (`1|true|yes|on`)
- `NOMAD_HCL_PATH`

## Registration behavior options

Why needed:

- Different environments may need different retry tolerance.

Variables:

- `REGISTRATION_MAX_ATTEMPTS`
- `REGISTRATION_INITIAL_DELAY_MS`
- `TOPIC` (optional) always wins as the registry/queue identity: the descriptor's own `id` is force-overridden with `TOPIC` before registration. This lets one physical service attach to multiple topics (e.g. md-sharp attaching to both `md-sharp` and `md-thumbnailer`) and lets multiple physical instances share one topic for parallel processing (queue claims are atomic per-row, see [architecture/queue-system.md](../queue-system.md)). If `TOPIC` is unset, it's derived from the descriptor's own `id` (via `SERVICE_JSON_PATH` or `DEV_URL`'s `/config`); required explicitly in Nomad mode since no descriptor is reachable before service discovery.
- `REQUIRE_DEV_URL_UP` (default: `true` when `DEV_URL` is set and `NOMAD` is disabled)
  - Requires service reachability before adapter startup in direct dev mode.
- `DEV_URL_WAIT_MAX_MS` (default: `10000`)
- `DEV_URL_WAIT_STEP_MS` (default: `1000`)
- `DEV_URL_PROBE_TIMEOUT_MS` (default: `3000`)

## Containerized run

Example using Podman:

```bash
podman run --rm -it \
  -e TOPIC=md-thumbnailer \
  -e NOMAD=true \
  --network=host \
  osc.repo.kopla.jyu.fi/messydesk/md-consumer:26.01.12 \
  "node `src/main.ts`"
```

## Example: external API service

```bash
TOPIC=md-azure-ai \
SERVICE_JSON_PATH=./descriptors/md-azure-ai.json \
HELP_URL=https://learn.microsoft.com/en-us/azure/ai-services/openai/reference \
node `src/main.ts`
```
