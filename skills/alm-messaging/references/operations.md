# Operations

## Local setup

From the skill directory:

```bash
npm install
docker compose -f assets/compose.yaml up -d
node scripts/alm.mjs bootstrap
# Start the local-agent worker service, then inspect it without mutation:
node scripts/alm.mjs doctor --agent local-agent
```

Environment defaults:

- `ALM_NATS_URL=nats://127.0.0.1:4222`
- `ALM_OUTBOX=~/.local/state/alm/outbox.db`
- `ALM_NATS_CREDS=/path/to/agent.creds` for authenticated NATS

Pass `--server` and `--creds` to override them. Do not place credentials in
source control or durable prompts.
New outbox directories are created with mode `0700`; the database, WAL, and SHM
files use `0600`. Logical idempotency keys are namespaced by sender inside a
shared database.

## Commands

```bash
node scripts/alm.mjs send --from a --to b --body 'work' --idempotency-key work-1
node scripts/alm.mjs relay --once
node scripts/alm.mjs worker --agent b --once -- ./handler
node scripts/alm.mjs status --agent b
node scripts/alm.mjs dlq --agent b --limit 20
```

Limits must be positive integers. An idempotency key is permanently bound to
its payload, event ID, recipient snapshot, and direct/broadcast delivery mode.

The handler receives the event JSON on stdin. Useful environment values are
`ALM_MESSAGE_ID`, `ALM_EVENT_ID`, `ALM_SOURCE`, `ALM_RECIPIENT`, `ALM_TASK_ID`,
and `ALM_DELIVERY_COUNT`. To stay below platform process-environment limits,
event/source/task values larger than 4 KiB are omitted from environment
variables; the complete authoritative envelope is always available on stdin.

The inbox event body limit is fixed at 1 MiB. Streams reserve 1 KiB beyond
their body limits for JetStream deduplication/CAS headers. The bundled
`nats.conf` sets `max_payload` to 2 MiB so the 64 KiB-larger DLQ envelope also fits. Bootstrap
rejects both a smaller server payload limit and a custom event limit. It
reconciles required mutable stream settings and rejects incompatible subjects,
retention, or storage instead of replacing a stream destructively.
New streams use finite 1,000,000-message, 10 GiB, and 100,000-per-subject
defaults. Bootstrap preserves existing finite caps unless the corresponding
`--max-messages`, `--max-bytes`, or `--max-messages-per-subject` option is set.
At an inbox limit the broker rejects the new publish; it never evicts older
unacknowledged work to make room. The relay records that rejection and leaves
the delivery pending in its local outbox for a later retry.

## Service deployment

Run two independent long-lived processes on each agent node:

- `relay` flushes the local transactional outbox.
- `worker` consumes the node's durable inbox and invokes its handler.

Use a service manager and restart-on-failure. Stop with SIGTERM and allow the
process to drain. The same durable consumer may be shared by several identical
workers for horizontal processing. `--max-ack-pending` bounds their combined
in-flight deliveries and defaults to 1024. Do not share an agent ID when
messages must reach every instance. Ack wait and backoff delays must be at least
30 ms so the worker can renew the lease before its deadline. Omitting
`--replicas` preserves an existing consumer's replica count; pass it explicitly
when reconciling production replication.

## Failure triage

1. `doctor` verifies connectivity and stream/consumer visibility.
   It is read-only, including outbox schema/count inspection, so run it after
   the worker has created its consumer. It rejects a lossy inbox discard policy
   as incompatible with durable delivery.
2. `status` distinguishes broker backlog from in-flight/unacked work.
3. `relay --once` exposes the oldest outbox publish error.
   Each outbox database is permanently bound to its normalized broker seed set
   and stable NATS account identity. Password, user seed, and user JWT rotation
   within that account preserves the binding; use a separate outbox path for a
   different cluster or account.
4. `dlq` preserves the terminal error and original event and follows a bounded
   per-recipient index of the newest 1,000 records for newest-first inspection.
5. Re-drive a DLQ item only after the cause is fixed. Preserve the original
   semantic event ID, but use a new stable, audited idempotency key for the
   explicit re-drive so it creates a distinct transport delivery.
6. Sent outbox rows intentionally retain idempotency history. Archive or prune
   them only through an explicit, audited maintenance procedure after its
   deduplication retention requirement expires.

## Verification

Run the deterministic suites locally:

```bash
npm test
npm run test:e2e
npm run test:agents:fake
```

`test:e2e` creates a loopback-only NATS container with a unique Compose project,
exercises outage and crash scenarios, then removes its container and volume.
`test:agents:fake` verifies the full Claude-shaped → Codex-shaped → Claude-shaped
adapter route without model credentials.

For an opt-in live CLI round trip, first verify both CLIs are authenticated,
then run:

```bash
claude auth status
npm run test:agents
```

The live test invokes local `claude` and `codex` binaries, but all ALM traffic
uses a temporary `127.0.0.1` broker and temporary outboxes. It fails before
starting Docker when Claude is not authenticated. To validate only the live
Codex adapter with a synthetic Claude sender:

```bash
ALM_AGENT_E2E_MODE=codex-only npm run test:agents
```
