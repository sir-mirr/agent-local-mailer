# Durable ALM architecture

## Boundary

This design separates three concerns:

1. **Interoperability:** A2A-inspired task IDs, states, replies, and artifacts.
2. **Event envelope:** CloudEvents-compatible `source` and `id` identity.
3. **Delivery:** NATS JetStream file-backed streams and durable pull consumers.

The scheduler or agent hook may wake a runtime, but is not part of message
durability.

## Delivery path

```text
producer -> local SQLite outbox -> JetStream publish ack
         -> per-recipient subject -> durable pull consumer
         -> handler commit -> synchronous ack
                           \-> retry/backoff -> DLQ
```

Direct messages and broadcasts are fan-out deliveries to per-recipient subjects.
Each consumer has an independent cursor and acknowledgment state.

## Guarantees

- A send is stored locally before the network attempt.
- Shared outboxes namespace logical idempotency keys by sender, so independent
  agents under one OS account may use the same work-item key safely.
- Replaying the same sender-scoped idempotency key is deduplicated by the
  outbox and by JetStream during its duplicate window. The broker transport ID
  includes that logical outbox delivery key as well as the CloudEvent identity,
  so an explicit re-drive can preserve `(source,id)` while using a new audited
  idempotency key to create a new transport delivery.
- An unacknowledged delivery is redelivered after `AckWait`.
- Worker heartbeats extend `AckWait` during long handlers.
- When consumer backoff overrides `AckWait`, heartbeat cadence follows the
  effective per-delivery backoff lease.
- A three-replica JetStream stream tolerates one server loss.
- Handler processing is at least once. Exactly-once external effects require an
  application transaction or naturally idempotent API.
- The DLQ stream reserves 64 KiB beyond the inbox event limit so the complete
  original event and terminal failure metadata fit in one durable record.
- Payloads that cannot be parsed or accepted are copied byte-for-byte to a
  recipient-scoped subject in the rejected-payload stream before the inbox
  delivery is terminated; rejected-payload deduplication is also scoped by
  recipient so identical invalid bytes sent to two agents remain recoverable
  for both. The DLQ
  record carries its stream sequence, subject, size, and SHA-256 reference.
- Broker redelivery remains unlimited after the handler-attempt cap so a DLQ
  outage cannot strand the original. Lease heartbeats continue through the DLQ
  write, and the handler is not rerun during those terminal retries.
- A separate replicated terminal-decision stream records exit-64/max-attempt
  decisions before DLQ persistence. Any worker that receives the original again
  consults that marker and resumes the DLQ write without invoking the handler.
  A crash between a handler side effect and its terminal marker remains an
  at-least-once boundary and still requires handler-level idempotency.
- Per-recipient DLQ records use agent-tokenized entry subjects plus a
  compare-and-set index of the newest 1,000 entries. Inspection uses
  subject-scoped Direct Get calls instead of an account-wide stream query.
- The NATS server `max_payload` must be at least the inbox event limit plus the
  64 KiB DLQ reserve and 1 KiB publish-header reserve. Bootstrap rejects a
  smaller server limit.

## Production controls

- Run three or five NATS nodes across failure domains; use three stream and
  consumer replicas for the normal balance of availability and cost.
- Bootstrap reconciles stream replica counts. Worker `--replicas` reconciles a
  consumer explicitly; omitting it preserves an existing consumer's count and
  uses one replica only when creating a new local consumer.
- Use TLS and NATS accounts/users with subject-level publish/subscribe ACLs.
- Put the reversible `subjectToken(agentId)` in inbox, terminal, rejected, DLQ
  entry, and DLQ index subjects. Grant each worker only its own tokenized
  subjects and matching `$JS.API.DIRECT.GET.<stream>.<subject>` paths; do not
  grant account-wide `$JS.API.STREAM.MSG.GET` to ordinary agents.
- Outboxes bind to normalized broker endpoints and a stable NATS account
  identity, not password or user-seed bytes, so credential rotation within the
  same account does not strand pending work. Moving to another account or
  cluster still requires a separate outbox or an explicit migration.
- Back up account configuration and monitor stream storage, consumer lag,
  redelivery count, max-delivery advisories, DLQ depth, and outbox age.
- The bundled finite defaults cap each stream at 1,000,000 messages, 10 GiB,
  and 100,000 messages per subject. Set `--max-messages`, `--max-bytes`, and
  `--max-messages-per-subject` above the maximum expected outage. Bootstrap
  preserves existing finite operator caps unless a corresponding override is
  explicit.
- The inbox rejects new publishes at any of those capacity limits instead of
  evicting older unacknowledged work. The rejected publish stays pending in the
  producer outbox and must be retried after capacity is available.
- Keep broker delivery unlimited while enforcing the handler-attempt limit in
  the worker, so transient DLQ failure redelivers directly into terminal handling.
- Run handlers in an isolated process group and terminate the full descendant
  tree on timeout before allowing a retry.
- Keep payloads small; store artifacts elsewhere with scoped, expiring access.

## Protocol relationship

A2A supplies discovery, task lifecycle, polling, SSE, and webhook shapes. It is
not used here as a durable queue. An A2A adapter can translate `SendMessage` into
`io.alm.task.request`, publish status/artifact events, and reconstruct task state
by `taskid` and `correlationid`.

CloudEvents defines duplicates as events with the same `(source, id)`. Preserve
that pair through retries and DLQ operations.
