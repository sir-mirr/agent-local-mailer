#!/usr/bin/env node

import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { spawn, spawnSync } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import { jetstream, jetstreamManager } from "@nats-io/jetstream";

import {
  MAX_EVENT_BYTES,
  Outbox,
  brokerScope,
  DLQ_STREAM,
  MESSAGE_STREAM,
  REJECTED_STREAM,
  TERMINAL_STREAM,
  connectBroker,
  consumerName,
  createEvent,
  ensureConsumer,
  enqueueSend,
  inboxSubject,
  outboxBatchKey,
  stableJson,
} from "./alm-core.mjs";

const scriptDirectory = dirname(fileURLToPath(import.meta.url));
const skillDirectory = resolve(scriptDirectory, "..");
const cli = join(scriptDirectory, "alm.mjs");
const handler = join(scriptDirectory, "fixtures", "handler.mjs");
const crashClaim = join(scriptDirectory, "fixtures", "claim-and-crash.mjs");
const compose = join(skillDirectory, "assets", "compose.yaml");
const tempDirectory = mkdtempSync(join(tmpdir(), "alm-e2e-"));
const composeProject = `alm-e2e-${process.pid}`;

function run(command, args, { env = {}, allow = [0], quiet = true } = {}) {
  const result = spawnSync(command, args, {
    cwd: skillDirectory,
    encoding: "utf8",
    env: { ...process.env, ...env },
    timeout: 60_000,
    // The DLQ CLI intentionally returns the original event. Near-limit event
    // tests therefore exceed Node's 1 MiB spawnSync default stdout buffer.
    maxBuffer: 3 * 1024 * 1024,
  });
  if (!allow.includes(result.status)) {
    throw new Error([
      `${command} ${args.join(" ")} exited ${result.status}`,
      result.stdout,
      result.stderr,
      result.error,
    ].filter(Boolean).join("\n"));
  }
  if (!quiet && result.stdout) process.stdout.write(result.stdout);
  return result;
}

function docker(args, env) {
  return run("docker", ["compose", "-p", composeProject, "-f", compose, ...args], { env });
}

function cliRun(args, { env = {}, allow = [0] } = {}) {
  return run(process.execPath, [cli, ...args], { env, allow });
}

function jsonOutput(result) {
  const lines = result.stdout.trim().split("\n").filter(Boolean);
  return JSON.parse(lines.at(-1));
}

function jsonError(result) {
  const lines = result.stderr.trim().split("\n").filter(Boolean);
  return JSON.parse(lines.at(-1));
}

async function freePort() {
  return new Promise((resolvePort, reject) => {
    const server = net.createServer();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolvePort(port));
    });
  });
}

async function waitForPort(port, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const connected = await new Promise((resolveConnected) => {
      const socket = net.createConnection({ host: "127.0.0.1", port });
      socket.once("connect", () => {
        socket.destroy();
        resolveConnected(true);
      });
      socket.once("error", () => resolveConnected(false));
      socket.setTimeout(500, () => {
        socket.destroy();
        resolveConnected(false);
      });
    });
    if (connected) return;
    await delay(150);
  }
  throw new Error(`port ${port} did not become ready`);
}

function send({ server, outbox, from, to, key, body, recipients, eventId }) {
  const args = [
    "send", "--server", server, "--outbox", outbox,
    "--from", from, "--to", to, "--body", body,
    "--idempotency-key", key,
  ];
  if (recipients) args.push("--recipients", recipients);
  if (eventId) args.push("--event-id", eventId);
  return jsonOutput(cliRun(args));
}

function worker({
  server,
  agent,
  mode = "success",
  log,
  counter,
  ackWait = 500,
  maxDeliver = 3,
  backoff = "200,200,200",
  handlerTimeout = 5_000,
  extraEnv = {},
}) {
  const args = [
    "worker", "--server", server, "--agent", agent, "--once",
    "--wait-ms", "3000", "--ack-wait-ms", String(ackWait),
    "--max-deliver", String(maxDeliver), "--backoff-ms", backoff,
    "--handler-timeout-ms", String(handlerTimeout),
    "--", process.execPath, handler,
  ];
  return jsonOutput(cliRun(args, {
    env: {
      ALM_TEST_MODE: mode,
      ALM_TEST_LOG: log,
      ALM_TEST_COUNTER: counter || "",
      ...extraEnv,
    },
  }));
}

