import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import {
  Outbox,
  assertSafeServer,
  bootstrap,
  brokerScope,
  createEvent,
  deliveryIdentity,
  dlqEntrySubject,
  dlqIndexSubject,
  effectiveAckDeadlineMs,
  enqueueSend,
  ensureConsumer,
  inboxSubject,
  inspectOutbox,
  normalizeServers,
  outboxBatchKey,
  outboxDeliveryKey,
  payloadHash,
  parseEvent,
  parseRecipients,
  processOne,
  runHandler,
  stableJson,
  subjectToken,
  terminalSubject,
  waitForChildClose,
} from "./alm-core.mjs";
import { main, parseArgs } from "./alm.mjs";

function tempOutbox() {
  const directory = mkdtempSync(join(tmpdir(), "alm-outbox-test-"));
  return {
    directory,
    outbox: new Outbox(join(directory, "outbox.db")),
  };
}

test("agent IDs map to safe reversible subject tokens", () => {
  const token = subjectToken("codex.node/서울");
  assert.match(token, /^[A-Za-z0-9_-]+$/);
  assert.equal(Buffer.from(token, "base64url").toString("utf8"), "codex.node/서울");
  assert.equal(inboxSubject("agent-a"), `alm.v1.inbox.${subjectToken("agent-a")}`);
  const event = createEvent({ id: "event", from: "sender", recipient: "agent-a", body: "x" });
  assert.match(terminalSubject(event, "agent-a"), /^alm\.v1\.terminal\.[^.]+\.[a-f0-9]{64}$/);
  assert.match(
    dlqEntrySubject("agent-a", "a".repeat(64)),
    /^alm\.v1\.dlq\.[^.]+\.entry\.[a-f0-9]{64}$/,
  );
  assert.throws(() => dlqEntrySubject("agent-a", "bad.token"), /SHA-256/);
  assert.match(dlqIndexSubject("agent-a"), /^alm\.v1\.dlq\.[^.]+\.index\.head$/);
  assert.throws(() => subjectToken("x".repeat(257)), /exceeds 256/);
});

test("broadcast requires an explicit unique recipient snapshot", () => {
  assert.deepEqual(parseRecipients("*", "a,b,a"), ["a", "b"]);
  assert.throws(() => parseRecipients("*", ""), /finite --recipients/);
  assert.throws(() => parseRecipients("*", "a,*"), /cannot contain/);
  assert.deepEqual(parseRecipients("direct", undefined), ["direct"]);
});

test("CloudEvent envelope preserves semantic identity", () => {
  const event = createEvent({
    id: "event-1",
    from: "claude",
    recipient: "codex",
    body: "review this",
    type: "io.alm.task.request",
    taskId: "task-42",
    correlationId: "corr-1",
    replyTo: "claude",
    time: "2026-08-21T00:00:00.000Z",
  });
  assert.equal(event.specversion, "1.0");
  assert.equal(event.source, "agent://claude");
  assert.equal(event.recipient, "codex");
  assert.equal(event.taskid, "task-42");
  assert.deepEqual(parseEvent(new TextEncoder().encode(stableJson(event))), event);
  assert.throws(
    () => parseEvent(new TextEncoder().encode(stableJson({ ...event, id: 42 }))),
    /invalid ALM/,
  );
  assert.throws(
    () => parseEvent(new TextEncoder().encode(stableJson({ ...event, type: "" }))),
    /invalid ALM/,
  );
  assert.throws(
    () => parseEvent(new TextEncoder().encode(stableJson({ ...event, id: "bad\0id" }))),
    /invalid ALM/,
  );
  assert.throws(
    () => parseEvent(new TextEncoder().encode(stableJson({ ...event, taskid: "bad\0task" }))),
    /invalid ALM/,
  );
  assert.throws(() => parseEvent(Uint8Array.from([0xff])), /encoded data|encoding/i);
  assert.equal(deliveryIdentity(event), deliveryIdentity({ ...event, data: { body: "duplicate" } }));
  assert.notEqual(deliveryIdentity(event), deliveryIdentity({ ...event, source: "agent://other" }));
  assert.notEqual(deliveryIdentity(event), deliveryIdentity({ ...event, recipient: "other" }));
  assert.notEqual(deliveryIdentity(event), deliveryIdentity({ ...event, id: ` ${event.id} ` }));
});

