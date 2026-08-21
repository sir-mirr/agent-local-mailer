#!/usr/bin/env node

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const scriptDirectory = dirname(fileURLToPath(import.meta.url));
const skillDirectory = resolve(scriptDirectory, "..");
const cli = join(scriptDirectory, "alm.mjs");
const runtimeHandler = join(scriptDirectory, "fixtures", "agent-runtime-handler.mjs");
const captureHandler = join(scriptDirectory, "fixtures", "handler.mjs");
const fakeClaude = join(scriptDirectory, "fixtures", "fake-claude.mjs");
const fakeCodex = join(scriptDirectory, "fixtures", "fake-codex.mjs");
const compose = join(skillDirectory, "assets", "compose.yaml");
const tempDirectory = mkdtempSync(join(tmpdir(), "alm-agent-e2e-"));
const workspace = join(tempDirectory, "workspace");
const transcript = join(tempDirectory, "runtime-transcript.jsonl");
const finalLog = join(tempDirectory, "coordinator.log");
const composeProject = `alm-agent-e2e-${process.pid}`;
const nonce = "A7B9C2";
const taskId = `agent-roundtrip-${process.pid}`;
mkdirSync(workspace, { recursive: true });

function run(command, args, { env = {}, allow = [0], timeout = 300_000 } = {}) {
  const result = spawnSync(command, args, {
    cwd: workspace,
    encoding: "utf8",
    env: { ...process.env, ...env },
    timeout,
  });
  if (!allow.includes(result.status)) {
    throw new Error([
      `${command} ${args.join(" ")} exited ${result.status}`,
      result.stdout,
      result.stderr,
      result.error,
    ].filter(Boolean).join("\n"));
  }
  return result;
}

function docker(args, env) {
  return run("docker", ["compose", "-p", composeProject, "-f", compose, ...args], {
    env,
    timeout: 120_000,
  });
}

function cliRun(args, options = {}) {
  return run(process.execPath, [cli, ...args], options);
}

