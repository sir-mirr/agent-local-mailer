#!/usr/bin/env node

import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";

import {
  DEFAULT_BACKOFF_MS,
  DEFAULT_SERVER,
  DLQ_STREAM,
  MESSAGE_STREAM,
  REJECTED_STREAM,
  TERMINAL_STREAM,
  Outbox,
  assertSafeServer,
  bootstrap,
  brokerScope,
  connectBroker,
  consumerStatus,
  enqueueSend,
  ensureConsumer,
  flushOutbox,
  inspectBroker,
  inspectOutbox,
  listDlq,
  MIN_PULL_EXPIRES_MS,
  processOne,
} from "./alm-core.mjs";

const VERSION = "2.0.0-poc";

function help() {
  return `Durable ALM ${VERSION}

Usage:
  alm.mjs bootstrap [--server URL] [--replicas 1] [--max-bytes N]
  alm.mjs doctor --agent ID
  alm.mjs send --from ID --to ID --body TEXT --idempotency-key KEY
  alm.mjs send --from ID --to '*' --recipients a,b --body TEXT --idempotency-key KEY
  alm.mjs relay [--once] [--outbox PATH]
  alm.mjs worker --agent ID [--once] [--max-ack-pending 1024] -- HANDLER [ARGS...]
  alm.mjs status --agent ID
  alm.mjs dlq --agent ID [--limit 20]

Connection:
  --server URL       Default: ALM_NATS_URL or nats://127.0.0.1:4222
  --creds PATH       Default: ALM_NATS_CREDS
  --outbox PATH      Default: ALM_OUTBOX or ~/.local/state/alm/outbox.db

Worker exit contract:
  0 = ack, 64 = terminal failure to DLQ, other = retry/backoff
`;
}

export function parseArgs(argv) {
  const booleanOptions = new Set(["help", "once", "version"]);
  const result = { _: [], handler: [] };
  let afterDash = false;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (afterDash) {
      result.handler.push(arg);
      continue;
    }
    if (arg === "--") {
      afterDash = true;
      continue;
    }
    if (!arg.startsWith("--")) {
      result._.push(arg);
      continue;
    }
    const equal = arg.indexOf("=");
    if (equal > 2) {
      const key = arg.slice(2, equal);
      if (booleanOptions.has(key)) throw new Error(`--${key} does not take a value`);
      result[key] = arg.slice(equal + 1);
      continue;
    }
    const key = arg.slice(2);
    if (booleanOptions.has(key)) {
      result[key] = true;
      continue;
    }
    const next = argv[index + 1];
    if (next !== undefined && !next.startsWith("--")) {
      result[key] = next;
      index += 1;
    } else {
      throw new Error(`--${key} requires a value`);
    }
  }
  return result;
}

function integer(value, fallback) {
  const parsed = Number(value ?? fallback);
  if (!Number.isInteger(parsed) || parsed < 0) throw new Error(`invalid integer: ${value}`);
  return parsed;
}

function positiveInteger(value, fallback) {
  const parsed = integer(value, fallback);
  if (parsed < 1) throw new Error(`invalid positive integer: ${value}`);
  return parsed;
}

function backoff(value) {
  if (!value) return [...DEFAULT_BACKOFF_MS];
  const parsed = String(value).split(",").map((item) => integer(item.trim()));
  if (!parsed.length) throw new Error("backoff list cannot be empty");
  return parsed;
}

function bodyFrom(args) {
  if (args["body-file"]) return readFileSync(String(args["body-file"]), "utf8");
  if (args.body !== undefined) return String(args.body);
  throw new Error("--body or --body-file is required");
}

function connectionOptions(args, name) {
  return {
    server: args.server || process.env.ALM_NATS_URL,
    creds: args.creds || process.env.ALM_NATS_CREDS,
    name,
  };
}

function configuredBrokerScope(args) {
  const server = args.server || process.env.ALM_NATS_URL || DEFAULT_SERVER;
  const creds = args.creds || process.env.ALM_NATS_CREDS;
  assertSafeServer(server, creds);
  return brokerScope(
    server,
    creds,
  );
}

function validateCommandArgs(args, command) {
  const allowed = {
    bootstrap: ["server", "creds", "replicas", "max-age-ms", "duplicate-window-ms", "max-message-bytes", "max-messages", "max-bytes", "max-messages-per-subject"],
    doctor: ["server", "creds", "agent", "outbox"],
    send: ["server", "creds", "outbox", "from", "to", "body", "body-file", "idempotency-key", "recipients", "event-id", "type", "task-id", "correlation-id", "causation-id", "reply-to", "limit"],
    relay: ["server", "creds", "outbox", "once", "limit", "interval-ms"],
    worker: ["server", "creds", "agent", "once", "wait-ms", "ack-wait-ms", "max-deliver", "backoff-ms", "handler-timeout-ms", "replicas", "max-ack-pending"],
    status: ["server", "creds", "agent"],
    dlq: ["server", "creds", "agent", "limit"],
  }[command];
  if (!allowed) return;
  if (args._.length !== 1) throw new Error(`${command} received unexpected positional arguments`);
  const unknown = Object.keys(args).filter(
    (key) => !["_", "handler"].includes(key) && !allowed.includes(key),
  );
  if (unknown.length > 0) throw new Error(`unknown option for ${command}: --${unknown[0]}`);
}