test("canonical JSON follows JSON semantics and bounds nesting", () => {
  assert.equal(stableJson({ z: undefined, a: [undefined, 1] }), '{"a":[null,1]}');
  assert.equal(stableJson(Array(2)), "[null,null]");
  assert.equal(stableJson({ when: new Date("2026-08-21T00:00:00.000Z") }), '{"when":"2026-08-21T00:00:00.000Z"}');
  const selfJson = { toJSON() { return this; } };
  assert.equal(stableJson(selfJson), "{}");
  const circular = {};
  circular.self = circular;
  assert.throws(() => stableJson(circular), /circular JSON/);
  let deep = null;
  for (let index = 0; index < 102; index += 1) deep = { deep };
  assert.throws(() => stableJson(deep), /nesting exceeds/);
});

test("deeply nested broker input is terminal before a handler is spawned", async () => {
  let nested = "null";
  for (let index = 0; index < 102; index += 1) nested = `{"deep":${nested}}`;
  const raw = `{"specversion":"1.0","id":"deep","source":"agent://sender","type":"io.alm.message","recipient":"worker","data":${nested}}`;
  let terminated = false;
  let dlqReason = "";
  let rejectedBytes = 0;
  const message = {
    data: new TextEncoder().encode(raw),
    info: { deliveryCount: 1, streamSequence: 44 },
    working() {},
    term() { terminated = true; },
  };
  const result = await processOne(
    {},
    { async next() { return message; } },
    "worker",
    ["definitely-not-a-real-handler"],
    {
      persistRejectedPayloadFn: async (_nc, data) => {
        rejectedBytes = data.byteLength;
        return { stream: "ALM_REJECTED", sequence: 1, bytes: data.byteLength };
      },
      publishDlqFn: async (_nc, rejected, metadata) => {
        dlqReason = String(metadata.reason);
        assert.equal(rejected.data.rawReference.stream, "ALM_REJECTED");
      },
    },
  );
  assert.equal(result.outcome, "dlq");
  assert.equal(terminated, true);
  assert.equal(rejectedBytes, message.data.byteLength);
  assert.match(dlqReason, /nesting exceeds/);
});

test("heartbeat lease follows the active JetStream backoff deadline", () => {
  assert.equal(effectiveAckDeadlineMs(1, 30_000, [500, 2_000]), 500);
  assert.equal(effectiveAckDeadlineMs(2, 30_000, [500, 2_000]), 2_000);
  assert.equal(effectiveAckDeadlineMs(9, 30_000, [500, 2_000]), 2_000);
  assert.equal(effectiveAckDeadlineMs(1, 30_000, []), 30_000);
});

test("worker configuration rejects deadlines too short to heartbeat safely", async () => {
  await assert.rejects(
    () => ensureConsumer({}, "worker", { ackWaitMs: 1 }),
    /at least 30ms/,
  );
  await assert.rejects(
    () => ensureConsumer({}, "worker", { backoffMs: [1] }),
    /at least 30ms/,
  );
});

test("worker rejects pull waits unsupported by the JetStream client", async () => {
  let requested = false;
  await assert.rejects(
    () => processOne({}, { async next() { requested = true; } }, "worker", [process.execPath], { waitMs: 999 }),
    /at least 1000ms/,
  );
  assert.equal(requested, false);
});