function readLog(path) {
  try {
    return readFileSync(path, "utf8").trim().split("\n").filter(Boolean).map(JSON.parse);
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
}

function scenario(name, fn) {
  return Promise.resolve()
    .then(fn)
    .then(() => process.stdout.write(`ok - ${name}\n`));
}

const natsPort = await freePort();
const monitorPort = await freePort();
const server = `nats://127.0.0.1:${natsPort}`;
const dockerEnv = {
  ALM_NATS_PORT: String(natsPort),
  ALM_NATS_MONITOR_PORT: String(monitorPort),
};

try {
  docker(["up", "-d", "--wait"], dockerEnv);
  await waitForPort(natsPort);
  const boot = jsonOutput(cliRun(["bootstrap", "--server", server]));
  assert.equal(boot.ok, true);

  await scenario("a comma-separated broker seed list fails over between endpoints", async () => {
    const unavailablePort = await freePort();
    const seeds = `${server},nats://127.0.0.1:${unavailablePort}`;
    assert.equal(jsonOutput(cliRun(["bootstrap", "--server", seeds])).ok, true);
  });

  await scenario("replica promotion fails loudly when the cluster lacks capacity", async () => {
    const promoted = cliRun(
      ["bootstrap", "--server", server, "--replicas", "2"],
      { allow: [1] },
    );
    const result = jsonError(promoted);
    assert.equal(result.ok, false);
    assert.match(result.error, /replica|cluster|resource/i);
    assert.equal(jsonOutput(cliRun(["bootstrap", "--server", server])).ok, true);
  });

  await scenario("bootstrap reconciles mutable stream settings and rejects wrong subjects", async () => {
    const nc = await connectBroker({ server, name: "alm-e2e-stream-reconcile" });
    const jsm = await jetstreamManager(nc);
    let subjectsTampered = false;
    try {
      assert.equal(jsonOutput(cliRun([
        "bootstrap", "--server", server,
        "--max-age-ms", "120000",
        "--duplicate-window-ms", "60000",
      ])).ok, true);
      for (const streamName of [MESSAGE_STREAM, DLQ_STREAM, TERMINAL_STREAM, REJECTED_STREAM]) {
        const info = await jsm.streams.info(streamName);
        assert.equal(Number(info.config.max_age), 120_000 * 1_000_000);
        assert.equal(Number(info.config.duplicate_window), 60_000 * 1_000_000);
      }
      const inboxInfo = await jsm.streams.info(MESSAGE_STREAM);
      assert.equal(inboxInfo.config.discard, "new");
      assert.equal(inboxInfo.config.discard_new_per_subject, true);

      const doctorAgent = "lossy-stream-doctor-agent";
      await ensureConsumer(nc, doctorAgent);
      await jsm.streams.update(MESSAGE_STREAM, {
        discard: "old",
        discard_new_per_subject: false,
      });
      const lossyDoctor = cliRun([
        "doctor", "--server", server, "--agent", doctorAgent,
        "--outbox", join(tempDirectory, "lossy-stream-doctor.db"),
      ], { allow: [1] });
      assert.match(jsonError(lossyDoctor).error, /incompatible durable transport settings/i);
      assert.equal(jsonOutput(cliRun(["bootstrap", "--server", server])).ok, true);
      const repairedInbox = await jsm.streams.info(MESSAGE_STREAM);
      assert.equal(repairedInbox.config.discard, "new");
      assert.equal(repairedInbox.config.discard_new_per_subject, true);

      const beforeCap = await jsm.streams.info(MESSAGE_STREAM);
      await jsm.streams.update(MESSAGE_STREAM, { max_bytes: 12_345_678 });
      assert.equal(jsonOutput(cliRun(["bootstrap", "--server", server])).ok, true);
      assert.equal(Number((await jsm.streams.info(MESSAGE_STREAM)).config.max_bytes), 12_345_678);
      assert.equal(jsonOutput(cliRun([
        "bootstrap", "--server", server, "--max-bytes", String(beforeCap.config.max_bytes),
      ])).ok, true);
      assert.equal(
        Number((await jsm.streams.info(MESSAGE_STREAM)).config.max_bytes),
        Number(beforeCap.config.max_bytes),
      );

      await jsm.streams.update(MESSAGE_STREAM, { subjects: ["alm.invalid.*"] });
      subjectsTampered = true;
      const rejected = cliRun(["bootstrap", "--server", server], { allow: [1] });
      assert.match(jsonError(rejected).error, /subjects|incompatible/i);
    } finally {
      if (subjectsTampered) {
        await jsm.streams.update(MESSAGE_STREAM, { subjects: ["alm.v1.inbox.*"] });
      }
      await nc.drain();
    }
    assert.equal(jsonOutput(cliRun(["bootstrap", "--server", server])).ok, true);
  });

  await scenario("inbox capacity rejection keeps the new delivery pending in its outbox", async () => {
    const agent = "capacity-agent";
    const firstOutbox = join(tempDirectory, "capacity-first.db");
    const secondOutbox = join(tempDirectory, "capacity-second.db");
    const log = join(tempDirectory, "capacity.log");
    const nc = await connectBroker({ server, name: "alm-e2e-capacity" });
    const jsm = await jetstreamManager(nc);
    const original = await jsm.streams.info(MESSAGE_STREAM);
    try {
      await jsm.streams.update(MESSAGE_STREAM, { max_msgs_per_subject: 1 });
      assert.equal(send({
        server, outbox: firstOutbox, from: "sender", to: agent,
        key: "capacity-1", body: "oldest must survive",
      }).ok, true);

      const rejected = cliRun([
        "send", "--server", server, "--outbox", secondOutbox,
        "--from", "sender", "--to", agent, "--body", "retry from outbox",
        "--idempotency-key", "capacity-2",
      ], { allow: [75] });
      const queued = jsonOutput(rejected);
      assert.equal(queued.ok, false);
      assert.equal(queued.queuedLocally, true);
      assert.equal(queued.deliveries[0].state, "pending");

      assert.equal(worker({ server, agent, log }).outcome, "acked");
      assert.equal(jsonOutput(cliRun([
        "relay", "--server", server, "--outbox", secondOutbox, "--once",
      ])).ok, true);
      assert.equal(worker({ server, agent, log }).outcome, "acked");
      assert.deepEqual(readLog(log).map((item) => item.body), [
        "oldest must survive",
        "retry from outbox",
      ]);
    } finally {
      await jsm.streams.update(MESSAGE_STREAM, {
        max_msgs_per_subject: original.config.max_msgs_per_subject,
      });
      await nc.drain();
    }
  });

  await scenario("worker lease timing uses only the broker-configured backoff prefix", async () => {
    const agent = "backoff-prefix-agent";
    const log = join(tempDirectory, "backoff-prefix.log");
    const result = worker({
      server,
      agent,
      log,
      maxDeliver: 2,
      backoff: "150,150,5000",
    });
    assert.equal(result.received, false);
    const nc = await connectBroker({ server, name: "alm-e2e-backoff-prefix" });
    try {
      const info = await jetstreamManager(nc).then((manager) => (
        manager.consumers.info(MESSAGE_STREAM, consumerName(agent))
      ));
      assert.deepEqual(info.config.backoff, [150_000_000, 150_000_000]);
    } finally {
      await nc.drain();
    }
  });

  await scenario("doctor is read-only for existing worker delivery settings", async () => {
    const agent = "doctor-read-only-agent";
    const doctorOutbox = join(tempDirectory, "doctor-read-only.db");
    const nc = await connectBroker({ server, name: "alm-e2e-doctor-read-only" });
    try {
      await ensureConsumer(nc, agent, {
        ackWaitMs: 4_321,
        maxDeliver: 7,
        backoffMs: [321, 654, 987],
        maxAckPending: 17,
      });
      const jsm = await jetstreamManager(nc);
      const before = await jsm.consumers.info(MESSAGE_STREAM, consumerName(agent));
      const doctor = jsonOutput(cliRun([
        "doctor", "--server", server, "--agent", agent,
        "--outbox", doctorOutbox,
      ]));
      assert.equal(doctor.ok, true);
      assert.equal(doctor.outbox.exists, false);
      assert.equal(existsSync(doctorOutbox), false);
      const after = await jsm.consumers.info(MESSAGE_STREAM, before.name);
      for (const field of ["ack_wait", "max_deliver", "max_ack_pending", "backoff", "num_replicas"]) {
        assert.deepEqual(after.config[field], before.config[field]);
      }
      assert.deepEqual(doctor.consumer.config.backoff, before.config.backoff);
    } finally {
      await nc.drain();
    }
  });

  await scenario("worker and doctor reject incompatible existing consumer semantics", async () => {
    const agent = "incompatible-consumer-agent";
    const nc = await connectBroker({ server, name: "alm-e2e-incompatible-consumer" });
    const jsm = await jetstreamManager(nc);
    try {
      await ensureConsumer(nc, agent);
      await jsm.consumers.update(MESSAGE_STREAM, consumerName(agent), { headers_only: true });
      await assert.rejects(() => ensureConsumer(nc, agent), /incompatible.*delivery-semantic/i);
      const doctor = cliRun([
        "doctor", "--server", server, "--agent", agent,
        "--outbox", join(tempDirectory, "incompatible-doctor.db"),
      ], { allow: [1] });
      assert.match(jsonError(doctor).error, /incompatible.*delivery-semantic/i);
    } finally {
      await jsm.consumers.delete(MESSAGE_STREAM, consumerName(agent));
      await nc.drain();
    }
  });

  await scenario("concurrent first-start workers share one durable consumer", async () => {
    const agent = "concurrent-create-agent";
    const start = () => new Promise((resolveChild) => {
      const child = spawn(process.execPath, [
        cli, "worker", "--server", server, "--agent", agent, "--once",
        "--wait-ms", "1000", "--", process.execPath, handler,
      ], { cwd: skillDirectory, stdio: ["ignore", "pipe", "pipe"] });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk) => { stdout += chunk; });
      child.stderr.on("data", (chunk) => { stderr += chunk; });
      child.once("close", (status) => resolveChild({ status, stdout, stderr }));
    });
    const workers = await Promise.all(Array.from({ length: 6 }, start));
    for (const result of workers) {
      assert.equal(result.status, 0, result.stderr);
      assert.equal(jsonOutput(result).received, false);
    }
  });

  await scenario("an outbox cannot be relayed to a different broker scope", async () => {
    const outbox = join(tempDirectory, "broker-scoped.db");
    send({
      server,
      outbox,
      from: "sender",
      to: "broker-scope-agent",
      key: "broker-scope-1",
      body: "stay on this broker",
    });
    const otherPort = await freePort();
    const rejected = cliRun([
      "relay", "--server", `nats://127.0.0.1:${otherPort}`,
      "--outbox", outbox, "--once",
    ], { allow: [1] });
    assert.match(jsonError(rejected).error, /different broker scope/i);
  });

  await scenario("an explicitly empty idempotency key is rejected", async () => {
    const outbox = join(tempDirectory, "empty-idempotency.db");
    const rejected = cliRun([
      "send", "--server", server, "--outbox", outbox,
      "--from", "sender", "--to", "recipient", "--body", "unsafe retry",
      "--idempotency-key=",
    ], { allow: [1] });
    assert.match(jsonError(rejected).error, /idempotency key.*required/i);
    const relay = jsonOutput(cliRun([
      "relay", "--server", server, "--outbox", outbox, "--once",
    ]));
    assert.equal(relay.counts.total, 0);
  });

  await scenario("send success is scoped to its requested delivery", async () => {
    const path = join(tempDirectory, "scoped-send-result.db");
    const outbox = new Outbox(path, { brokerScope: brokerScope(server) });
    try {
      enqueueSend(outbox, {
        from: "sender", to: "scoped-result-agent", body: "requested",
        idempotencyKey: "a-requested",
      });
      enqueueSend(outbox, {
        from: "sender", to: "unrelated-agent", body: "unrelated",
        idempotencyKey: "z-unrelated",
      });
    } finally {
      outbox.close();
    }
    const db = new DatabaseSync(path);
    db.prepare("UPDATE outbox SET subject = 'alm.invalid.no-stream' WHERE batch_key = ?")
      .run(outboxBatchKey("sender", "z-unrelated"));
    db.close();
    const result = jsonOutput(cliRun([
      "send", "--server", server, "--outbox", path,
      "--from", "sender", "--to", "scoped-result-agent", "--body", "requested",
      "--idempotency-key", "a-requested",
    ]));
    assert.equal(result.ok, true);
    assert.equal(result.deliveries[0].state, "sent");
    assert.equal(result.relayWarnings.length, 1);
  });

  await scenario("empty DLQ inspection returns an empty result", async () => {
    const dlq = jsonOutput(cliRun(["dlq", "--server", server, "--agent", "empty-agent"]));
    assert.equal(dlq.count, 0);
    assert.deepEqual(dlq.messages, []);
  });

  await scenario("direct delivery and idempotent retry produce one handler call", async () => {
    const outbox = join(tempDirectory, "direct.db");
    const log = join(tempDirectory, "direct.log");
    const first = send({ server, outbox, from: "sender", to: "direct", key: "direct-1", body: "hello" });
    assert.equal(first.ok, true);
    assert.equal(worker({ server, agent: "direct", log }).outcome, "acked");
    const retry = send({ server, outbox, from: "sender", to: "direct", key: "direct-1", body: "hello" });
    assert.equal(retry.ok, true);
    const empty = worker({ server, agent: "direct", log });
    assert.equal(empty.received, false);
    assert.equal(readLog(log).length, 1);
  });

  await scenario("separate producers can reuse a local key without broker dedup collision", async () => {
    const log = join(tempDirectory, "producer-collision.log");
    const sharedOutbox = join(tempDirectory, "shared-producer.db");
    const first = send({
      server,
      outbox: sharedOutbox,
      from: "producer-a",
      to: "shared-recipient",
      key: "shared-local-key",
      body: "from-a",
    });
    const second = send({
      server,
      outbox: sharedOutbox,
      from: "producer-b",
      to: "shared-recipient",
      key: "shared-local-key",
      body: "from-b",
    });
    assert.equal(first.ok, true);
    assert.equal(second.ok, true);
    assert.equal(worker({ server, agent: "shared-recipient", log }).outcome, "acked");
    assert.equal(worker({ server, agent: "shared-recipient", log }).outcome, "acked");
    assert.deepEqual(readLog(log).map((entry) => entry.body), ["from-a", "from-b"]);
  });

  await scenario("local outbox survives broker outage and broker restart", async () => {
    const outbox = join(tempDirectory, "outage.db");
    const log = join(tempDirectory, "outage.log");
    docker(["stop", "nats"], dockerEnv);
    const queued = jsonOutput(cliRun([
      "send", "--server", server, "--outbox", outbox,
      "--from", "offline-sender", "--to", "restart-agent", "--body", "survive",
      "--idempotency-key", "outage-1",
    ], { allow: [75] }));
    assert.equal(queued.queuedLocally, true);
    const failedRelay = cliRun(
      ["relay", "--server", server, "--outbox", outbox, "--once"],
      { allow: [75] },
    );
    assert.equal(failedRelay.status, 75);
    assert.equal(jsonOutput(failedRelay).ok, false);
    docker(["start", "nats"], dockerEnv);
    await waitForPort(natsPort);
    const relay = jsonOutput(cliRun(["relay", "--server", server, "--outbox", outbox, "--once"]));
    assert.equal(relay.counts.pending, 0);
    assert.equal(worker({ server, agent: "restart-agent", log }).outcome, "acked");
    assert.equal(readLog(log).length, 1);
  });

  await scenario("consumer crash before ack causes redelivery", async () => {
    const outbox = join(tempDirectory, "crash.db");
    const log = join(tempDirectory, "crash.log");
    send({ server, outbox, from: "sender", to: "crash-agent", key: "crash-1", body: "retry me" });
    const claimed = run(process.execPath, [crashClaim, server, "crash-agent"], { allow: [17] });
    assert.equal(JSON.parse(claimed.stdout).deliveryCount, 1);
    await delay(550);
    const delivered = worker({ server, agent: "crash-agent", log, ackWait: 400, backoff: "400,400,400" });
    assert.equal(delivered.outcome, "acked");
    assert.equal(delivered.deliveryCount, 2);
  });

  await scenario("retryable handler failure nacks with backoff then succeeds", async () => {
    const outbox = join(tempDirectory, "retry.db");
    const log = join(tempDirectory, "retry.log");
    const counter = join(tempDirectory, "retry.count");
    send({ server, outbox, from: "sender", to: "retry-agent", key: "retry-1", body: "eventual" });
    assert.equal(worker({ server, agent: "retry-agent", mode: "retry-once", log, counter }).outcome, "retry");
    await delay(250);
    const second = worker({ server, agent: "retry-agent", mode: "retry-once", log, counter });
    assert.equal(second.outcome, "acked");
    assert.equal(second.deliveryCount, 2);
  });

  await scenario("a timed-out handler that exits zero is not acknowledged", async () => {
    const outbox = join(tempDirectory, "timeout-zero.db");
    const log = join(tempDirectory, "timeout-zero.log");
    send({ server, outbox, from: "sender", to: "timeout-zero-agent", key: "timeout-zero-1", body: "finish" });
    const timedOut = worker({
      server,
      agent: "timeout-zero-agent",
      mode: "timeout-exit-zero",
      log,
      handlerTimeout: 150,
    });
    assert.equal(timedOut.outcome, "retry");
    assert.match(timedOut.error, /timed out/);
    await delay(250);
    const redelivered = worker({ server, agent: "timeout-zero-agent", log });
    assert.equal(redelivered.outcome, "acked");
    assert.equal(redelivered.deliveryCount, 2);
  });

  await scenario("worker heartbeat prevents redelivery during a long handler", async () => {
    const outbox = join(tempDirectory, "heartbeat.db");
    const log = join(tempDirectory, "heartbeat.log");
    send({ server, outbox, from: "sender", to: "slow-agent", key: "slow-1", body: "long work" });
    const result = worker({
      server,
      agent: "slow-agent",
      mode: "slow-success",
      log,
      ackWait: 300,
      backoff: "300,300,300",
      extraEnv: { ALM_TEST_DELAY_MS: "1000" },
    });
    assert.equal(result.outcome, "acked");
    assert.equal(result.deliveryCount, 1);
  });

  await scenario("default backoff lease heartbeat prevents a competing worker redelivery", async () => {
    const outbox = join(tempDirectory, "backoff-heartbeat.db");
    const log = join(tempDirectory, "backoff-heartbeat.log");
    send({ server, outbox, from: "sender", to: "backoff-heartbeat-agent", key: "backoff-heartbeat-1", body: "long work" });
    const args = [
      cli, "worker", "--server", server, "--agent", "backoff-heartbeat-agent", "--once",
      "--wait-ms", "3000", "--ack-wait-ms", "30000",
      "--max-deliver", "3", "--backoff-ms", "500,2000,10000",
      "--handler-timeout-ms", "5000",
      "--", process.execPath, handler,
    ];
    const child = spawn(process.execPath, args, {
      cwd: skillDirectory,
      env: {
        ...process.env,
        ALM_TEST_MODE: "slow-success",
        ALM_TEST_LOG: log,
        ALM_TEST_DELAY_MS: "1200",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    const completed = new Promise((resolveChild) => {
      child.once("close", (status) => resolveChild({ status, stdout, stderr }));
    });
    await delay(650);
    const competing = worker({
      server,
      agent: "backoff-heartbeat-agent",
      mode: "success",
      log,
      ackWait: 30_000,
      backoff: "500,2000,10000",
    });
    assert.equal(competing.received, false);
    const slow = await completed;
    assert.equal(slow.status, 0, slow.stderr);
    assert.equal(jsonOutput(slow).outcome, "acked");
    assert.equal(readLog(log).length, 1);
  });

  await scenario("terminal failure publishes original event to DLQ", async () => {
    const outbox = join(tempDirectory, "terminal.db");
    const log = join(tempDirectory, "terminal.log");
    send({ server, outbox, from: "sender", to: "terminal-agent", key: "terminal-1", body: "bad" });
    assert.equal(worker({ server, agent: "terminal-agent", mode: "terminal", log }).outcome, "dlq");
    const dlq = jsonOutput(cliRun(["dlq", "--server", server, "--agent", "terminal-agent"]));
    assert.equal(dlq.count, 1);
    assert.equal(dlq.messages[0].data.original.data.body, "bad");
  });

  await scenario("an explicit re-drive preserves CloudEvent identity but gets a new transport delivery", async () => {
    const agent = "redrive-agent";
    const outbox = join(tempDirectory, "redrive.db");
    const log = join(tempDirectory, "redrive.log");
    const eventId = "redrive-semantic-event";
    send({ server, outbox, from: "sender", to: agent, key: "redrive-original", body: "retry me", eventId });
    assert.equal(worker({ server, agent, mode: "success", log }).outcome, "acked");
    send({ server, outbox, from: "sender", to: agent, key: "redrive-explicit-1", body: "retry me", eventId });
    assert.equal(worker({ server, agent, mode: "success", log }).outcome, "acked");
    const handled = readLog(log);
    assert.equal(handled.length, 2);
    assert.deepEqual(handled.map((entry) => entry.eventId), [eventId, eventId]);
  });

  await scenario("rejected payload bytes remain recoverable through the DLQ reference", async () => {
    const agents = ["rejected-payload-agent-a", "rejected-payload-agent-b"];
    const nc = await connectBroker({ server, name: "alm-e2e-rejected-payload" });
    try {
      const raw = Uint8Array.from([0xff, 0x00, 0x7f]);
      for (const agent of agents) {
        await ensureConsumer(nc, agent);
        await jetstream(nc).publish(inboxSubject(agent), raw);
        const rejected = worker({
          server, agent, mode: "success",
          log: join(tempDirectory, `${agent}-handler-must-not-run.log`),
        });
        assert.equal(rejected.outcome, "dlq");
        const dlq = jsonOutput(cliRun(["dlq", "--server", server, "--agent", agent]));
        const reference = dlq.messages[0].data.original.data.rawReference;
        assert.equal(reference.stream, REJECTED_STREAM);
        assert.equal(reference.bytes, raw.byteLength);
        const stored = await jetstreamManager(nc).then((manager) => manager.direct.getMessage(
          REJECTED_STREAM,
          { last_by_subj: reference.subject },
        ));
        assert.deepEqual([...stored.data], [...raw]);
      }
    } finally {
      await nc.drain();
    }
  });

  await scenario("DLQ outage leaves the original delivery recoverable without rerunning the handler", async () => {
    const agent = "dlq-outage-agent";
    const outbox = join(tempDirectory, "dlq-outage.db");
    const log = join(tempDirectory, "dlq-outage.log");
    send({ server, outbox, from: "sender", to: agent, key: "dlq-outage-1", body: "preserve me" });

    const nc = await connectBroker({ server, name: "alm-e2e-dlq-outage" });
    const jsm = await jetstreamManager(nc);
    let subjectsTampered = false;
    try {
      await jsm.streams.update(DLQ_STREAM, { subjects: ["alm.disabled.*"] });
      subjectsTampered = true;
      const failed = cliRun([
        "worker", "--server", server, "--agent", agent, "--once",
        "--wait-ms", "3000", "--ack-wait-ms", "300",
        "--max-deliver", "5", "--backoff-ms", "150,150,150,150,150",
        "--handler-timeout-ms", "5000",
        "--", process.execPath, handler,
      ], {
        allow: [1],
        env: {
          ALM_TEST_MODE: "terminal",
          ALM_TEST_LOG: log,
        },
      });
      assert.equal(failed.status, 1);
      assert.match(jsonError(failed).error, /stream|subject|timeout|no response/i);
    } finally {
      if (subjectsTampered) {
        await jsm.streams.update(DLQ_STREAM, { subjects: ["alm.v1.dlq.*.*.*"] });
      }
      await nc.drain();
    }

    await delay(250);
    const recovered = worker({
      server,
      agent,
      mode: "success",
      log,
      ackWait: 300,
      maxDeliver: 5,
      backoff: "150,150,150,150,150",
    });
    assert.equal(recovered.outcome, "dlq");
    assert.equal(recovered.resumedTerminal, true);
    assert.ok(recovered.deliveryCount >= 2);
    assert.equal(readLog(log).length, 1);
    const dlq = jsonOutput(cliRun(["dlq", "--server", server, "--agent", agent]));
    assert.equal(dlq.count, 1);
    assert.equal(dlq.messages[0].data.original.data.body, "preserve me");
  });

  await scenario("near-limit terminal message remains intact in the larger DLQ envelope", async () => {
    const outbox = join(tempDirectory, "large-terminal.db");
    const log = join(tempDirectory, "large-terminal.log");
    const bodyPath = join(tempDirectory, "large-body.txt");
    const largeBody = "x".repeat(1024 * 1024 - 2_048);
    writeFileSync(bodyPath, largeBody);
    const sent = jsonOutput(cliRun([
      "send", "--server", server, "--outbox", outbox,
      "--from", "sender", "--to", "large-terminal-agent",
      "--body-file", bodyPath, "--idempotency-key", "large-terminal-1",
    ]));
    assert.equal(sent.ok, true);
    assert.equal(worker({
      server, agent: "large-terminal-agent", mode: "terminal", log,
    }).outcome, "dlq");
    const dlq = jsonOutput(cliRun([
      "dlq", "--server", server, "--agent", "large-terminal-agent",
    ]));
    assert.equal(dlq.count, 1);
    assert.equal(dlq.messages[0].data.original.data.body.length, largeBody.length);
  });

  await scenario("near-limit event with a large identifier fits in the bounded DLQ envelope", async () => {
    const outbox = join(tempDirectory, "large-identifier.db");
    const log = join(tempDirectory, "large-identifier.log");
    const bodyPath = join(tempDirectory, "large-identifier-body.txt");
    const eventId = "i".repeat(48 * 1024);
    const prototype = createEvent({
      id: eventId,
      from: "sender",
      recipient: "large-identifier-agent",
      body: "",
    });
    const body = "x".repeat(
      MAX_EVENT_BYTES - Buffer.byteLength(stableJson(prototype), "utf8"),
    );
    assert.equal(
      Buffer.byteLength(stableJson(createEvent({
        id: eventId,
        from: "sender",
        recipient: "large-identifier-agent",
        body,
      })), "utf8"),
      MAX_EVENT_BYTES,
    );
    writeFileSync(bodyPath, body);
    const sent = jsonOutput(cliRun([
      "send", "--server", server, "--outbox", outbox,
      "--from", "sender", "--to", "large-identifier-agent",
      "--body-file", bodyPath, "--event-id", eventId,
      "--idempotency-key", "large-identifier-1",
    ]));
    assert.equal(sent.ok, true);
    assert.equal(worker({
      server, agent: "large-identifier-agent", mode: "terminal", log,
    }).outcome, "dlq");
    const dlq = jsonOutput(cliRun([
      "dlq", "--server", server, "--agent", "large-identifier-agent",
    ]));
    assert.equal(dlq.count, 1);
    assert.equal(dlq.messages[0].data.original.id.length, eventId.length);
    assert.equal(dlq.messages[0].data.original.data.body.length, body.length);
  });

  await scenario("max delivery moves repeated transient failure to DLQ", async () => {
    const outbox = join(tempDirectory, "max-deliver.db");
    const log = join(tempDirectory, "max-deliver.log");
    send({ server, outbox, from: "sender", to: "max-agent", key: "max-1", body: "always bad" });
    assert.equal(worker({
      server, agent: "max-agent", mode: "always-fail", log, maxDeliver: 2, backoff: "150,150",
    }).outcome, "retry");
    await delay(200);
    assert.equal(worker({
      server, agent: "max-agent", mode: "always-fail", log, maxDeliver: 2, backoff: "150,150",
    }).outcome, "dlq");
    const dlq = jsonOutput(cliRun(["dlq", "--server", server, "--agent", "max-agent"]));
    assert.equal(dlq.count, 1);
    assert.equal(dlq.messages[0].data.deliveryCount, 2);
  });

  await scenario("a crash on the final handler attempt uses the reserved DLQ delivery", async () => {
    const outbox = join(tempDirectory, "reserved-dlq.db");
    const log = join(tempDirectory, "reserved-dlq.log");
    send({ server, outbox, from: "sender", to: "reserved-dlq-agent", key: "reserved-1", body: "fail twice" });
    assert.equal(worker({
      server,
      agent: "reserved-dlq-agent",
      mode: "always-fail",
      log,
      maxDeliver: 2,
      ackWait: 400,
      backoff: "150,150",
    }).outcome, "retry");
    await delay(200);
    const claimed = run(
      process.execPath,
      [crashClaim, server, "reserved-dlq-agent", "2"],
      { allow: [17] },
    );
    assert.equal(JSON.parse(claimed.stdout).deliveryCount, 2);
    await delay(450);
    const reserved = worker({
      server,
      agent: "reserved-dlq-agent",
      mode: "success",
      log,
      maxDeliver: 2,
      ackWait: 400,
      backoff: "150,150",
    });
    assert.equal(reserved.outcome, "dlq");
    assert.equal(reserved.deliveryCount, 3);
    assert.equal(readLog(log).length, 1);
    const dlq = jsonOutput(cliRun([
      "dlq", "--server", server, "--agent", "reserved-dlq-agent",
    ]));
    assert.equal(dlq.count, 1);
    assert.equal(dlq.messages[0].data.deliveryCount, 3);
  });

  await scenario("DLQ listing filters by recipient and returns the newest limited results", async () => {
    for (const [agent, bodies] of [
      ["dlq-filter-a", ["a-1", "a-2", "a-3"]],
      ["dlq-filter-b", ["b-1", "b-2"]],
    ]) {
      for (const body of bodies) {
        const outbox = join(tempDirectory, `${body}.db`);
        const log = join(tempDirectory, `${body}.log`);
        send({ server, outbox, from: "sender", to: agent, key: body, body });
        assert.equal(worker({ server, agent, mode: "terminal", log }).outcome, "dlq");
      }
    }
    const listed = jsonOutput(cliRun([
      "dlq", "--server", server, "--agent", "dlq-filter-a", "--limit", "2",
    ]));
    assert.equal(listed.count, 2);
    assert.deepEqual(
      listed.messages.map((message) => message.data.original.data.body),
      ["a-3", "a-2"],
    );
  });

  await scenario("broadcast fan-out has independent per-recipient ack state", async () => {
    const outbox = join(tempDirectory, "broadcast.db");
    const logA = join(tempDirectory, "broadcast-a.log");
    const logB = join(tempDirectory, "broadcast-b.log");
    const nc = await connectBroker({ server, name: "alm-e2e-broadcast-consumers" });
    try {
      await ensureConsumer(nc, "broadcast-a");
      await ensureConsumer(nc, "broadcast-b");
    } finally {
      await nc.drain();
    }
    const sent = send({
      server,
      outbox,
      from: "coordinator",
      to: "*",
      recipients: "broadcast-a,broadcast-b",
      key: "broadcast-1",
      body: "fan out",
    });
    assert.equal(sent.deliveries.length, 2);
    assert.equal(worker({ server, agent: "broadcast-a", log: logA }).outcome, "acked");
    const statusB = jsonOutput(cliRun(["status", "--server", server, "--agent", "broadcast-b"]));
    assert.equal(statusB.pending, 1);
    assert.equal(worker({ server, agent: "broadcast-b", log: logB }).outcome, "acked");
    assert.equal(readLog(logA).length, 1);
    assert.equal(readLog(logB).length, 1);
  });

  process.stdout.write("E2E PASS\n");
} finally {
  try {
    docker(["down", "--volumes", "--remove-orphans"], dockerEnv);
  } finally {
    rmSync(tempDirectory, { recursive: true, force: true });
  }
}