function publicWorkerResult(result) {
  if (!result?.event) return result;
  const { event, ...rest } = result;
  return {
    ...rest,
    event: {
      specversion: event.specversion,
      id: event.id,
      source: event.source,
      type: event.type,
      time: event.time,
      subject: event.subject,
      recipient: event.recipient,
      taskid: event.taskid,
      correlationid: event.correlationid,
      causationid: event.causationid,
      replyto: event.replyto,
    },
  };
}

async function withConnection(args, name, fn) {
  const nc = await connectBroker(connectionOptions(args, name));
  try {
    return await fn(nc);
  } finally {
    await nc.drain();
  }
}

async function commandBootstrap(args) {
  const result = await withConnection(args, "alm-bootstrap", (nc) => bootstrap(nc, {
    replicas: integer(args.replicas, 1),
    maxAgeMs: integer(args["max-age-ms"], 30 * 24 * 60 * 60 * 1_000),
    duplicateWindowMs: integer(args["duplicate-window-ms"], 24 * 60 * 60 * 1_000),
    maxMessageBytes: integer(args["max-message-bytes"], 1024 * 1024),
    maxMessages: args["max-messages"] === undefined ? undefined : integer(args["max-messages"]),
    maxBytes: args["max-bytes"] === undefined ? undefined : integer(args["max-bytes"]),
    maxMessagesPerSubject: args["max-messages-per-subject"] === undefined
      ? undefined
      : integer(args["max-messages-per-subject"]),
  }));
  console.log(JSON.stringify({
    ok: true,
    streams: {
      [MESSAGE_STREAM]: { created: result.messages.created },
      [DLQ_STREAM]: { created: result.dlq.created },
      [TERMINAL_STREAM]: { created: result.terminal.created },
      [REJECTED_STREAM]: { created: result.rejected.created },
    },
  }));
}

async function commandSend(args) {
  if (args["idempotency-key"] === true) {
    throw new Error("--idempotency-key requires a value");
  }
  const idempotencyKey = args["idempotency-key"] === undefined
    ? randomUUID()
    : String(args["idempotency-key"]);
  const relayLimit = positiveInteger(args.limit, 100);
  const scope = configuredBrokerScope(args);
  const outbox = new Outbox(args.outbox, { brokerScope: scope });
  try {
    const deliveries = enqueueSend(outbox, {
      from: args.from,
      to: args.to,
      recipients: args.recipients,
      body: bodyFrom(args),
      idempotencyKey,
      eventId: args["event-id"],
      type: args.type || "io.alm.message",
      taskId: args["task-id"],
      correlationId: args["correlation-id"],
      causationId: args["causation-id"],
      replyTo: args["reply-to"],
    });
    let published = [];
    let publishError;
    const hasPendingDelivery = deliveries.some((item) => outbox.get(item.deliveryKey)?.state === "pending");
    if (hasPendingDelivery) {
      try {
        published = await withConnection(args, "alm-send", (nc) => flushOutbox(nc, outbox, {
          limit: relayLimit,
          stopOnError: true,
          brokerScope: scope,
        }));
      } catch (error) {
        const relayError = String(error);
        for (const delivery of deliveries) {
          if (outbox.get(delivery.deliveryKey)?.state === "pending") {
            outbox.markFailed(delivery.deliveryKey, relayError);
          }
        }
      }
    }
    const requestedKeys = new Set(deliveries.map((item) => item.deliveryKey));
    const requestedFailure = published.find(
      (item) => requestedKeys.has(item.key) && !item.ok,
    );
    const remainsPending = deliveries.some((item) => outbox.get(item.deliveryKey)?.state === "pending");
    if (requestedFailure) publishError = requestedFailure.error;
    if (remainsPending && !publishError) {
      publishError = deliveries
        .map((item) => outbox.get(item.deliveryKey)?.last_error)
        .find(Boolean) || "delivery remains queued after the current relay batch";
    }
    const relayWarnings = published.filter(
      (item) => !requestedKeys.has(item.key) && !item.ok,
    );
    const response = {
      ok: !publishError,
      idempotencyKey,
      eventId: deliveries[0]?.event.id,
      deliveries: deliveries.map((item) => ({
        recipient: item.event.recipient,
        key: item.deliveryKey,
        state: outbox.get(item.deliveryKey)?.state,
      })),
      published,
      ...(relayWarnings.length > 0 ? { relayWarnings } : {}),
    };
    if (publishError) response.queuedLocally = true;
    if (publishError) response.error = publishError;
    console.log(JSON.stringify(response));
    if (publishError) process.exitCode = 75;
  } finally {
    outbox.close();
  }
}

