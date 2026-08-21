# Evidence and decision record

## Scope

- **Question:** What should replace ALM 1.0 turn-hook/read-on-GET delivery when
  agents span processes, containers, or nodes?
- **Boundary:** Open specifications and product documentation available on
  2026-08-21; local PoC plus a production deployment path.
- **Criteria:** disconnected delivery, crash recovery, duplicate control,
  per-recipient state, interoperability, security, HA, and operating cost.

## Claim and evidence ledger

| Claim | Status | Evidence | Limits or conflict |
| --- | --- | --- | --- |
| A2A 1.0 supports polling, SSE, and push notifications, but an SSE reconnect may miss status events and messages must not be treated as reliable delivery for critical information. | verified | [A2A specification §4.1.1](https://github.com/a2aproject/A2A/blob/main/docs/specification.md#411-task-and-message-relationship), `official/standard`, repository head 2026-08-18, accessed 2026-08-21 | One authoritative specification; A2A server implementations may add stronger guarantees. |
| A2A webhook delivery is at least once; duplicates may occur; retry/backoff is optional. | verified | [A2A specification §4.3](https://github.com/a2aproject/A2A/blob/main/docs/specification.md#43-push-notification-objects), `official/standard`, repository head 2026-08-18, accessed 2026-08-21 | One authoritative specification. It does not mandate a durable broker. |
| JetStream explicit consumers redeliver after `AckWait`, support `MaxDeliver` and backoff, and can replicate consumer state. | verified | [NATS consumer configuration](https://docs.nats.io/nats-concepts/jetstream/consumers), `official`, documentation head 2026-06-22, accessed 2026-08-21 | One authoritative product source. |
| JetStream uses `Nats-Msg-Id`/message IDs for publish deduplication and documents double acknowledgments for stronger consume confirmation. | verified | [NATS model deep dive](https://docs.nats.io/using-nats/developer/develop_jetstream/model_deep_dive), [NATS headers](https://docs.nats.io/nats-concepts/jetstream/headers), `official`, accessed 2026-08-21 | Deduplication is bounded by the configured duplicate window; arbitrary external side effects remain outside the broker transaction. |
| Three JetStream replicas tolerate one server loss and are the documented balance of risk and performance. | verified | [JetStream replication guidance](https://docs.nats.io/nats-concepts/jetstream), `official`, accessed 2026-08-21 | Local PoC uses one replica and does not test HA. |
| CloudEvents defines events with the same `(source, id)` as duplicates. | verified | [CloudEvents 1.0.2 core §3.1](https://github.com/cloudevents/spec/blob/main/cloudevents/spec.md#id), `standard`, repository head 2026-07-23, accessed 2026-08-21 | Envelope identity does not itself deduplicate effects. |
| The checked ALM 1.0 implementation marks inbox rows read during GET and has a single `read_at` for broadcast. | verified | [`MailStore.getMessages`](https://github.com/sir-mirr/agent-local-mailer/blob/v1.0.0/src/db/mail-store.ts), `official source`, v1.0.0, inspected 2026-08-21 | Source review of one release; a future upstream release may differ. |
| Combining an A2A-style task envelope with JetStream delivery and a local transactional outbox is stronger than using either A2A webhooks or scheduler polling alone. | inference | The verified A2A limits plus JetStream ack/dedup/replication capabilities and the local outage/crash E2E | HA and production identity controls require deployment-specific testing. |
| Generic exactly-once execution across arbitrary agent side effects is achievable from the broker alone. | unknown/conflicting | NATS documents dedup/double-ack, but also scopes those mechanisms to publication and consumption; external databases/APIs are not in that transaction. | Resolve per handler using an inbox ledger in the same transaction as its side effect, or a naturally idempotent downstream API. |

## Comparison and recommendation

| Option | Disconnected/crash delivery | Duplicate control | HA | A2A fit | Operating cost |
| --- | --- | --- | --- | --- | --- |
| A2A HTTP/SSE/webhooks only | Server-specific; SSE is not a critical-message log | Client idempotency required; webhook duplicates allowed | Server-specific | Native | Low initially, reliability work moves into every agent server |
| Hardened central SQLite/HTTP ALM | Lease/ack can be added; one server remains the durability boundary | Must be implemented and tested in-house | Requires a new replication design | Adapter required | Lowest local footprint, highest custom reliability burden |
| NATS JetStream + outbox | Native durable consumers, ack/nack, redelivery, backoff | Publish ID + `(source,id)` + idempotent handler | Native 3/5 replica streams | Thin adapter | Moderate and comparatively light |
| RabbitMQ quorum queues | Mature replicated acknowledged queues and poison-message controls | Publisher/consumer idempotency still required | Native quorum queues | Adapter required | Credible alternative where RabbitMQ is already operated; see [official quorum queue docs](https://www.rabbitmq.com/docs/quorum-queues) |

**Recommendation — inference:** use JetStream as the durable data plane, a
CloudEvents-compatible envelope with A2A task fields as the interoperability
plane, and a local SQLite outbox on every producing node. The decision rule is
to prefer it while the system needs lightweight request/reply, per-agent queues,
and simple worker scaling more than Kafka-style replay analytics.

Benefits are explicit failure semantics, no dependency on Codex scheduling for
delivery, and a direct HA path. Costs are a broker cluster, credential/TLS
operations, subject ACL design, and idempotent handler work. RabbitMQ quorum
queues are the credible alternative when RabbitMQ expertise and infrastructure
already exist. A hardened SQLite service remains reasonable for a single-host
offline tool with no HA requirement.

Reverse this recommendation if load tests show JetStream cannot meet required
retention/throughput, the organization standardizes on RabbitMQ/Kafka with
equivalent semantics, or the actual need is synchronous A2A calls with no
disconnected delivery. Revisit the envelope adapter when A2A mandates durable
event replay or introduces a broker binding with interoperable ack semantics.
