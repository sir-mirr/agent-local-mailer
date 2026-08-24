# Operations

## Local setup

Requirements: Node.js 22.13 or newer and Docker.

```bash
npm install
docker compose -f assets/compose.yaml up -d
node scripts/alm.mjs bootstrap
```

The bundled broker binds only to `127.0.0.1`. The durable CLI rejects remote
and TLS endpoints because production authentication, authorization, and HA are
outside this PR.

## Commands

```bash
node scripts/alm.mjs send --from a --to b --body work --idempotency-key task-1
node scripts/alm.mjs relay --once
node scripts/alm.mjs worker --agent b -- ./handler
node scripts/alm.mjs status --agent b
node scripts/alm.mjs doctor --agent b
node scripts/alm.mjs dlq --agent b
```

Run long-lived `relay` and `worker` processes under the project's service
manager. The project launcher owns handler commands, runtime versions, smoke
tests, prompts, and restart policy.

## Diagnostics

`status` and `doctor` report:

- pending deliveries;
- in-flight deliveries;
- currently redelivered/retrying deliveries;
- per-agent DLQ records;
- age of the oldest unacknowledged delivery;
- the last recorded handler error.

## Verification

```bash
npm test
npm run test:e2e
```

The focused E2E suite creates a unique loopback broker and volume, exercises
nine required failure scenarios, and removes both in `finally`.