function jsonOutput(result) {
  const lines = result.stdout.trim().split("\n").filter(Boolean);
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

async function waitForPort(port) {
  const deadline = Date.now() + 30_000;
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
  throw new Error(`local NATS port ${port} did not become ready`);
}

function runtimeWorker(server, agent, runtime, outbox) {
  const invocation = cliRun([
    "worker", "--server", server, "--agent", agent, "--once",
    "--wait-ms", "5000", "--ack-wait-ms", "30000",
    "--max-deliver", "3", "--backoff-ms", "1000,2000,5000",
    "--handler-timeout-ms", "240000",
    "--", process.execPath, runtimeHandler,
  ], {
    env: {
      ALM_RUNTIME_KIND: runtime,
      ALM_RUNTIME_CLI: cli,
      ALM_RUNTIME_SERVER: server,
      ALM_RUNTIME_OUTBOX: outbox,
      ALM_RUNTIME_WORKSPACE: workspace,
      ALM_RUNTIME_TRANSCRIPT: transcript,
    },
  });
  const result = jsonOutput(invocation);
  if (result.outcome !== "acked") {
    let trace = "";
    try {
      trace = readFileSync(transcript, "utf8");
    } catch {}
    throw new Error([
      `${runtime} did not ack its inbound event: ${JSON.stringify(result)}`,
      invocation.stderr,
      trace,
    ].filter(Boolean).join("\n"));
  }
  return result;
}

function capture(server, agent, logPath) {
  const result = jsonOutput(cliRun([
    "worker", "--server", server, "--agent", agent, "--once",
    "--wait-ms", "5000", "--ack-wait-ms", "5000",
    "--", process.execPath, captureHandler,
  ], {
    env: { ALM_TEST_MODE: "success", ALM_TEST_LOG: logPath },
  }));
  assert.equal(result.outcome, "acked");
  return {
    result,
    event: JSON.parse(readFileSync(logPath, "utf8").trim()),
  };
}

const mode = process.env.ALM_AGENT_E2E_MODE || "full";
if (!new Set(["full", "codex-only", "fake"]).has(mode)) {
  throw new Error(`unsupported ALM_AGENT_E2E_MODE '${mode}'`);
}
let codexVersion;
let claudeVersion;
if (mode === "fake") {
  process.env.ALM_RUNTIME_CLAUDE_BIN = fakeClaude;
  process.env.ALM_RUNTIME_CODEX_BIN = fakeCodex;
  claudeVersion = "deterministic-fake";
  codexVersion = "deterministic-fake";
} else {
  codexVersion = run("codex", ["--version"]).stdout.trim();
}
if (mode === "full") {
  claudeVersion = run("claude", ["--version"]).stdout.trim();
  const authResult = run("claude", ["auth", "status"], { allow: [0, 1] });
  let auth;
  try {
    auth = JSON.parse(authResult.stdout);
  } catch {
    throw new Error(`unable to parse claude auth status: ${authResult.stdout || authResult.stderr}`);
  }
  if (!auth.loggedIn) {
    rmSync(tempDirectory, { recursive: true, force: true });
    throw new Error("Claude live E2E requires an authenticated local CLI; run 'claude auth login' and retry");
  }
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
  assert.equal(jsonOutput(cliRun(["bootstrap", "--server", server])).ok, true);

  if (mode === "codex-only") {
    const seed = jsonOutput(cliRun([
      "send", "--server", server, "--outbox", join(tempDirectory, "synthetic-claude-outbox.db"),
      "--from", "claude-e2e", "--to", "codex-e2e",
      "--body", `CLAUDE_HANDOFF nonce=${nonce}`,
      "--idempotency-key", `${taskId}:claude-handoff`,
      "--type", "io.alm.task.request", "--task-id", taskId,
      "--reply-to", "claude-e2e",
    ]));
    assert.equal(seed.ok, true);
    const codex = runtimeWorker(
      server,
      "codex-e2e",
      "codex",
      join(tempDirectory, "codex-outbox.db"),
    );
    const received = capture(server, "claude-e2e", finalLog);
    assert.equal(received.event.taskId, taskId);
    assert.equal(received.event.type, "io.alm.task.status");
    assert.equal(received.event.body, `CODEX_REPLY nonce=${nonce} reversed=${[...nonce].reverse().join("")}`);
    assert.equal(received.event.correlationId, seed.eventId);
    assert.equal(received.event.causationId, codex.event.id);
    const traces = readFileSync(transcript, "utf8").trim().split("\n").map(JSON.parse);
    assert.deepEqual(traces.map((item) => item.runtime), ["codex"]);
    assert.ok(traces[0].finalText.includes("CODEX_SENT"));
    process.stdout.write(JSON.stringify({
      ok: true,
      mode,
      taskId,
      route: ["synthetic-claude", "codex-e2e", "claude-e2e"],
      finalBody: received.event.body,
      runtimeVersions: { codex: codexVersion },
    }) + "\n");
  } else {
    const seed = jsonOutput(cliRun([
      "send", "--server", server, "--outbox", join(tempDirectory, "coordinator-outbox.db"),
      "--from", "test-coordinator", "--to", "claude-e2e",
      "--body", `BEGIN ${nonce}`,
      "--idempotency-key", `${taskId}:begin`,
      "--type", "io.alm.task.request", "--task-id", taskId,
      "--reply-to", "test-coordinator",
    ]));
    assert.equal(seed.ok, true);
    const claudeFirst = runtimeWorker(
      server, "claude-e2e", "claude", join(tempDirectory, "claude-outbox.db"),
    );
    const codex = runtimeWorker(
      server, "codex-e2e", "codex", join(tempDirectory, "codex-outbox.db"),
    );
    const claudeSecond = runtimeWorker(
      server, "claude-e2e", "claude", join(tempDirectory, "claude-outbox.db"),
    );
    const received = capture(server, "test-coordinator", finalLog);
    assert.equal(received.event.taskId, taskId);
    assert.equal(received.event.type, "io.alm.task.status");
    assert.equal(received.event.body, `CLAUDE_VERIFIED nonce=${nonce} reversed=${[...nonce].reverse().join("")} valid=true`);
    assert.equal(received.event.correlationId, seed.eventId);
    assert.equal(received.event.causationId, claudeSecond.event.id);
    const traces = readFileSync(transcript, "utf8").trim().split("\n").map(JSON.parse);
    assert.deepEqual(traces.map((item) => item.runtime), ["claude", "codex", "claude"]);
    assert.ok(traces[0].finalText.includes("CLAUDE_SENT"));
    assert.ok(traces[1].finalText.includes("CODEX_SENT"));
    assert.ok(traces[2].finalText.includes("CLAUDE_VERIFIED_SENT"));
    assert.equal(codex.event.taskid, taskId);
    assert.equal(claudeFirst.event.taskid, taskId);
    assert.equal(codex.event.correlationid, seed.eventId);
    assert.equal(codex.event.causationid, claudeFirst.event.id);
    assert.equal(claudeSecond.event.correlationid, seed.eventId);
    assert.equal(claudeSecond.event.causationid, codex.event.id);
    process.stdout.write(JSON.stringify({
      ok: true,
      mode,
      taskId,
      nonce,
      route: ["test-coordinator", "claude-e2e", "codex-e2e", "claude-e2e", "test-coordinator"],
      eventIds: [seed.eventId, claudeFirst.event.id, codex.event.id, claudeSecond.event.id, received.result.event.id],
      finalBody: received.event.body,
      runtimeVersions: { claude: claudeVersion, codex: codexVersion },
    }) + "\n");
  }
} finally {
  try {
    docker(["down", "--volumes", "--remove-orphans"], dockerEnv);
  } finally {
    rmSync(tempDirectory, { recursive: true, force: true });
  }
}
