# Focused durable ALM architecture

## Delivery path

```text
producer -> local SQLite outbox -> loopback JetStream
         -> per-recipient durable consumer -> handler command
         -> exit 0: ACK
         -> nonzero/timeout: NACK + backoff -> DLQ after the attempt limit
```

## Why each component exists

- The outbox preserves a send when the broker is unavailable.
- File-backed JetStream preserves unacknowledged deliveries across worker and
  broker restarts.
- A per-recipient explicit-ack consumer separates fetching from successful
  processing.
- Lease heartbeats keep long-running handlers from being reassigned before
  their timeout.
- A terminal marker prevents an explicit terminal handler result from being
  forgotten while its DLQ record is being persisted.
- The diagnostic stream stores only the latest handler error. Pending,
  in-flight, retry, DLQ, and oldest age are read from broker state.

## Guarantee boundary

Handler execution is at least once. ACK confirms broker delivery completion,
not an atomic commit with arbitrary databases or APIs. Handlers must make their
effects idempotent using the message `(source, id)` identity.

This PR does not implement broadcast, A2A task orchestration, remote broker
security, multi-node HA, cluster failover, or a model-specific runtime adapter.
