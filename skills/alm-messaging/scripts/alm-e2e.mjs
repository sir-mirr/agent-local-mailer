#!/usr/bin/env node

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const scriptDirectory = dirname(fileURLToPath(import.meta.url));
const skillDirectory = resolve(scriptDirectory, "..");
const cli = join(scriptDirectory, "alm.mjs");
const handler = join(scriptDirectory, "fixtures", "handler.mjs");
const crashClaim = join(scriptDirectory, "fixtures", "claim-and-crash.mjs");
const compose = join(skillDirectory, "assets", "compose.yaml");
const tempDirectory = mkdtempSync(join(tmpdir(), "alm-focused-e2e-"));
const composeProject = `alm-focused-e2e-${process.pid}`;

function run(command, args, { env = {}, allow = [0] } = {}) {
  const result = spawnSync(command, args, {
    cwd: skillDirectory,
    encoding: "utf8",
    env: { ...process.env, ...env },
    timeout: 60_000,
    maxBuffer: 4 * 1024 * 1024,
  });
  if (!allow.includes(result.status)) {
    throw new Error([`${command} ${args.join(" ")} exited ${result.status}`, result.stdout, result.stderr, result.error]
      .filter(Boolean).join("\n"));
  }
  return result;
}

function cliRun(args, options) {
  return run(process.execPath, [cli, ...args], options);
}

function jsonOutput(result) {
  return JSON.parse(result.stdout.trim().split("\n").filter(Boolean).at(-1));
}

function jsonError(result) {
  return JSON.parse(result.stderr.trim().split("\n").filter(Boolean).at(-1));
}

function docker(args, env) {
  return run("docker", ["compose", "-p", composeProject, "-f", compose, ...args], { env });
}

async function freePort() {
  return new Promise((resolvePort, reject) => {
    const server = net.createServer();
    server.once("error", reject);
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
      socket.once("connect", () => { socket.destroy(); resolveConnected(true); });
      socket.once("error", () => resolveConnected(false));
      socket.setTimeout(300, () => { socket.destroy(); resolveConnected(false); });
    });
    if (connected) return;
    await delay(100);
  }
  throw new Error(`port ${port} did not become ready`);
}

function send({ server, outbox, from = "sender", to, key, body }) {
  return jsonOutput(cliRun([
    "send", "--server", server, "--outbox", outbox,
    "--from", from, "--to", to, "--body", body,
    "--idempotency-key", key,
  ]));
}

function worker({ server, agent, mode = "success", log, maxDeliver = 3, ackWait = 400, backoff = "200,200,200", handlerTimeout = 5_000 }) {
  return jsonOutput(cliRun([
    "worker", "--server", server, "--agent", agent, "--once",
    "--wait-ms", "3000", "--ack-wait-ms", String(ackWait),
    "--max-deliver", String(maxDeliver), "--backoff-ms", backoff,
    "--handler-timeout-ms", String(handlerTimeout),
    "--", process.execPath, handler,
  ], { env: { ALM_TEST_MODE: mode, ALM_TEST_LOG: log || "" } }));
}

function status(server, agent) {
  return jsonOutput(cliRun(["status", "--server", server, "--agent", agent]));
}