test("lease heartbeats continue until slow DLQ persistence completes", async () => {
  const event = createEvent({
    id: "slow-dlq",
    from: "sender",
    recipient: "worker",
    body: "terminal",
  });
  let workingCalls = 0;
  let terminated = false;
  let publishStarted = false;
  const message = {
    data: new TextEncoder().encode(stableJson(event)),
    info: { deliveryCount: 1, streamSequence: 42 },
    working() { workingCalls += 1; },
    term() { terminated = true; },
  };
  const consumer = { async next() { return message; } };
  const processing = processOne(
    {},
    consumer,
    "worker",
    [process.execPath, "-e", "process.exit(64)"],
    {
      maxDeliver: 1,
      ackWaitMs: 90,
      backoffMs: [90],
      publishDlqFn: async () => {
        publishStarted = true;
        await delay(180);
      },
      persistTerminalDecisionFn: async () => {},
      getTerminalDecisionFn: async () => null,
    },
  );
  await delay(100);
  assert.equal(publishStarted, true);
  assert.equal(terminated, false);
  assert.ok(workingCalls >= 3);
  const result = await processing;
  assert.equal(result.outcome, "dlq");
  assert.equal(terminated, true);
});

test("a durable terminal decision prevents handler rerun after DLQ failure", async () => {
  const event = createEvent({ id: "terminal-resume", from: "sender", recipient: "worker", body: "once" });
  let decision = null;
  let dlqCalls = 0;
  const makeMessage = (deliveryCount) => ({
    data: new TextEncoder().encode(stableJson(event)),
    info: { deliveryCount, streamSequence: 55 },
    working() {},
    term() {},
  });
  const options = {
    maxDeliver: 5,
    getTerminalDecisionFn: async () => decision,
    persistTerminalDecisionFn: async (_nc, _event, metadata) => {
      decision = { identity: deliveryIdentity(event), reason: String(metadata.reason) };
    },
    publishDlqFn: async () => {
      dlqCalls += 1;
      if (dlqCalls === 1) throw new Error("DLQ unavailable");
    },
  };
  await assert.rejects(
    () => processOne(
      {},
      { async next() { return makeMessage(1); } },
      "worker",
      [process.execPath, "-e", "process.exit(64)"],
      options,
    ),
    /DLQ unavailable/,
  );
  const resumed = await processOne(
    {},
    { async next() { return makeMessage(2); } },
    "worker",
    ["definitely-must-not-run"],
    options,
  );
  assert.equal(resumed.outcome, "dlq");
  assert.equal(resumed.resumedTerminal, true);
  assert.equal(dlqCalls, 2);
});

test("a lease heartbeat transport error does not crash the worker", async () => {
  const event = createEvent({ id: "heartbeat-error", from: "sender", recipient: "worker", body: "ok" });
  let acked = false;
  const message = {
    data: new TextEncoder().encode(stableJson(event)),
    info: { deliveryCount: 1, streamSequence: 43 },
    working() { throw new Error("connection closed"); },
    async ackAck() { acked = true; return true; },
  };
  const result = await processOne(
    {},
    { async next() { return message; } },
    "worker",
    [process.execPath, "-e", "process.exit(0)"],
    { ackWaitMs: 90, backoffMs: [90], getTerminalDecisionFn: async () => null },
  );
  assert.equal(result.outcome, "acked");
  assert.equal(acked, true);
});

test("handler stdin EPIPE becomes a normal failed result", async () => {
  const event = createEvent({
    id: "epipe-event",
    from: "sender",
    recipient: "worker",
    body: "x".repeat(1024 * 1024 - 2_048),
  });
  const result = await runHandler(
    [process.execPath, "-e", "process.exit(0)"],
    event,
    1,
    { timeoutMs: 5_000 },
  );
  assert.equal(result.inputFailed, true);
  assert.notEqual(result.code, 0);
});

test("handler spawn metadata errors become normal failed results", async () => {
  const event = createEvent({
    id: "bad\0event",
    from: "sender",
    recipient: "worker",
    body: "invalid environment metadata",
  });
  const result = await runHandler(
    [process.execPath, "-e", "process.exit(0)"],
    event,
    1,
    { timeoutMs: 5_000 },
  );
  assert.equal(result.spawnFailed, true);
  assert.equal(result.code, 127);
  assert.match(String(result.error), /without null bytes|invalid.*value/i);
});