async function commandRelay(args) {
  const relayLimit = positiveInteger(args.limit, 100);
  const scope = configuredBrokerScope(args);
  const outbox = new Outbox(args.outbox, { brokerScope: scope });
  let stopping = false;
  const stop = () => { stopping = true; };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  try {
    do {
      let results = [];
      let error;
      try {
        results = await withConnection(args, "alm-relay", (nc) => flushOutbox(nc, outbox, {
          limit: relayLimit,
          brokerScope: scope,
        }));
      } catch (caught) {
        error = String(caught);
      }
      const ok = !error && results.every((item) => item.ok);
      console.log(JSON.stringify({
        ok,
        counts: outbox.counts(),
        results,
        ...(error ? { error } : {}),
      }));
      if (args.once) {
        if (!ok) process.exitCode = 75;
        break;
      }
      await delay(integer(args["interval-ms"], 2_000));
    } while (!stopping);
  } finally {
    outbox.close();
  }
}

async function commandWorker(args) {
  const agentId = String(args.agent || "").trim();
  if (!agentId) throw new Error("--agent is required");
  if (args.handler.length === 0) throw new Error("handler command is required after '--'");
  const ackWaitMs = integer(args["ack-wait-ms"], 30_000);
  const waitMs = integer(args["wait-ms"], 5_000);
  if (waitMs < MIN_PULL_EXPIRES_MS) {
    throw new Error(`--wait-ms must be at least ${MIN_PULL_EXPIRES_MS}`);
  }
  const maxDeliver = integer(args["max-deliver"], 5);
  const backoffMs = backoff(args["backoff-ms"]);
  const configuredBackoffMs = backoffMs.slice(0, maxDeliver);
  const nc = await connectBroker(connectionOptions(args, `alm-worker-${agentId}`));
  let stopping = false;
  const stop = () => { stopping = true; };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  try {
    const consumer = await ensureConsumer(nc, agentId, {
      ackWaitMs,
      maxDeliver,
      backoffMs: configuredBackoffMs,
      replicas: args.replicas === undefined ? undefined : integer(args.replicas),
      maxAckPending: integer(args["max-ack-pending"], 1024),
    });
    do {
      const result = await processOne(nc, consumer, agentId, args.handler, {
        waitMs,
        maxDeliver,
        backoffMs: configuredBackoffMs,
        handlerTimeoutMs: integer(args["handler-timeout-ms"], 15 * 60_000),
        ackWaitMs,
      });
      if (result.received || args.once) console.log(JSON.stringify(publicWorkerResult(result)));
      if (args.once) break;
    } while (!stopping);
  } finally {
    await nc.drain();
  }
}

async function commandStatus(args) {
  const agentId = String(args.agent || "").trim();
  if (!agentId) throw new Error("--agent is required");
  const info = await withConnection(args, "alm-status", (nc) => consumerStatus(nc, agentId));
  console.log(JSON.stringify({
    ok: true,
    agent: agentId,
    consumer: info.name,
    pending: info.num_pending,
    ackPending: info.num_ack_pending,
    redelivered: info.num_redelivered,
    delivered: info.delivered,
    ackFloor: info.ack_floor,
  }));
}

async function commandDlq(args) {
  const agentId = String(args.agent || "").trim();
  if (!agentId) throw new Error("--agent is required");
  const messages = await withConnection(args, "alm-dlq", (nc) => listDlq(nc, agentId, integer(args.limit, 20)));
  console.log(JSON.stringify({ ok: true, agent: agentId, count: messages.length, messages }));
}

async function commandDoctor(args) {
  const agentId = String(args.agent || "").trim();
  if (!agentId) throw new Error("--agent is required");
  const report = await withConnection(args, "alm-doctor", async (nc) => {
    const inspected = await inspectBroker(nc, agentId);
    return {
      server: nc.getServer(),
      streams: {
        [MESSAGE_STREAM]: inspected.messages.config,
        [DLQ_STREAM]: inspected.dlq.config,
        [TERMINAL_STREAM]: inspected.terminal.config,
        [REJECTED_STREAM]: inspected.rejected.config,
      },
      consumer: { name: inspected.consumer.name, config: inspected.consumer.config },
    };
  });
  report.outbox = inspectOutbox(args.outbox);
  if (
    report.outbox.brokerScope
    && report.outbox.brokerScope !== configuredBrokerScope(args)
  ) {
    throw new Error("outbox is bound to a different broker scope");
  }
  console.log(JSON.stringify({ ok: true, ...report }));
}

export async function main(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);
  const command = args._[0];
  if (command === "version" || args.version) {
    console.log(VERSION);
    return;
  }
  if (!command || command === "help" || args.help) {
    console.log(help());
    return;
  }
  validateCommandArgs(args, command);
  switch (command) {
    case "bootstrap": return commandBootstrap(args);
    case "doctor": return commandDoctor(args);
    case "send": return commandSend(args);
    case "relay": return commandRelay(args);
    case "worker": return commandWorker(args);
    case "status": return commandStatus(args);
    case "dlq": return commandDlq(args);
    default: throw new Error(`unknown command '${command}'`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(JSON.stringify({ ok: false, error: String(error) }));
    process.exitCode = 1;
  });
}
