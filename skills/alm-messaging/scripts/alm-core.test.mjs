import assert from "node:assert/strict";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  Outbox,
  assertSafeServer,
  createEvent,
  deliveryIdentity,
  directRecipient,
  enqueueSend,
  inboxSubject,
  outboxBatchKey,
  parseEvent,
  processOne,
  stableJson,
  subjectToken,
} from "./alm-core.mjs";
import { parseArgs } from "./alm.mjs";

function temporaryOutbox() {
  const directory = mkdtempSync(join(tmpdir(), "alm-core-test-"));
  return { directory, outbox: new Outbox(join(directory, "outbox.db")) };
}

test("direct recipient subjects are isolated and broadcast is rejected", () => {
  assert.equal(directRecipient("agent-a"), "agent-a");
  assert.throws(() => directRecipient("*"), /broadcast is outside/);
  assert.equal(inboxSubject("agent-a"), `alm.v1.inbox.${subjectToken("agent-a")}`);
});

test("minimal envelope has stable semantic identity", () => {
  const event = createEvent({
    id: "event-1",
    from: "sender",
    recipient: "worker",
    body: "work",
    time: "2026-08-24T00:00:00.000Z",
  });
  assert.deepEqual(parseEvent(new TextEncoder().encode(stableJson(event))), event);
  assert.equal(deliveryIdentity(event), deliveryIdentity({ ...event, body: "changed" }));
  assert.throws(
    () => parseEvent(new TextEncoder().encode(stableJson({ ...event, version: 2 }))),
    /invalid ALM message envelope/,
  );
});

test("same idempotency key and input reuse one outbox row", () => {
  const { directory, outbox } = temporaryOutbox();
  try {
    const request = { from: "sender", to: "worker", body: "work", idempotencyKey: "task-1" };
    const first = enqueueSend(outbox, request);
    const second = enqueueSend(outbox, request);
    assert.equal(first[0].event.id, second[0].event.id);
    assert.equal(outbox.counts().total, 1);
  } finally {
    outbox.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("same idempotency key rejects changed body, recipient, or event ID", () => {
  const { directory, outbox } = temporaryOutbox();
  try {
    enqueueSend(outbox, { from: "sender", to: "worker", body: "one", idempotencyKey: "task-1" });
    assert.throws(
      () => enqueueSend(outbox, { from: "sender", to: "worker", body: "two", idempotencyKey: "task-1" }),
      /different payload/,
    );
    assert.throws(
      () => enqueueSend(outbox, { from: "sender", to: "other", body: "one", idempotencyKey: "task-1" }),
      /different recipient/,
    );
    assert.throws(
      () => enqueueSend(outbox, { from: "sender", to: "worker", body: "one", idempotencyKey: "task-1", eventId: "other" }),
      /different event ID/,
    );
    assert.throws(
      () => enqueueSend(outbox, { from: "sender", to: "worker", body: "one" }),
      /idempotency key is required/,
    );
  } finally {
    outbox.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("different senders may reuse a logical key in one outbox", () => {
  const { directory, outbox } = temporaryOutbox();
  try {
    enqueueSend(outbox, { from: "sender-a", to: "worker", body: "a", idempotencyKey: "task-1" });
    enqueueSend(outbox, { from: "sender-b", to: "worker", body: "b", idempotencyKey: "task-1" });
    assert.equal(outbox.counts().total, 2);
    assert.notEqual(outboxBatchKey("sender-a", "task-1"), outboxBatchKey("sender-b", "task-1"));
  } finally {
    outbox.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("outbox database permissions are private", () => {
  const { directory, outbox } = temporaryOutbox();
  try {
    assert.equal(statSync(outbox.path).mode & 0o777, 0o600);
  } finally {
    outbox.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("handler success is acknowledged only after exit zero", async () => {
  const event = createEvent({ from: "sender", recipient: "worker", body: "work" });
  let acked = false;
  const message = {
    data: new TextEncoder().encode(stableJson(event)),
    info: { deliveryCount: 1, streamSequence: 1 },
    working() {},
    async ackAck() { acked = true; return true; },
  };
  const result = await processOne({}, { async next() { return message; } }, "worker", [process.execPath, "-e", "process.exit(0)"], {
    waitMs: 1_000,
    ackWaitMs: 90,
    backoffMs: [90],
    getTerminalDecisionFn: async () => null,
    recordHandlerErrorFn: async () => {},
  });
  assert.equal(result.outcome, "acked");
  assert.equal(acked, true);
});

test("handler nonzero is nacked and records the error", async () => {
  const event = createEvent({ from: "sender", recipient: "worker", body: "work" });
  let delay;
  let recorded;
  const message = {
    data: new TextEncoder().encode(stableJson(event)),
    info: { deliveryCount: 1, streamSequence: 1 },
    working() {},
    nak(value) { delay = value; },
  };
  const result = await processOne({}, { async next() { return message; } }, "worker", [process.execPath, "-e", "process.exit(1)"], {
    waitMs: 1_000,
    maxDeliver: 2,
    ackWaitMs: 90,
    backoffMs: [90, 90],
    getTerminalDecisionFn: async () => null,
    recordHandlerErrorFn: async (_nc, _agent, reason) => { recorded = String(reason); },
  });
  assert.equal(result.outcome, "retry");
  assert.equal(delay, 90);
  assert.match(recorded, /exited 1/);
});

test("remote endpoints are rejected because this PR is loopback-only", () => {
  assert.doesNotThrow(() => assertSafeServer("nats://127.0.0.1:4222"));
  assert.throws(() => assertSafeServer("nats://broker.example:4222"), /loopback-only/);
  assert.throws(() => assertSafeServer("tls://127.0.0.1:4222"), /unsupported/);
});

test("CLI parser rejects a missing option value", () => {
  assert.throws(() => parseArgs(["send", "--body", "--idempotency-key", "key"]), /--body requires a value/);
});