function logEntries(path) {
  try {
    return readFileSync(path, "utf8").trim().split("\n").filter(Boolean).map(JSON.parse);
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
}

async function scenario(name, callback) {
  await callback();
  process.stdout.write(`ok - ${name}\n`);
}

const natsPort = await freePort();
const monitorPort = await freePort();
const server = `nats://127.0.0.1:${natsPort}`;
const dockerEnv = { ALM_NATS_PORT: String(natsPort), ALM_NATS_MONITOR_PORT: String(monitorPort) };

try {
  docker(["up", "-d", "--wait"], dockerEnv);
  await waitForPort(natsPort);
  assert.equal(jsonOutput(cliRun(["bootstrap", "--server", server])).ok, true);

  await scenario("1. handler exit before ACK redelivers the same message", async () => {
    const agent = "exit-before-ack";
    const outbox = join(tempDirectory, "exit-before-ack.db");
    const log = join(tempDirectory, "exit-before-ack.log");
    const sent = send({ server, outbox, to: agent, key: "exit-1", body: "retry me" });
    const first = worker({ server, agent, mode: "always-fail", log, backoff: "200,200,200" });
    assert.equal(first.outcome, "retry");
    await delay(250);
    const second = worker({ server, agent, mode: "success", log, backoff: "200,200,200" });
    assert.equal(second.outcome, "acked");
    assert.equal(second.event.id, sent.eventId);
    assert.deepEqual(logEntries(log).map((entry) => entry.deliveryCount), [1, 2]);
  });

  await scenario("2. successful handler is not delivered again", async () => {
    const agent = "ack-on-success";
    const outbox = join(tempDirectory, "ack-on-success.db");
    const log = join(tempDirectory, "ack-on-success.log");
    send({ server, outbox, to: agent, key: "ack-1", body: "once" });
    assert.equal(worker({ server, agent, log }).outcome, "acked");
    assert.equal(worker({ server, agent, log }).received, false);
    assert.equal(logEntries(log).length, 1);
  });

  await scenario("3. handler timeout is nacked with backoff", async () => {
    const agent = "timeout-retry";
    const outbox = join(tempDirectory, "timeout.db");
    const log = join(tempDirectory, "timeout.log");
    send({ server, outbox, to: agent, key: "timeout-1", body: "slow" });
    const timedOut = worker({ server, agent, mode: "timeout-exit-zero", log, handlerTimeout: 100, backoff: "200,200,200" });
    assert.equal(timedOut.outcome, "retry");
    assert.match(timedOut.error, /timed out/);
    await delay(250);
    assert.equal(worker({ server, agent, log, backoff: "200,200,200" }).outcome, "acked");
  });

  await scenario("4. a restarted worker recovers an unacknowledged delivery", async () => {
    const agent = "restart-recovery";
    const outbox = join(tempDirectory, "restart.db");
    const log = join(tempDirectory, "restart.log");
    send({ server, outbox, to: agent, key: "restart-1", body: "survive worker" });
    const claimed = run(process.execPath, [crashClaim, server, agent], { allow: [17] });
    assert.equal(JSON.parse(claimed.stdout).deliveryCount, 1);
    await delay(450);
    const recovered = worker({ server, agent, log, ackWait: 400, backoff: "400,400,400" });
    assert.equal(recovered.outcome, "acked");
    assert.equal(recovered.deliveryCount, 2);
  });

  await scenario("5. broker restart preserves pending work and the producer outbox", async () => {
    const agent = "broker-recovery";
    const pendingAgent = "broker-pending-recovery";
    const outbox = join(tempDirectory, "broker-outage.db");
    const log = join(tempDirectory, "broker-outage.log");
    const pendingLog = join(tempDirectory, "broker-pending.log");
    send({
      server,
      outbox: join(tempDirectory, "broker-pending.db"),
      to: pendingAgent,
      key: "broker-pending-1",
      body: "already in broker",
    });
    docker(["stop", "nats"], dockerEnv);
    const queued = jsonOutput(cliRun([
      "send", "--server", server, "--outbox", outbox,
      "--from", "sender", "--to", agent, "--body", "survive broker",
      "--idempotency-key", "broker-1",
    ], { allow: [75] }));
    assert.equal(queued.queuedLocally, true);
    docker(["start", "nats"], dockerEnv);
    await waitForPort(natsPort);
    assert.equal(worker({ server, agent: pendingAgent, log: pendingLog }).outcome, "acked");
    const relay = jsonOutput(cliRun(["relay", "--server", server, "--outbox", outbox, "--once"]));
    assert.equal(relay.counts.pending, 0);
    assert.equal(worker({ server, agent, log }).outcome, "acked");
  });

  await scenario("6. repeated failure moves to DLQ and does not block later work", async () => {
    const agent = "poison-message";
    const outbox = join(tempDirectory, "poison.db");
    const log = join(tempDirectory, "poison.log");
    send({ server, outbox, to: agent, key: "poison-1", body: "bad" });
    assert.equal(worker({ server, agent, mode: "always-fail", log, maxDeliver: 2, backoff: "200,200" }).outcome, "retry");
    await delay(250);
    assert.equal(worker({ server, agent, mode: "always-fail", log, maxDeliver: 2, backoff: "200,200" }).outcome, "dlq");
    const dlq = jsonOutput(cliRun(["dlq", "--server", server, "--agent", agent]));
    assert.equal(dlq.count, 1);
    send({ server, outbox, to: agent, key: "normal-1", body: "good" });
    assert.equal(worker({ server, agent, log, maxDeliver: 2, backoff: "200,200" }).outcome, "acked");
  });

  await scenario("7. identical idempotency key and request do not duplicate", async () => {
    const agent = "dedup-same";
    const outbox = join(tempDirectory, "dedup.db");
    const log = join(tempDirectory, "dedup.log");
    const first = send({ server, outbox, to: agent, key: "same-1", body: "same" });
    const second = send({ server, outbox, to: agent, key: "same-1", body: "same" });
    assert.equal(first.eventId, second.eventId);
    assert.equal(worker({ server, agent, log }).outcome, "acked");
    assert.equal(worker({ server, agent, log }).received, false);
  });

  await scenario("8. changed input cannot reuse an idempotency key", async () => {
    const agent = "dedup-change";
    const outbox = join(tempDirectory, "dedup-change.db");
    send({ server, outbox, to: agent, key: "change-1", body: "one" });
    const rejected = cliRun([
      "send", "--server", server, "--outbox", outbox,
      "--from", "sender", "--to", agent, "--body", "two",
      "--idempotency-key", "change-1",
    ], { allow: [1] });
    assert.match(jsonError(rejected).error, /different payload/);
  });

  await scenario("9. status and doctor report broker and handler state", async () => {
    const agent = "diagnostics";
    const outbox = join(tempDirectory, "diagnostics.db");
    const log = join(tempDirectory, "diagnostics.log");
    send({ server, outbox, to: agent, key: "diag-1", body: "inspect" });
    const pending = status(server, agent);
    assert.equal(pending.pending, 1);
    assert.equal(pending.inFlight, 0);
    assert.equal(pending.dlq, 0);
    assert.ok(pending.oldestPendingAgeMs >= 0);
    assert.equal(pending.lastHandlerError, null);
    assert.equal(worker({ server, agent, mode: "always-fail", log, maxDeliver: 2, ackWait: 400, backoff: "400,400" }).outcome, "retry");
    await delay(450);
    const claimed = run(process.execPath, [crashClaim, server, agent, "2"], { allow: [17] });
    assert.equal(JSON.parse(claimed.stdout).deliveryCount, 2);
    const retrying = status(server, agent);
    assert.equal(retrying.inFlight, 1);
    assert.equal(retrying.retry, 1);
    assert.match(retrying.lastHandlerError, /exited 1/);
    const doctor = jsonOutput(cliRun(["doctor", "--server", server, "--agent", agent, "--outbox", outbox]));
    assert.equal(doctor.diagnostics.inFlight, retrying.inFlight);
    assert.equal(doctor.diagnostics.retry, retrying.retry);
    assert.equal(doctor.diagnostics.lastHandlerError, retrying.lastHandlerError);
    await delay(450);
    assert.equal(worker({ server, agent, log, maxDeliver: 2, ackWait: 400, backoff: "400,400" }).outcome, "dlq");
    const terminal = status(server, agent);
    assert.equal(terminal.pending, 0);
    assert.equal(terminal.inFlight, 0);
    assert.equal(terminal.dlq, 1);
    assert.equal(terminal.oldestPendingAgeMs, null);
  });

  process.stdout.write("FOCUSED E2E PASS (9/9)\n");
} finally {
  try { docker(["down", "-v", "--remove-orphans"], dockerEnv); } catch {}
  rmSync(tempDirectory, { recursive: true, force: true });
}
