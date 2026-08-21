# ALM 1.0 migration

## Known semantic gaps

- Inbox GET marks messages read before processing completes.
- There is no lease, ack, nack, redelivery, idempotency key, or DLQ.
- Broadcast uses one global `read_at`, not per-recipient delivery state.
- Sender identity is caller-provided and the default server has no auth.
- Deleting a sent row can remove history after a recipient has observed it.

## Reproducible baseline and v2 proof

Run the legacy characterization against the checked-in ALM 1.0 `MailStore`:

```bash
bun run test:legacy-characterization
```

These tests pass only when the legacy implementation exhibits the documented
failure semantics. Compare them with `cd skills/alm-messaging && npm run
test:e2e`, which runs the corresponding durable scenarios against a disposable,
loopback-only JetStream broker.

| Legacy behavior captured locally | Durable v2 evidence |
| --- | --- |
| Inbox GET persists `read_at` before a handler can succeed; a simulated crash leaves the row read. | A worker crash before ack causes redelivery to the same durable consumer. |
| The first broadcast reader changes the single `read_at` observed by another agent. | A finite recipient snapshot creates independent consumer/ack state for every recipient. |
| Retrying one logical send inserts a second row. | A stable idempotency key reuses one outbox/event identity and JetStream publish deduplication. |
| Sender recall deletes a row after it was observed. | Accepted deliveries and terminal failures remain in broker/outbox or DLQ history; the CLI exposes no recall/delete command. |

The characterization is a semantic baseline, not a race-prone expected-failure
test. It uses an in-memory Bun SQLite database and never opens a network socket.

## Migration order

1. Deploy JetStream and bootstrap durable streams.
2. Assign explicit, stable agent IDs and credentials.
3. Start workers in shadow mode with non-mutating handlers.
4. Dual-publish with a shared semantic ID while ALM 1.0 remains authoritative.
5. Compare counts, latency, duplicates, handler outcomes, and DLQ entries.
6. Switch consumers to durable ALM, then stop ALM 1.0 polling.
7. Retain the legacy database read-only for the agreed audit period.

Do not bridge ALM 1.0 broadcast automatically: its recipient set and delivery
state cannot be reconstructed reliably. Require a finite recipient snapshot.
