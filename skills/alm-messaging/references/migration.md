# Legacy HTTP inbox migration

## Confirmed legacy risks

- Inbox GET persists read state before a handler succeeds.
- Retrying the same logical HTTP send creates another row.
- There is no processing ACK, NACK, backoff, or DLQ.

`test/legacy-delivery-characterization.test.ts` reproduces the first two risks
without opening a network connection.

## Migration boundary

1. Start the loopback broker and bootstrap streams.
2. Start a non-mutating handler and verify status output.
3. Send test work with stable idempotency keys.
4. Verify handler failure, retry, restart recovery, and DLQ behavior.
5. Stop legacy polling only after the durable worker is authoritative.
6. Retain the legacy database read-only for the agreed audit period.

Model CLI flags, runtime pinning, two-turn session tests, project prompts, and
service-manager configuration belong to the project launcher, not the mailer.