test("handler timeout terminates the descendant process group", {
  skip: process.platform === "win32",
}, async () => {
  const directory = mkdtempSync(join(tmpdir(), "alm-handler-tree-"));
  const marker = join(directory, "descendant-survived");
  const descendant = [
    `setTimeout(() => require("node:fs").writeFileSync(${JSON.stringify(marker)}, "alive"), 350);`,
    "setInterval(() => {}, 1000);",
  ].join("");
  const parent = [
    "require(\"node:child_process\").spawn(",
    `process.execPath, ["-e", ${JSON.stringify(descendant)}], { stdio: "ignore" });`,
    "setInterval(() => {}, 1000);",
  ].join("");
  try {
    const event = createEvent({
      id: "process-tree-timeout",
      from: "sender",
      recipient: "worker",
      body: "stop every descendant",
    });
    const result = await runHandler(
      [process.execPath, "-e", parent],
      event,
      1,
      { timeoutMs: 100, terminateGraceMs: 100 },
    );
    assert.equal(result.timedOut, true);
    await delay(500);
    assert.equal(existsSync(marker), false);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("process-close waiting is bounded when a platform killer hangs", async () => {
  const killer = new EventEmitter();
  let fallbackCalls = 0;
  const started = Date.now();
  const result = await waitForChildClose(killer, 25, () => { fallbackCalls += 1; });
  assert.equal(result.timedOut, true);
  assert.equal(fallbackCalls, 1);
  assert.ok(Date.now() - started < 1_000);
  assert.equal(killer.listenerCount("close"), 0);
  assert.equal(killer.listenerCount("error"), 0);
});

test("transactional outbox makes identical retries stable and rejects key reuse", () => {
  const { directory, outbox } = tempOutbox();
  try {
    const input = {
      from: "claude",
      to: "codex",
      body: "implement task",
      idempotencyKey: "task-1:v1",
      type: "io.alm.task.request",
    };
    const first = enqueueSend(outbox, input);
    const retry = enqueueSend(outbox, input);
    assert.equal(first[0].event.id, retry[0].event.id);
    assert.equal(first[0].event.time, retry[0].event.time);
    assert.equal(outbox.counts().pending, 1);
    assert.throws(
      () => enqueueSend(outbox, { ...input, body: "different body" }),
      /different payload/,
    );
    assert.throws(
      () => enqueueSend(outbox, { ...input, eventId: "different-event-id" }),
      /different event ID/,
    );
    assert.throws(
      () => enqueueSend(outbox, {
        ...input,
        idempotencyKey: "oversize",
        body: "x".repeat(1024 * 1024),
      }),
      /client limit/,
    );
  } finally {
    outbox.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("idempotency keys are normalized before delivery lookup", () => {
  const { directory, outbox } = tempOutbox();
  try {
    const [delivery] = enqueueSend(outbox, {
      from: "claude",
      to: "codex",
      body: "normalize",
      idempotencyKey: "  task-normalized  ",
    });
    const batchKey = outboxBatchKey("claude", "task-normalized");
    assert.equal(delivery.deliveryKey, outboxDeliveryKey(batchKey, "codex"));
    assert.equal(outbox.get(outboxDeliveryKey(batchKey, "codex")).state, "pending");
  } finally {
    outbox.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("broadcast stores one independently keyed delivery per recipient", () => {
  const { directory, outbox } = tempOutbox();
  try {
    const deliveries = enqueueSend(outbox, {
      from: "coordinator",
      to: "*",
      recipients: "claude,codex",
      body: "status",
      idempotencyKey: "broadcast-1",
    });
    assert.equal(deliveries.length, 2);
    assert.equal(new Set(deliveries.map((item) => item.deliveryKey)).size, 2);
    assert.equal(new Set(deliveries.map((item) => item.event.id)).size, 1);
    assert.equal(outbox.counts().pending, 2);
    assert.throws(() => enqueueSend(outbox, {
      from: "coordinator",
      to: "*",
      recipients: "claude,reviewer",
      body: "status",
      idempotencyKey: "broadcast-1",
    }), /different recipient snapshot/);
  } finally {
    outbox.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("identical Unicode broadcast snapshots compare with one collation", () => {
  const { directory, outbox } = tempOutbox();
  try {
    const input = {
      from: "coordinator",
      to: "*",
      recipients: "\uE000,😀",
      body: "unicode snapshot",
      idempotencyKey: "unicode-broadcast",
    };
    enqueueSend(outbox, input);
    assert.doesNotThrow(() => enqueueSend(outbox, input));
    assert.equal(outbox.counts().total, 2);
  } finally {
    outbox.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("one logical idempotency key cannot switch delivery modes", () => {
  const { directory, outbox } = tempOutbox();
  try {
    const direct = enqueueSend(outbox, {
      from: "coordinator",
      to: "a",
      body: "same recipient",
      idempotencyKey: "same-key",
    });
    assert.throws(() => enqueueSend(outbox, {
      from: "coordinator", to: "*", recipients: "a",
      body: "changed payload", idempotencyKey: "same-key",
    }), /different delivery mode/);
    assert.equal(outbox.counts().total, 1);
    assert.match(direct[0].deliveryKey, /^direct:/);
  } finally {
    outbox.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("different senders can reuse a logical key in one shared outbox", () => {
  const { directory, outbox } = tempOutbox();
  try {
    const first = enqueueSend(outbox, {
      from: "agent-a", to: "worker", body: "from a", idempotencyKey: "task-42:request:v1",
    });
    const second = enqueueSend(outbox, {
      from: "agent-b", to: "worker", body: "from b", idempotencyKey: "task-42:request:v1",
    });
    assert.notEqual(first[0].deliveryKey, second[0].deliveryKey);
    assert.equal(outbox.counts().pending, 2);
  } finally {
    outbox.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("processOne exposes the broker stream sequence to the handler", async () => {
  const event = createEvent({ id: "message-id-env", from: "sender", recipient: "worker", body: "trace" });
  let acked = false;
  const message = {
    data: new TextEncoder().encode(stableJson(event)),
    info: { deliveryCount: 1, streamSequence: 42 },
    working() {},
    async ackAck() { acked = true; return true; },
  };
  const result = await processOne(
    {},
    { async next() { return message; } },
    "worker",
    [process.execPath, "-e", "process.exit(process.env.ALM_MESSAGE_ID === '42' ? 0 : 64)"],
    { maxDeliver: 1, getTerminalDecisionFn: async () => null },
  );
  assert.equal(result.outcome, "acked");
  assert.equal(acked, true);
});

test("broadcast enqueue is all-or-nothing", () => {
  const { directory, outbox } = tempOutbox();
  try {
    assert.throws(() => enqueueSend(outbox, {
      from: "coordinator",
      to: "*",
      recipients: `valid,${"x".repeat(257)}`,
      body: "must not partially enqueue",
      idempotencyKey: "invalid-broadcast",
    }), /exceeds 256/);
    assert.equal(outbox.counts().total, 0);

    const enqueue = outbox.enqueue.bind(outbox);
    let calls = 0;
    outbox.enqueue = (input) => {
      calls += 1;
      if (calls === 2) throw new Error("simulated second insert failure");
      return enqueue(input);
    };
    assert.throws(() => enqueueSend(outbox, {
      from: "coordinator",
      to: "*",
      recipients: "agent-a,agent-b",
      body: "atomic",
      idempotencyKey: "atomic-broadcast",
    }), /second insert failure/);
    assert.equal(outbox.counts().total, 0);
  } finally {
    outbox.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("remote broker endpoints require credentials and encryption", () => {
  assert.deepEqual(
    normalizeServers("nats://127.0.0.1:4222, nats://localhost:4223"),
    ["nats://127.0.0.1:4222", "nats://localhost:4223"],
  );
  assert.doesNotThrow(() => assertSafeServer("nats://127.0.0.1:4222"));
  assert.throws(
    () => assertSafeServer("wss://broker.example", "/tmp/agent.creds"),
    /unsupported.*protocol/,
  );
  assert.throws(() => assertSafeServer("nats://broker.example:4222"), /unauthenticated/);
  assert.throws(
    () => assertSafeServer("nats://broker.example:4222", "/tmp/agent.creds"),
    /unencrypted/,
  );
  assert.doesNotThrow(() => assertSafeServer("tls://broker.example:4222", "/tmp/agent.creds"));
  assert.equal(
    brokerScope("nats://localhost:4223,nats://127.0.0.1:4222"),
    brokerScope("nats://127.0.0.1:4222,nats://localhost:4223"),
  );
  assert.equal(brokerScope("nats://localhost"), brokerScope("nats://localhost:4222"));
  assert.notEqual(
    brokerScope("nats://user-a:secret@localhost:4222"),
    brokerScope("nats://user-b:secret@localhost:4222"),
  );
  assert.equal(
    brokerScope("nats://user-a:old@localhost:4222"),
    brokerScope("nats://user-a:rotated@localhost:4222"),
  );
  assert.equal(
    brokerScope("nats://user-a:one@localhost:4222,nats://user-b:two@localhost:4223"),
    brokerScope("nats://user-b:two@localhost:4223,nats://user-a:one@localhost:4222"),
  );
  const directory = mkdtempSync(join(tmpdir(), "alm-creds-scope-"));
  try {
    const first = join(directory, "first.creds");
    const second = join(directory, "second.creds");
    writeFileSync(first, "account-a");
    writeFileSync(second, "account-b");
    assert.notEqual(brokerScope("tls://broker.example:4222", first), brokerScope("tls://broker.example:4222", second));

    const jwt = (account, user) => {
      const encoded = Buffer.from(JSON.stringify({ nats: { issuer_account: account }, sub: user }))
        .toString("base64url");
      return `-----BEGIN NATS USER JWT-----\na.${encoded}.sig\n------END NATS USER JWT------\n`
        + `-----BEGIN USER NKEY SEED-----\n${user}\n------END USER NKEY SEED------\n`;
    };
    writeFileSync(first, jwt("ACCOUNT_A", "USER_OLD"));
    writeFileSync(second, jwt("ACCOUNT_A", "USER_ROTATED"));
    assert.equal(
      brokerScope("tls://broker.example:4222", first),
      brokerScope("tls://broker.example:4222", second),
    );
    writeFileSync(second, jwt("ACCOUNT_B", "USER_OTHER"));
    assert.notEqual(
      brokerScope("tls://broker.example:4222", first),
      brokerScope("tls://broker.example:4222", second),
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("outbox database and SQLite sidecars are private", () => {
  const directory = mkdtempSync(join(tmpdir(), "alm-outbox-mode-"));
  const path = join(directory, "private", "outbox.db");
  const outbox = new Outbox(path);
  try {
    assert.equal(statSync(dirname(path)).mode & 0o777, 0o700);
    assert.equal(statSync(path).mode & 0o777, 0o600);
    for (const suffix of ["-wal", "-shm"]) {
      if (existsSync(`${path}${suffix}`)) {
        assert.equal(statSync(`${path}${suffix}`).mode & 0o777, 0o600);
      }
    }
  } finally {
    outbox.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("an outbox is bound to one normalized broker seed set", () => {
  const directory = mkdtempSync(join(tmpdir(), "alm-outbox-scope-"));
  const path = join(directory, "outbox.db");
  try {
    const first = new Outbox(path, { brokerScope: "nats://127.0.0.1:4222" });
    first.close();
    assert.equal(inspectOutbox(path).brokerScope, "nats://127.0.0.1:4222");
    assert.throws(
      () => new Outbox(path, { brokerScope: "nats://127.0.0.1:5222" }),
      /different broker scope/,
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("concurrent outbox initialization adopts the same broker scope", async () => {
  const directory = mkdtempSync(join(tmpdir(), "alm-outbox-concurrent-"));
  const path = join(directory, "outbox.db");
  const modulePath = new URL("./alm-core.mjs", import.meta.url).href;
  const source = [
    `import { Outbox } from ${JSON.stringify(modulePath)};`,
    `const outbox = new Outbox(process.argv[1], { brokerScope: "same-scope" });`,
    "outbox.close();",
  ].join("\n");
  try {
    const exits = await Promise.all(Array.from({ length: 6 }, () => new Promise((resolveExit) => {
      const child = spawn(process.execPath, ["--input-type=module", "-e", source, path], {
        stdio: ["ignore", "ignore", "pipe"],
      });
      let stderr = "";
      child.stderr.on("data", (chunk) => { stderr += chunk; });
      child.on("close", (code) => resolveExit({ code, stderr }));
    })));
    assert.deepEqual(exits.map((result) => result.code), Array(6).fill(0));
    for (const result of exits) {
      assert.match(result.stderr, /^(?:\(node:\d+\) ExperimentalWarning:[\s\S]*)?$/);
    }
    const outbox = new Outbox(path, { brokerScope: "same-scope" });
    outbox.close();
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("concurrent pre-batch outbox migration is serialized", async () => {
  const directory = mkdtempSync(join(tmpdir(), "alm-outbox-migration-race-"));
  const path = join(directory, "outbox.db");
  const legacy = new DatabaseSync(path);
  legacy.exec(`
    CREATE TABLE outbox (
      idempotency_key TEXT PRIMARY KEY, event_id TEXT NOT NULL, recipient TEXT NOT NULL,
      subject TEXT NOT NULL, payload TEXT NOT NULL, payload_hash TEXT NOT NULL,
      state TEXT NOT NULL DEFAULT 'pending', attempts INTEGER NOT NULL DEFAULT 0,
      stream_sequence INTEGER, last_error TEXT, created_at TEXT NOT NULL, sent_at TEXT
    );
  `);
  legacy.close();
  const modulePath = new URL("./alm-core.mjs", import.meta.url).href;
  const source = [
    `import { Outbox } from ${JSON.stringify(modulePath)};`,
    "const outbox = new Outbox(process.argv[1]);",
    "outbox.close();",
  ].join("\n");
  try {
    const exits = await Promise.all(Array.from({ length: 6 }, () => new Promise((resolveExit) => {
      const child = spawn(process.execPath, ["--input-type=module", "-e", source, path], {
        stdio: ["ignore", "ignore", "pipe"],
      });
      let stderr = "";
      child.stderr.on("data", (chunk) => { stderr += chunk; });
      child.on("close", (code) => resolveExit({ code, stderr }));
    })));
    assert.deepEqual(exits.map((result) => result.code), Array(6).fill(0));
    const migrated = new Outbox(path);
    migrated.close();
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("CLI parser rejects missing values instead of coercing them to true", async () => {
  assert.throws(
    () => parseArgs(["send", "--body", "--idempotency-key", "key"]),
    /--body requires a value/,
  );
  assert.throws(() => parseArgs(["worker", "--max-deliver", "--"]), /requires a value/);
  assert.equal(parseArgs(["relay", "--once"]).once, true);
  assert.deepEqual(parseArgs(["relay", "--once", "typo"])._, ["relay", "typo"]);
  assert.throws(() => parseArgs(["relay", "--once=false"]), /does not take a value/);
  await assert.rejects(() => main(["bootstrap", "--replica", "3"]), /unknown option.*--replica/);
  await assert.rejects(
    () => main(["relay", "--once", "--limit", "0"]),
    /positive integer/,
  );
  const output = [];
  const originalLog = console.log;
  console.log = (value) => output.push(value);
  try {
    await main(["--version"]);
  } finally {
    console.log = originalLog;
  }
  assert.deepEqual(output, ["2.0.0-poc"]);

  const directory = mkdtempSync(join(tmpdir(), "alm-unsafe-endpoint-"));
  const path = join(directory, "must-not-exist.db");
  try {
    await assert.rejects(() => main([
      "send", "--server", "nats://broker.example:4222", "--outbox", path,
      "--from", "sender", "--to", "worker", "--body", "queued",
      "--idempotency-key", "unsafe-endpoint",
    ]), /unauthenticated remote NATS endpoint/);
    assert.equal(existsSync(path), false);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("bootstrap rejects a server payload limit smaller than the DLQ envelope", async () => {
  await assert.rejects(
    () => bootstrap({ info: { max_payload: 1024 * 1024 } }),
    /max_payload must be at least/,
  );
  await assert.rejects(
    () => bootstrap(
      { info: { max_payload: 2 * 1024 * 1024 } },
      { maxMessageBytes: 512 * 1024 },
    ),
    /custom maxMessageBytes is unsupported/,
  );
});

test("outbox upgrades the pre-batch schema without losing pending rows", () => {
  const directory = mkdtempSync(join(tmpdir(), "alm-outbox-migration-"));
  const path = join(directory, "outbox.db");
  const absentPath = join(directory, "absent.db");
  assert.deepEqual(inspectOutbox(absentPath), {
    path: absentPath,
    exists: false,
    schemaCurrent: false,
  });
  assert.equal(existsSync(absentPath), false);
  const legacy = new DatabaseSync(path);
  legacy.exec(`
    CREATE TABLE outbox (
      idempotency_key TEXT PRIMARY KEY,
      event_id TEXT NOT NULL,
      recipient TEXT NOT NULL,
      subject TEXT NOT NULL,
      payload TEXT NOT NULL,
      payload_hash TEXT NOT NULL,
      state TEXT NOT NULL DEFAULT 'pending',
      attempts INTEGER NOT NULL DEFAULT 0,
      stream_sequence INTEGER,
      last_error TEXT,
      created_at TEXT NOT NULL,
      sent_at TEXT
    );
  `);
  const legacyEvent = createEvent({
    id: "event-1",
    from: "sender",
    recipient: "codex",
    body: "legacy pending",
    time: "2026-08-21T00:00:00.000Z",
  });
  const legacyPayload = stableJson(legacyEvent);
  legacy.prepare(`
    INSERT INTO outbox (
      idempotency_key, event_id, recipient, subject, payload, payload_hash,
      state, attempts, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, 'pending', 0, ?)
  `).run("legacy-1", "event-1", "codex", inboxSubject("codex"), legacyPayload, payloadHash(legacyPayload), new Date().toISOString());
  legacy.prepare(`
    INSERT INTO outbox (
      idempotency_key, event_id, recipient, subject, payload, payload_hash,
      state, attempts, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, 'pending', 0, ?)
  `).run("direct:legacy-1", "event-2", "reviewer", inboxSubject("reviewer"), stableJson({ ...legacyEvent, id: "event-2", recipient: "reviewer" }), payloadHash(stableJson({ ...legacyEvent, id: "event-2", recipient: "reviewer" })), new Date().toISOString());
  legacy.close();

  const inspection = inspectOutbox(path);
  assert.equal(inspection.exists, true);
  assert.equal(inspection.schemaCurrent, false);
  assert.equal(inspection.counts.pending, 2);
  const unchanged = new DatabaseSync(path, { readOnly: true });
  assert.equal(
    unchanged.prepare("PRAGMA table_info(outbox)").all().some((column) => column.name === "batch_key"),
    false,
  );
  unchanged.close();

  const migrated = new Outbox(path);
  try {
    const legacyBatch = outboxBatchKey("sender", "legacy-1");
    const secondLegacyBatch = outboxBatchKey("sender", "direct:legacy-1");
    assert.deepEqual(migrated.recipientsForBatch(legacyBatch), ["codex"]);
    assert.equal(migrated.counts().pending, 2);
    assert.ok(migrated.get(outboxDeliveryKey(legacyBatch, "codex")));
    assert.ok(migrated.get(outboxDeliveryKey(secondLegacyBatch, "reviewer")));
    enqueueSend(migrated, {
      from: "sender",
      to: "codex",
      body: "legacy pending",
      idempotencyKey: "legacy-1",
    });
    assert.equal(migrated.counts().total, 2);
  } finally {
    migrated.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
