import { createHash, randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { spawn } from "node:child_process";

import {
  AckPolicy,
  DeliverPolicy,
  DiscardPolicy,
  ReplayPolicy,
  RetentionPolicy,
  StorageType,
  jetstream,
  jetstreamManager,
} from "@nats-io/jetstream";
import { connect, credsAuthenticator, nanos } from "@nats-io/transport-node";

export const MESSAGE_STREAM = "ALM_MESSAGES";
export const DLQ_STREAM = "ALM_DLQ";
export const TERMINAL_STREAM = "ALM_TERMINAL";
export const REJECTED_STREAM = "ALM_REJECTED";
export const DEFAULT_SERVER = "nats://127.0.0.1:4222";
export const DEFAULT_BACKOFF_MS = Object.freeze([500, 2_000, 10_000, 60_000, 300_000]);
export const MAX_EVENT_BYTES = 1024 * 1024;
export const PUBLISH_HEADER_RESERVE_BYTES = 1024;
export const DEFAULT_MAX_ACK_PENDING = 1024;
export const MIN_ACK_DEADLINE_MS = 30;
export const MIN_PULL_EXPIRES_MS = 1_000;
export const MAX_JSON_DEPTH = 100;
export const DEFAULT_MAX_MESSAGES = 1_000_000;
export const DEFAULT_MAX_BYTES = 10 * 1024 * 1024 * 1024;
export const DEFAULT_MAX_MESSAGES_PER_SUBJECT = 100_000;
export const MAX_DLQ_INDEX_ENTRIES = 1_000;
export const TASKKILL_TIMEOUT_MS = 5_000;

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });
const sqliteWaitArray = new Int32Array(new SharedArrayBuffer(4));

function sqliteBusyRetry(operation, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      return operation();
    } catch (error) {
      const busy = error?.errcode === 5 || /database is (?:locked|busy)/i.test(String(error));
      if (!busy || Date.now() >= deadline) throw error;
      Atomics.wait(sqliteWaitArray, 0, 0, 10 + (process.pid % 41));
    }
  }
}

export function defaultOutboxPath() {
  return resolve(process.env.ALM_OUTBOX || `${homedir()}/.local/state/alm/outbox.db`);
}

export function subjectToken(agentId) {
  const value = requireText(agentId, "agent ID");
  if (Buffer.byteLength(value, "utf8") > 256) throw new Error("agent ID exceeds 256 UTF-8 bytes");
  return Buffer.from(value, "utf8").toString("base64url");
}

export function inboxSubject(agentId) {
  return `alm.v1.inbox.${subjectToken(agentId)}`;
}

export function dlqSubject(agentId) {
  return `alm.v1.dlq.${subjectToken(agentId)}`;
}

export function terminalSubject(event, agentId) {
  return `alm.v1.terminal.${subjectToken(agentId)}.${deliveryIdentity(event, agentId)}`;
}

export function dlqEntrySubject(agentId, identity) {
  const value = requireText(identity, "DLQ identity");
  if (!/^[a-f0-9]{64}$/.test(value)) throw new Error("DLQ identity must be a SHA-256 hex value");
  return `alm.v1.dlq.${subjectToken(agentId)}.entry.${value}`;
}

export function dlqIndexSubject(agentId) {
  return `alm.v1.dlq.${subjectToken(agentId)}.index.head`;
}

export function consumerName(agentId) {
  return `alm_${createHash("sha256").update(requireText(agentId, "agent ID")).digest("hex").slice(0, 24)}`;
}

export function requireText(value, label) {
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error(`${label} is required`);
  }
  return value.trim();
}

export function parseRecipients(to, recipients) {
  const target = requireText(to, "recipient");
  if (target !== "*") return [target];
  const snapshot = String(recipients || "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
  const unique = [...new Set(snapshot)];
  if (unique.length === 0) {
    throw new Error("broadcast requires a finite --recipients agent-a,agent-b snapshot");
  }
  if (unique.includes("*")) throw new Error("broadcast recipient snapshot cannot contain '*'");
  return unique;
}

export function createEvent({
  id = randomUUID(),
  from,
  recipient,
  body,
  type = "io.alm.message",
  taskId,
  correlationId,
  causationId,
  replyTo,
  time = new Date().toISOString(),
}) {
  const sender = requireText(from, "sender");
  const target = requireText(recipient, "recipient");
  const eventType = requireText(type, "event type");
  if (body === undefined) throw new Error("body is required");
  const event = {
    specversion: "1.0",
    id: requireText(id, "event ID"),
    source: `agent://${encodeURIComponent(sender)}`,
    type: eventType,
    time,
    datacontenttype: "application/json",
    subject: taskId || `message/${id}`,
    recipient: target,
    data: typeof body === "string" ? { body } : body,
  };
  if (taskId) event.taskid = taskId;
  if (correlationId) event.correlationid = correlationId;
  if (causationId) event.causationid = causationId;
  if (replyTo) event.replyto = replyTo;
  return event;
}

export function eventSender(event) {
  const prefix = "agent://";
  return typeof event?.source === "string" && event.source.startsWith(prefix)
    ? decodeURIComponent(event.source.slice(prefix.length))
    : "";
}

export function stableJson(value) {
  const ancestors = new Set();
  const encode = (current, depth) => {
    if (depth > MAX_JSON_DEPTH) throw new Error(`JSON nesting exceeds ${MAX_JSON_DEPTH} levels`);
    if (current && typeof current.toJSON === "function") {
      const replacement = current.toJSON();
      if (replacement !== current) return encode(replacement, depth + 1);
    }
    if (Array.isArray(current)) {
      if (ancestors.has(current)) throw new TypeError("circular JSON value");
      ancestors.add(current);
      try {
        return `[${Array.from(current, (item) => encode(item, depth + 1) ?? "null").join(",")}]`;
      } finally {
        ancestors.delete(current);
      }
    }
    if (current && typeof current === "object") {
      if (ancestors.has(current)) throw new TypeError("circular JSON value");
      ancestors.add(current);
      try {
        const fields = [];
        for (const key of Object.keys(current).sort()) {
          const encoded = encode(current[key], depth + 1);
          if (encoded !== undefined) fields.push(`${JSON.stringify(key)}:${encoded}`);
        }
        return `{${fields.join(",")}}`;
      } finally {
        ancestors.delete(current);
      }
    }
    return JSON.stringify(current);
  };
  const encoded = encode(value, 0);
  if (encoded === undefined) throw new TypeError("value is not JSON serializable");
  return encoded;
}

export function payloadHash(payload) {
  return createHash("sha256").update(payload).digest("hex");
}

export function deliveryIdentity(event, recipient = event?.recipient) {
  const exactText = (value, label) => {
    if (typeof value !== "string" || value.trim() === "") throw new Error(`${label} is required`);
    return value;
  };
  const source = exactText(event?.source, "event source");
  const id = exactText(event?.id, "event ID");
  const target = exactText(recipient, "recipient");
  return createHash("sha256")
    .update(source)
    .update("\0")
    .update(id)
    .update("\0")
    .update(target)
    .digest("hex");
}

export function outboxDeliveryKey(batchKey, recipient, broadcast = false) {
  const key = requireText(batchKey, "batch key");
  const target = requireText(recipient, "recipient");
  return broadcast
    ? `broadcast:${key}:${subjectToken(target)}`
    : `direct:${key}`;
}

export function outboxBatchKey(sender, batchKey) {
  return `producer:${subjectToken(requireText(sender, "sender"))}:${requireText(batchKey, "batch key")}`;
}

export function effectiveAckDeadlineMs(deliveryCount, ackWaitMs, backoffMs) {
  if (!Array.isArray(backoffMs) || backoffMs.length === 0) return Number(ackWaitMs);
  const index = Math.min(Math.max(1, Number(deliveryCount)) - 1, backoffMs.length - 1);
  return Number(backoffMs[index]);
}

export class Outbox {
  constructor(path = defaultOutboxPath(), { brokerScope: scope } = {}) {
    this.path = resolve(path);
    mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(this.path);
    chmodSync(this.path, 0o600);
    this.db.exec("PRAGMA busy_timeout=5000;");
    sqliteBusyRetry(() => this.db.exec("PRAGMA journal_mode=WAL;"));
    for (const suffix of ["-wal", "-shm"]) {
      const statePath = `${this.path}${suffix}`;
      if (existsSync(statePath)) chmodSync(statePath, 0o600);
    }
    this.db.exec("PRAGMA synchronous=FULL;");
    sqliteBusyRetry(() => this.db.exec(`
      CREATE TABLE IF NOT EXISTS outbox (
        idempotency_key TEXT PRIMARY KEY,
        batch_key TEXT NOT NULL,
        event_id TEXT NOT NULL,
        recipient TEXT NOT NULL,
        subject TEXT NOT NULL,
        payload TEXT NOT NULL,
        payload_hash TEXT NOT NULL,
        state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'sent')),
        attempts INTEGER NOT NULL DEFAULT 0,
        stream_sequence INTEGER,
        last_error TEXT,
        created_at TEXT NOT NULL,
        sent_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_outbox_pending
        ON outbox(state, created_at, idempotency_key);
      CREATE TABLE IF NOT EXISTS outbox_metadata (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
    `));
    const columns = this.db.prepare("PRAGMA table_info(outbox)").all().map((column) => column.name);
    if (!columns.includes("batch_key")) {
      this.db.exec("BEGIN IMMEDIATE");
      try {
        const lockedColumns = this.db.prepare("PRAGMA table_info(outbox)").all().map((column) => column.name);
        if (!lockedColumns.includes("batch_key")) {
          this.db.exec("ALTER TABLE outbox ADD COLUMN batch_key TEXT");
          const legacyRows = this.db
            .prepare("SELECT rowid, idempotency_key FROM outbox ORDER BY rowid")
            .all();
          this.db.exec("UPDATE outbox SET batch_key = idempotency_key WHERE batch_key IS NULL");
          const migrationPrefix = `__alm_migration__${randomUUID()}:`;
          this.db
            .prepare("UPDATE outbox SET idempotency_key = ? || rowid")
            .run(migrationPrefix);
          const rename = this.db.prepare("UPDATE outbox SET idempotency_key = ? WHERE rowid = ?");
          for (const row of legacyRows) rename.run(`direct:${row.idempotency_key}`, row.rowid);
        }
        this.db.exec("COMMIT");
      } catch (error) {
        this.db.exec("ROLLBACK");
        this.db.close();
        throw error;
      }
    }
    const namespace = this.db
      .prepare("SELECT value FROM outbox_metadata WHERE key = 'key_namespace'")
      .get()?.value;
    if (namespace !== "sender-v1") {
      this.db.exec("BEGIN IMMEDIATE");
      try {
        const currentNamespace = this.db
          .prepare("SELECT value FROM outbox_metadata WHERE key = 'key_namespace'")
          .get()?.value;
        if (currentNamespace !== "sender-v1") {
          const rows = this.db.prepare(`
            SELECT rowid, idempotency_key, batch_key, recipient, payload
            FROM outbox ORDER BY rowid
          `).all();
          const migrationPrefix = `__alm_sender_migration__${randomUUID()}:`;
          this.db.prepare("UPDATE outbox SET idempotency_key = ? || rowid").run(migrationPrefix);
          const rename = this.db.prepare(`
            UPDATE outbox SET idempotency_key = ?, batch_key = ? WHERE rowid = ?
          `);
          for (const row of rows) {
            const event = JSON.parse(row.payload);
            const sender = eventSender(event);
            if (!sender) throw new Error("cannot migrate outbox row without an agent sender");
            const scopedBatch = outboxBatchKey(sender, row.batch_key);
            const broadcast = String(row.idempotency_key).startsWith("broadcast:");
            rename.run(outboxDeliveryKey(scopedBatch, row.recipient, broadcast), scopedBatch, row.rowid);
          }
          this.db.prepare(`
            INSERT INTO outbox_metadata (key, value) VALUES ('key_namespace', 'sender-v1')
            ON CONFLICT(key) DO UPDATE SET value = excluded.value
          `).run();
        }
        this.db.exec("COMMIT");
      } catch (error) {
        this.db.exec("ROLLBACK");
        this.db.close();
        throw error;
      }
    }
    this.db.exec("CREATE INDEX IF NOT EXISTS idx_outbox_batch ON outbox(batch_key, recipient);");
    if (scope !== undefined) {
      try {
        this.assertBrokerScope(scope);
      } catch (error) {
        this.db.close();
        throw error;
      }
    }
  }

  assertBrokerScope(scope) {
    const normalized = requireText(scope, "broker scope");
    this.db.prepare(`
      INSERT INTO outbox_metadata (key, value) VALUES ('broker_scope', ?)
      ON CONFLICT(key) DO NOTHING
    `).run(normalized);
    const row = this.db.prepare("SELECT value FROM outbox_metadata WHERE key = 'broker_scope'").get();
    if (row?.value !== normalized) throw new Error("outbox is bound to a different broker scope");
    return normalized;
  }

  enqueue({ idempotencyKey, batchKey = idempotencyKey, event, subject }) {
    const key = requireText(idempotencyKey, "idempotency key");
    const normalizedBatchKey = requireText(batchKey, "batch key");
    const payload = stableJson(event);
    if (Buffer.byteLength(payload, "utf8") > MAX_EVENT_BYTES) {
      throw new Error(`event exceeds the ${MAX_EVENT_BYTES}-byte client limit`);
    }
    const hash = payloadHash(payload);
    const existing = this.db
      .prepare("SELECT payload_hash, state, event_id, recipient FROM outbox WHERE idempotency_key = ?")
      .get(key);
    if (existing) {
      if (existing.payload_hash !== hash) {
        throw new Error(`idempotency key '${key}' was already used for a different payload`);
      }
      return { inserted: false, ...existing, idempotency_key: key };
    }
    this.db
      .prepare(`
        INSERT INTO outbox (
          idempotency_key, batch_key, event_id, recipient, subject, payload, payload_hash,
          state, attempts, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', 0, ?)
      `)
      .run(key, normalizedBatchKey, event.id, event.recipient, subject, payload, hash, new Date().toISOString());
    return { inserted: true, state: "pending", event_id: event.id, recipient: event.recipient };
  }

  transaction(callback) {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = callback();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  pending(limit = 100) {
    const count = Number(limit);
    if (!Number.isInteger(count) || count < 1) throw new Error("outbox relay limit must be a positive integer");
    return this.db
      .prepare(`
        SELECT * FROM outbox
        WHERE state = 'pending'
        ORDER BY created_at, idempotency_key
        LIMIT ?
      `)
      .all(count);
  }

  markSent(key, sequence) {
    this.db
      .prepare(`
        UPDATE outbox
        SET state = 'sent', attempts = attempts + 1, stream_sequence = ?,
            last_error = NULL, sent_at = ?
        WHERE idempotency_key = ?
      `)
      .run(sequence, new Date().toISOString(), key);
  }

  markFailed(key, error) {
    this.db
      .prepare(`
        UPDATE outbox
        SET attempts = attempts + 1, last_error = ?
        WHERE idempotency_key = ?
      `)
      .run(String(error).slice(0, 4_000), key);
  }

  counts() {
    return this.db
      .prepare(`
        SELECT
          COUNT(*) AS total,
          COALESCE(SUM(CASE WHEN state = 'pending' THEN 1 ELSE 0 END), 0) AS pending,
          COALESCE(SUM(CASE WHEN state = 'sent' THEN 1 ELSE 0 END), 0) AS sent
        FROM outbox
      `)
      .get();
  }

  get(key) {
    return this.db.prepare("SELECT * FROM outbox WHERE idempotency_key = ?").get(key);
  }

  recipientsForBatch(batchKey) {
    const key = requireText(batchKey, "batch key");
    return this.db
      .prepare("SELECT recipient FROM outbox WHERE batch_key = ?")
      .all(key)
      .map((row) => row.recipient)
      .sort();
  }

  deliveryModesForBatch(batchKey) {
    const key = requireText(batchKey, "batch key");
    return [...new Set(this.db
      .prepare("SELECT idempotency_key FROM outbox WHERE batch_key = ?")
      .all(key)
      .map((row) => String(row.idempotency_key).startsWith("broadcast:") ? "broadcast" : "direct"))]
      .sort();
  }

  close() {
    this.db.close();
  }
}

export function inspectOutbox(path = defaultOutboxPath()) {
  const resolvedPath = resolve(path);
  if (!existsSync(resolvedPath)) {
    return { path: resolvedPath, exists: false, schemaCurrent: false };
  }
  const db = new DatabaseSync(resolvedPath, { readOnly: true });
  try {
    const columns = db.prepare("PRAGMA table_info(outbox)").all().map((column) => column.name);
    const requiredColumns = [
      "idempotency_key",
      "batch_key",
      "event_id",
      "recipient",
      "subject",
      "payload",
      "payload_hash",
      "state",
      "attempts",
      "created_at",
    ];
    const requiredSchemaPresent = requiredColumns.every((column) => columns.includes(column));
    const counts = columns.includes("state")
      ? db.prepare(`
        SELECT
          COUNT(*) AS total,
          COALESCE(SUM(CASE WHEN state = 'pending' THEN 1 ELSE 0 END), 0) AS pending,
          COALESCE(SUM(CASE WHEN state = 'sent' THEN 1 ELSE 0 END), 0) AS sent
        FROM outbox
      `).get()
      : undefined;
    const hasMetadata = db
      .prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = 'outbox_metadata'")
      .get();
    const storedScope = hasMetadata
      ? db.prepare("SELECT value FROM outbox_metadata WHERE key = 'broker_scope'").get()?.value
      : undefined;
    const keyNamespace = hasMetadata
      ? db.prepare("SELECT value FROM outbox_metadata WHERE key = 'key_namespace'").get()?.value
      : undefined;
    return {
      path: resolvedPath,
      exists: true,
      schemaCurrent: requiredSchemaPresent && keyNamespace === "sender-v1",
      ...(counts ? { counts } : {}),
      ...(storedScope ? { brokerScope: storedScope } : {}),
    };
  } finally {
    db.close();
  }
}

export async function connectBroker({
  server = process.env.ALM_NATS_URL || DEFAULT_SERVER,
  creds = process.env.ALM_NATS_CREDS,
  name = "alm-cli",
  timeout = 3_000,
} = {}) {
  const servers = normalizeServers(server);
  assertSafeServer(servers, creds);
  const options = { servers, name, timeout, maxReconnectAttempts: 2 };
  if (creds) options.authenticator = credsAuthenticator(readFileSync(resolve(creds)));
  return connect(options);
}

export function normalizeServers(server) {
  const servers = (Array.isArray(server) ? server : String(server).split(","))
    .map((item) => String(item).trim())
    .filter(Boolean);
  if (servers.length === 0) throw new Error("at least one NATS server URL is required");
  return servers;
}

export function brokerScope(
  server = process.env.ALM_NATS_URL || DEFAULT_SERVER,
  creds = process.env.ALM_NATS_CREDS,
) {
  const identity = createHash("sha256");
  const endpoints = normalizeServers(server)
    .map((raw) => {
      const url = new URL(raw);
      const username = url.username;
      url.username = "";
      url.password = "";
      if (!url.port && ["nats:", "tls:"].includes(url.protocol)) url.port = "4222";
      // Password rotation must not orphan already queued rows. Authentication
      // still occurs on every broker connection; scope only the stable login.
      return stableJson({ endpoint: url.toString(), username });
    })
    .sort();
  identity.update(stableJson(endpoints));
  if (creds) {
    const contents = readFileSync(resolve(creds), "utf8");
    const jwt = contents.match(/-----BEGIN NATS USER JWT-----\s*([^\s]+)\s*------END NATS USER JWT------/s)?.[1];
    let credentialIdentity;
    if (jwt) {
      try {
        const payload = JSON.parse(Buffer.from(jwt.split(".")[1] || "", "base64url").toString("utf8"));
        const account = payload?.nats?.issuer_account || payload?.issuer_account || payload?.iss;
        if (typeof account === "string" && account.trim() !== "") {
          credentialIdentity = `account:${account}`;
        }
      } catch {
        // Invalid credentials will be rejected by the authenticator; retain a
        // deterministic fallback here so outbox scoping itself never weakens.
      }
    }
    credentialIdentity ||= `credential-sha256:${payloadHash(contents)}`;
    identity.update("\0credentials\0").update(credentialIdentity);
  }
  return `sha256:${identity.digest("hex")}`;
}

export function assertSafeServer(server, creds) {
  const servers = normalizeServers(server);
  for (const raw of servers) {
    const url = new URL(raw.trim());
    if (!["nats:", "tls:"].includes(url.protocol)) {
      throw new Error(`unsupported NATS endpoint protocol: ${url.protocol}`);
    }
    const loopback = ["127.0.0.1", "localhost", "::1", "[::1]"].includes(url.hostname);
    if (!loopback && !creds) {
      throw new Error(`refusing unauthenticated remote NATS endpoint: ${url.hostname}`);
    }
    if (!loopback && url.protocol !== "tls:") {
      throw new Error(`refusing unencrypted remote NATS endpoint: ${url.protocol}//${url.hostname}`);
    }
  }
}

function isNotFound(error) {
  return error?.api_error?.err_code === 10059 || error?.api_error?.err_code === 10014 || /not found/i.test(String(error));
}

async function ensureStream(jsm, config, { explicitLimitFields = new Set() } = {}) {
  try {
    let current = await jsm.streams.info(config.name);
    const expectedSubjects = [...config.subjects].sort();
    const currentSubjects = [...(current.config.subjects || [])].sort();
    if (
      current.config.retention !== config.retention
      || current.config.storage !== config.storage
      || stableJson(currentSubjects) !== stableJson(expectedSubjects)
    ) {
      throw new Error(
        `${config.name} exists with incompatible retention/storage/subjects; refusing destructive replacement`,
      );
    }
    const update = {};
    for (const field of [
      "max_age",
      "duplicate_window",
      "max_msg_size",
      "max_msgs",
      "max_bytes",
      "max_msgs_per_subject",
      "num_replicas",
    ]) {
      if (
        ["max_msgs", "max_bytes", "max_msgs_per_subject"].includes(field)
        && Number(current.config[field]) > 0
        && !explicitLimitFields.has(field)
      ) continue;
      if (Number(current.config[field]) !== Number(config[field])) {
        update[field] = Number(config[field]);
      }
    }
    for (const field of ["discard", "discard_new_per_subject", "allow_direct", "description"]) {
      if (current.config[field] !== config[field]) update[field] = config[field];
    }
    const updated = Object.keys(update).length > 0;
    if (updated) current = await jsm.streams.update(config.name, update);
    return { created: false, updated, info: current };
  } catch (error) {
    if (!isNotFound(error)) throw error;
    try {
      return { created: true, info: await jsm.streams.add(config) };
    } catch (createError) {
      try {
        await jsm.streams.info(config.name);
      } catch {
        throw createError;
      }
      return ensureStream(jsm, config, { explicitLimitFields });
    }
  }
}

export async function bootstrap(nc, {
  replicas = 1,
  maxAgeMs = 30 * 24 * 60 * 60 * 1_000,
  duplicateWindowMs = 24 * 60 * 60 * 1_000,
  maxMessageBytes = 1024 * 1024,
  maxMessages,
  maxBytes,
  maxMessagesPerSubject,
} = {}) {
  if (!Number.isInteger(Number(replicas)) || Number(replicas) < 1 || Number(replicas) > 5) {
    throw new Error("replicas must be an integer from 1 to 5");
  }
  if (Number(replicas) > 1 && String(nc.info?.cluster || "").trim() === "") {
    throw new Error("replicas greater than 1 require a clustered NATS server");
  }
  if (!Number.isInteger(Number(maxMessageBytes)) || Number(maxMessageBytes) < 1) {
    throw new Error("maxMessageBytes must be a positive integer");
  }
  if (Number(maxMessageBytes) !== MAX_EVENT_BYTES) {
    throw new Error(`custom maxMessageBytes is unsupported; use the fixed ${MAX_EVENT_BYTES}-byte limit`);
  }
  const resolvedLimits = {
    max_msgs: maxMessages ?? DEFAULT_MAX_MESSAGES,
    max_bytes: maxBytes ?? DEFAULT_MAX_BYTES,
    max_msgs_per_subject: maxMessagesPerSubject ?? DEFAULT_MAX_MESSAGES_PER_SUBJECT,
  };
  for (const [field, value] of Object.entries(resolvedLimits)) {
    if (!Number.isSafeInteger(Number(value)) || Number(value) < 1) {
      throw new Error(`${field} must be a positive safe integer`);
    }
  }
  const explicitLimitFields = new Set([
    ...(maxMessages === undefined ? [] : ["max_msgs"]),
    ...(maxBytes === undefined ? [] : ["max_bytes"]),
    ...(maxMessagesPerSubject === undefined ? [] : ["max_msgs_per_subject"]),
  ]);
  const requiredServerPayload = Number(maxMessageBytes) + 64 * 1024 + PUBLISH_HEADER_RESERVE_BYTES;
  if (Number(nc.info?.max_payload || 0) < requiredServerPayload) {
    throw new Error(
      `NATS max_payload must be at least ${requiredServerPayload} bytes for the inbox and DLQ limits`,
    );
  }
  const jsm = await jetstreamManager(nc);
  const common = {
    storage: StorageType.File,
    num_replicas: Number(replicas),
    max_age: nanos(maxAgeMs),
    max_msg_size: Number(maxMessageBytes) + PUBLISH_HEADER_RESERVE_BYTES,
    ...resolvedLimits,
    discard: DiscardPolicy.Old,
    allow_direct: true,
  };
  const messages = await ensureStream(jsm, {
    ...common,
    // Never accept a new task by evicting older unacknowledged work. A limit
    // rejection keeps the producer's outbox row pending for a later relay.
    discard: DiscardPolicy.New,
    discard_new_per_subject: true,
    name: MESSAGE_STREAM,
    description: "Durable per-recipient ALM inboxes",
    subjects: ["alm.v1.inbox.*"],
    retention: RetentionPolicy.Workqueue,
    duplicate_window: nanos(duplicateWindowMs),
  }, { explicitLimitFields });
  const dlq = await ensureStream(jsm, {
    ...common,
    // DLQ wraps the complete original event plus failure metadata.
    max_msg_size: Number(maxMessageBytes) + 64 * 1024 + PUBLISH_HEADER_RESERVE_BYTES,
    name: DLQ_STREAM,
    description: "Terminal ALM delivery failures",
    subjects: ["alm.v1.dlq.*.*.*"],
    retention: RetentionPolicy.Limits,
    duplicate_window: nanos(duplicateWindowMs),
  }, { explicitLimitFields });
  const terminal = await ensureStream(jsm, {
    ...common,
    max_msg_size: 64 * 1024,
    max_msgs_per_subject: 1,
    name: TERMINAL_STREAM,
    description: "Durable terminal handler decisions pending DLQ persistence",
    subjects: ["alm.v1.terminal.*.*"],
    retention: RetentionPolicy.Limits,
    duplicate_window: nanos(duplicateWindowMs),
  }, { explicitLimitFields });
  const rejected = await ensureStream(jsm, {
    ...common,
    max_msg_size: Number(maxMessageBytes) + PUBLISH_HEADER_RESERVE_BYTES,
    max_msgs_per_subject: 1,
    name: REJECTED_STREAM,
    description: "Exact rejected inbox payload bytes for DLQ diagnosis",
    subjects: ["alm.v1.rejected.*.*"],
    retention: RetentionPolicy.Limits,
    duplicate_window: nanos(duplicateWindowMs),
  }, { explicitLimitFields });
  return { messages, dlq, terminal, rejected };
}

export async function inspectBroker(nc, agentId) {
  const jsm = await jetstreamManager(nc);
  const [messages, dlq, terminal, rejected] = await Promise.all([
    jsm.streams.info(MESSAGE_STREAM),
    jsm.streams.info(DLQ_STREAM),
    jsm.streams.info(TERMINAL_STREAM),
    jsm.streams.info(REJECTED_STREAM),
  ]);
  for (const [info, expected] of [
    [messages, {
      retention: RetentionPolicy.Workqueue,
      subjects: ["alm.v1.inbox.*"],
      maxMessageBytes: MAX_EVENT_BYTES + PUBLISH_HEADER_RESERVE_BYTES,
      discard: DiscardPolicy.New,
      discardNewPerSubject: true,
    }],
    [dlq, {
      retention: RetentionPolicy.Limits,
      subjects: ["alm.v1.dlq.*.*.*"],
      maxMessageBytes: MAX_EVENT_BYTES + 64 * 1024 + PUBLISH_HEADER_RESERVE_BYTES,
    }],
    [terminal, {
      retention: RetentionPolicy.Limits,
      subjects: ["alm.v1.terminal.*.*"],
      maxMessageBytes: 64 * 1024,
    }],
    [rejected, {
      retention: RetentionPolicy.Limits,
      subjects: ["alm.v1.rejected.*.*"],
      maxMessageBytes: MAX_EVENT_BYTES + PUBLISH_HEADER_RESERVE_BYTES,
    }],
  ]) {
    const subjects = [...(info.config.subjects || [])].sort();
    if (
      info.config.storage !== StorageType.File
      || info.config.retention !== expected.retention
      || stableJson(subjects) !== stableJson([...expected.subjects].sort())
      || Number(info.config.max_msg_size) !== expected.maxMessageBytes
      || (expected.discard !== undefined && info.config.discard !== expected.discard)
      || (
        expected.discardNewPerSubject !== undefined
        && info.config.discard_new_per_subject !== expected.discardNewPerSubject
      )
    ) {
      throw new Error(`${info.config.name} has incompatible durable transport settings`);
    }
  }
  const durable = consumerName(agentId);
  const consumer = await jsm.consumers.info(MESSAGE_STREAM, durable);
  if (
    consumer.config.filter_subject !== inboxSubject(agentId)
    || consumer.config.ack_policy !== AckPolicy.Explicit
    || consumer.config.deliver_policy !== DeliverPolicy.All
    || consumer.config.replay_policy !== ReplayPolicy.Instant
    || consumer.config.headers_only === true
    || consumer.config.deliver_subject !== undefined
    || consumer.config.filter_subjects !== undefined
  ) {
    throw new Error(`${durable} has incompatible immutable or delivery-semantic settings`);
  }
  return { messages, dlq, terminal, rejected, consumer };
}

export async function ensureConsumer(nc, agentId, {
  ackWaitMs = 30_000,
  maxDeliver = 5,
  backoffMs = DEFAULT_BACKOFF_MS,
  replicas,
  maxAckPending = DEFAULT_MAX_ACK_PENDING,
} = {}) {
  if (!Number.isInteger(Number(maxDeliver)) || Number(maxDeliver) < 1) {
    throw new Error("maxDeliver must be a positive integer");
  }
  if (!Number.isInteger(Number(ackWaitMs)) || Number(ackWaitMs) < MIN_ACK_DEADLINE_MS) {
    throw new Error(`ackWaitMs must be an integer of at least ${MIN_ACK_DEADLINE_MS}ms`);
  }
  if (
    replicas !== undefined
    && (!Number.isInteger(Number(replicas)) || Number(replicas) < 1 || Number(replicas) > 5)
  ) {
    throw new Error("replicas must be an integer from 1 to 5");
  }
  if (!Number.isInteger(Number(maxAckPending)) || Number(maxAckPending) < 1) {
    throw new Error("maxAckPending must be a positive integer");
  }
  if (
    !Array.isArray(backoffMs)
    || backoffMs.length === 0
    || backoffMs.some(
      (value) => !Number.isInteger(Number(value)) || Number(value) < MIN_ACK_DEADLINE_MS,
    )
  ) {
    throw new Error(`backoffMs must contain integer delays of at least ${MIN_ACK_DEADLINE_MS}ms`);
  }
  const jsm = await jetstreamManager(nc);
  const durable = consumerName(agentId);
  const filter = inboxSubject(agentId);
  const config = {
    durable_name: durable,
    name: durable,
    description: `Durable inbox for ${agentId}`,
    filter_subject: filter,
    ack_policy: AckPolicy.Explicit,
    deliver_policy: DeliverPolicy.All,
    replay_policy: ReplayPolicy.Instant,
    ack_wait: nanos(Number(ackWaitMs)),
    // Handler attempts are capped in processOne. Broker redelivery remains
    // unlimited so the original cannot be stranded while DLQ storage is down.
    max_deliver: -1,
    max_ack_pending: Number(maxAckPending),
    backoff: backoffMs.slice(0, Number(maxDeliver)).map((value) => nanos(Number(value))),
    num_replicas: replicas === undefined ? 1 : Number(replicas),
  };
  try {
    const current = await jsm.consumers.info(MESSAGE_STREAM, durable);
    if (
      current.config.filter_subject !== filter
      || current.config.filter_subjects !== undefined
      || current.config.ack_policy !== AckPolicy.Explicit
      || current.config.deliver_policy !== DeliverPolicy.All
      || current.config.replay_policy !== ReplayPolicy.Instant
      || current.config.headers_only === true
      || current.config.deliver_subject !== undefined
    ) {
      throw new Error(`${durable} has incompatible immutable or delivery-semantic settings`);
    }
    const update = {};
    for (const field of ["ack_wait", "max_deliver", "max_ack_pending"]) {
      if (Number(current.config[field]) !== Number(config[field])) update[field] = config[field];
    }
    if (stableJson(current.config.backoff || []) !== stableJson(config.backoff)) {
      update.backoff = config.backoff;
    }
    if (
      replicas !== undefined
      && Number(current.config.num_replicas) !== Number(config.num_replicas)
    ) {
      update.num_replicas = config.num_replicas;
    }
    if (Object.keys(update).length > 0) {
      await jsm.consumers.update(MESSAGE_STREAM, durable, update);
    }
  } catch (error) {
    if (!isNotFound(error)) throw error;
    try {
      await jsm.consumers.add(MESSAGE_STREAM, config);
    } catch (createError) {
      try {
        await jsm.consumers.info(MESSAGE_STREAM, durable);
      } catch {
        throw createError;
      }
      return ensureConsumer(nc, agentId, {
        ackWaitMs,
        maxDeliver,
        backoffMs,
        replicas,
        maxAckPending,
      });
    }
  }
  const js = jetstream(nc);
  return js.consumers.get(MESSAGE_STREAM, durable);
}

export async function flushOutbox(nc, outbox, {
  limit = 100,
  stopOnError = false,
  brokerScope: scope,
} = {}) {
  if (scope !== undefined) outbox.assertBrokerScope(scope);
  const js = jetstream(nc, { timeout: 5_000 });
  const results = [];
  for (const row of outbox.pending(limit)) {
    try {
      const event = JSON.parse(row.payload);
      const transportIdentity = payloadHash(row.idempotency_key);
      const msgID = `alm:${deliveryIdentity(event, row.recipient)}:${transportIdentity}`;
      const ack = await js.publish(row.subject, encoder.encode(row.payload), {
        msgID,
        timeout: 5_000,
      });
      outbox.markSent(row.idempotency_key, ack.seq);
      results.push({ key: row.idempotency_key, ok: true, sequence: ack.seq, duplicate: ack.duplicate });
    } catch (error) {
      outbox.markFailed(row.idempotency_key, error);
      results.push({ key: row.idempotency_key, ok: false, error: String(error) });
      if (stopOnError) break;
    }
  }
  return results;
}

export function enqueueSend(outbox, {
  from,
  to,
  recipients,
  body,
  idempotencyKey = randomUUID(),
  eventId,
  type,
  taskId,
  correlationId,
  causationId,
  replyTo,
}) {
  const broadcast = requireText(to, "recipient") === "*";
  const targets = parseRecipients(to, recipients);
  const logicalBatchKey = requireText(idempotencyKey, "idempotency key");
  const sender = requireText(from, "sender");
  const batchKey = outboxBatchKey(sender, logicalBatchKey);
  const subjects = new Map(targets.map((recipient) => [recipient, inboxSubject(recipient)]));
  const requestedEventId = eventId === undefined ? undefined : requireText(eventId, "event ID");
  const resolvedEventId = requestedEventId || `alm-${createHash("sha256")
    .update(`${sender}\0${logicalBatchKey}`)
    .digest("hex")
    .slice(0, 32)}`;
  return outbox.transaction(() => {
    const existingTargets = outbox.recipientsForBatch(batchKey);
    if (existingTargets.length > 0) {
      const requestedMode = broadcast ? "broadcast" : "direct";
      const existingModes = outbox.deliveryModesForBatch(batchKey);
      if (existingModes.length !== 1 || existingModes[0] !== requestedMode) {
        throw new Error(`idempotency key '${logicalBatchKey}' was already used with a different delivery mode`);
      }
      const expected = [...targets].sort();
      if (stableJson(existingTargets) !== stableJson(expected)) {
        throw new Error(`idempotency key '${logicalBatchKey}' was already used with a different recipient snapshot`);
      }
    }
    return targets.map((recipient) => {
      const deliveryKey = outboxDeliveryKey(batchKey, recipient, broadcast);
      const existing = outbox.get(deliveryKey);
      const existingEvent = existing ? JSON.parse(existing.payload) : undefined;
      if (requestedEventId && existingEvent && existingEvent.id !== requestedEventId) {
        throw new Error(`idempotency key '${logicalBatchKey}' was already used with a different event ID`);
      }
      const event = createEvent({
        id: existingEvent?.id || resolvedEventId,
        from: sender,
        recipient,
        body,
        type,
        taskId,
        correlationId,
        causationId,
        replyTo,
        time: existingEvent?.time,
      });
      const queued = outbox.enqueue({
        idempotencyKey: deliveryKey,
        batchKey,
        event,
        subject: subjects.get(recipient),
      });
      return { event, deliveryKey, queued };
    });
  });
}

export function parseEvent(data) {
  const event = JSON.parse(decoder.decode(data));
  const requiredStrings = [event?.id, event?.source, event?.type, event?.recipient];
  const optionalStrings = [
    event?.subject,
    event?.time,
    event?.taskid,
    event?.correlationid,
    event?.causationid,
    event?.replyto,
  ];
  if (
    event?.specversion !== "1.0"
    || requiredStrings.some(
      (value) => typeof value !== "string" || value.trim() === "" || value.includes("\0"),
    )
    || optionalStrings.some(
      (value) => value !== undefined && (typeof value !== "string" || value.includes("\0")),
    )
  ) {
    throw new Error("invalid ALM CloudEvent envelope");
  }
  subjectToken(event.recipient);
  stableJson(event);
  return event;
}

export function waitForChildClose(child, timeoutMs, onTimeout = () => {}) {
  return new Promise((resolveClose) => {
    let settled = false;
    let timer;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      child.removeListener?.("close", onClose);
      child.removeListener?.("error", onError);
      resolveClose(result);
    };
    const onClose = (code, signal) => finish({ code, signal, timedOut: false });
    const onError = (error) => finish({ error, timedOut: false });
    child.once("close", onClose);
    child.once("error", onError);
    timer = setTimeout(() => {
      try { onTimeout(); } catch {}
      finish({ timedOut: true });
    }, timeoutMs);
  });
}

async function signalHandlerTree(child, signal) {
  if (!child?.pid) return;
  if (process.platform === "win32") {
    try {
      const killer = spawn(
        "taskkill",
        ["/PID", String(child.pid), "/T", ...(signal === "SIGKILL" ? ["/F"] : [])],
        { stdio: "ignore", windowsHide: true },
      );
      const result = await waitForChildClose(killer, TASKKILL_TIMEOUT_MS, () => {
        try { killer.kill("SIGKILL"); } catch {}
      });
      if (result.error || result.timedOut) {
        try { child.kill(signal); } catch {}
      }
      return;
    } catch {
      try { child.kill(signal); } catch {}
      return;
    }
  }
  try {
    process.kill(-child.pid, signal);
  } catch (error) {
    if (error?.code !== "ESRCH") child.kill(signal);
  }
}

function handlerTreeExists(child) {
  if (!child?.pid) return false;
  if (process.platform === "win32") return child.exitCode === null;
  try {
    process.kill(-child.pid, 0);
    return true;
  } catch (error) {
    return error?.code !== "ESRCH";
  }
}

function waitForExit(child, timeoutMs, terminateGraceMs) {
  return new Promise((resolveExit) => {
    let timer;
    let settled = false;
    let timedOut = false;
    let exitResult;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolveExit(result);
    };
    if (timeoutMs > 0) {
      timer = setTimeout(async () => {
        timedOut = true;
        try {
          await signalHandlerTree(child, "SIGTERM");
          await new Promise((resolveGrace) => setTimeout(resolveGrace, Math.max(0, Number(terminateGraceMs))));
          if (handlerTreeExists(child)) await signalHandlerTree(child, "SIGKILL");
        } finally {
          setTimeout(() => finish({
            ...(exitResult || { code: 1, signal: "SIGKILL" }),
            timedOut: true,
          }), 50);
        }
      }, timeoutMs);
    }
    child.once("error", (error) => {
      finish({ code: 127, error, timedOut });
    });
    child.once("exit", (code, signal) => {
      exitResult = { code: code ?? 1, signal };
      if (!timedOut) {
        finish({ ...exitResult, timedOut });
      }
    });
  });
}

export async function runHandler(command, event, deliveryCount, {
  timeoutMs = 15 * 60_000,
  terminateGraceMs = 2_000,
  streamSequence,
} = {}) {
  if (!Array.isArray(command) || command.length === 0) throw new Error("handler command is required after '--'");
  let serializedEvent;
  try {
    serializedEvent = stableJson(event);
  } catch (error) {
    return { code: 64, error, timedOut: false, serializationFailed: true };
  }
  let child;
  try {
    child = spawn(command[0], command.slice(1), {
      shell: false,
      detached: process.platform !== "win32",
      stdio: ["pipe", "inherit", "inherit"],
      env: {
        ...process.env,
        ALM_MESSAGE_ID: `${streamSequence || ""}`,
        ALM_EVENT_ID: boundedHandlerEnv(event.id),
        ALM_SOURCE: boundedHandlerEnv(event.source),
        ALM_RECIPIENT: event.recipient,
        ALM_TASK_ID: boundedHandlerEnv(event.taskid),
        ALM_DELIVERY_COUNT: String(deliveryCount),
      },
    });
  } catch (error) {
    return { code: 127, error, timedOut: false, spawnFailed: true };
  }
  let inputError;
  child.stdin.on("error", (error) => {
    inputError ||= error;
  });
  const inputDone = new Promise((resolveInput) => {
    child.stdin.end(`${serializedEvent}\n`, (error) => {
      inputError ||= error;
      resolveInput();
    });
  });
  const [result] = await Promise.all([
    waitForExit(child, Number(timeoutMs), Number(terminateGraceMs)),
    inputDone,
  ]);
  if (inputError) {
    return {
      ...result,
      code: result.code === 0 ? 74 : result.code,
      error: inputError,
      inputFailed: true,
    };
  }
  return result;
}

function boundedHandlerEnv(value, maxBytes = 4_096) {
  const text = value === undefined ? "" : String(value);
  return Buffer.byteLength(text, "utf8") <= maxBytes ? text : "";
}

export async function persistTerminalDecision(nc, event, {
  agentId,
  deliveryCount,
  reason,
  streamSequence,
}) {
  const identity = deliveryIdentity(event, agentId);
  const decision = {
    identity,
    agentId,
    deliveryCount,
    reason: String(reason).slice(0, 4_000),
    streamSequence,
    decidedAt: new Date().toISOString(),
  };
  const js = jetstream(nc, { timeout: 5_000 });
  return js.publish(terminalSubject(event, agentId), encoder.encode(stableJson(decision)), {
    msgID: `terminal:${identity}`,
    timeout: 5_000,
  });
}

export async function getTerminalDecision(nc, event, agentId) {
  const jsm = await jetstreamManager(nc);
  const stored = await jsm.direct.getMessage(TERMINAL_STREAM, {
    last_by_subj: terminalSubject(event, agentId),
  });
  if (!stored) return null;
  const decision = stored.json();
  return decision?.identity === deliveryIdentity(event, agentId) ? decision : null;
}

export async function persistRejectedPayload(nc, data, agentId, streamSequence) {
  const bytes = data instanceof Uint8Array ? data : Uint8Array.from(data || []);
  const hash = createHash("sha256").update(bytes).digest("hex");
  const agentToken = subjectToken(agentId);
  const subject = `alm.v1.rejected.${agentToken}.${hash}`;
  const js = jetstream(nc, { timeout: 5_000 });
  const ack = await js.publish(subject, bytes, {
    msgID: `rejected:${agentToken}:${hash}`,
    timeout: 5_000,
  });
  return {
    stream: REJECTED_STREAM,
    sequence: ack.seq,
    subject,
    sha256: hash,
    bytes: bytes.byteLength,
    agentId,
    originalStreamSequence: streamSequence,
  };
}

export async function publishDlq(nc, event, {
  agentId,
  deliveryCount,
  reason,
  streamSequence,
}) {
  const js = jetstream(nc, { timeout: 5_000 });
  const jsm = await jetstreamManager(nc);
  const identity = deliveryIdentity(event, agentId);
  const dlq = {
    specversion: "1.0",
    id: `dlq-${identity}`,
    source: "urn:alm:worker",
    type: "io.alm.delivery.deadletter",
    time: new Date().toISOString(),
    datacontenttype: "application/json",
    subject: `delivery/${identity}`,
    recipient: agentId,
    data: {
      reason: String(reason).slice(0, 4_000),
      deliveryCount,
      streamSequence,
      previousStreamSequence: null,
      original: event,
    },
  };
  const key = `dlq:${identity}`;
  const subject = dlqEntrySubject(agentId, identity);
  const entryAck = await js.publish(subject, encoder.encode(stableJson(dlq)), {
    msgID: key,
    timeout: 5_000,
  });
  const indexSubject = dlqIndexSubject(agentId);
  for (let attempt = 0; attempt < 10; attempt += 1) {
    const previous = await jsm.direct.getMessage(DLQ_STREAM, { last_by_subj: indexSubject });
    const entries = Array.isArray(previous?.json()?.entries) ? previous.json().entries : [];
    if (entries.some((entry) => entry?.subject === subject)) {
      return { stream: DLQ_STREAM, seq: entryAck.seq, duplicate: true };
    }
    const index = {
      version: 1,
      agentId,
      entries: [
        { subject, sequence: entryAck.seq },
        ...entries.filter((entry) => typeof entry?.subject === "string"),
      ].slice(0, MAX_DLQ_INDEX_ENTRIES),
    };
    try {
      await js.publish(indexSubject, encoder.encode(stableJson(index)), {
        msgID: `dlq-index:${identity}:${previous?.seq || 0}`,
        timeout: 5_000,
        expect: { lastSubjectSequence: previous?.seq || 0 },
      });
      return { stream: DLQ_STREAM, seq: entryAck.seq, duplicate: entryAck.duplicate };
    } catch (error) {
      const expectationMismatch = error?.api_error?.err_code === 10071
        || /wrong last.*sequence|expected.*last.*sequence/i.test(String(error));
      if (!expectationMismatch) throw error;
    }
  }
  throw new Error(`DLQ index ${indexSubject} remained contended after 10 publish attempts`);
}

async function withLeaseHeartbeat(message, intervalMs, callback) {
  const pulse = () => {
    try {
      message.working();
    } catch {
      // A lost connection leaves the message unacknowledged for broker redelivery.
    }
  };
  pulse();
  const heartbeat = setInterval(pulse, Math.max(1, Number(intervalMs)));
  heartbeat.unref();
  try {
    return await callback();
  } finally {
    clearInterval(heartbeat);
  }
}

export async function processOne(nc, consumer, agentId, command, {
  waitMs = 5_000,
  maxDeliver = 5,
  backoffMs = DEFAULT_BACKOFF_MS,
  handlerTimeoutMs = 15 * 60_000,
  ackWaitMs = 30_000,
  publishDlqFn = publishDlq,
  persistTerminalDecisionFn = persistTerminalDecision,
  getTerminalDecisionFn = getTerminalDecision,
  persistRejectedPayloadFn = persistRejectedPayload,
} = {}) {
  if (!Number.isInteger(Number(waitMs)) || Number(waitMs) < MIN_PULL_EXPIRES_MS) {
    throw new Error(`waitMs must be an integer of at least ${MIN_PULL_EXPIRES_MS}ms`);
  }
  const message = await consumer.next({ expires: Number(waitMs) });
  if (!message) return { received: false };
  const deliveryCount = Number(message.info.deliveryCount || 1);
  const heartbeatMs = Math.max(
    1,
    Math.floor(effectiveAckDeadlineMs(deliveryCount, ackWaitMs, backoffMs) / 3),
  );
  return withLeaseHeartbeat(message, heartbeatMs, async () => {
    let event;
    try {
      event = parseEvent(message.data);
    } catch (error) {
      const rawReference = await persistRejectedPayloadFn(
        nc,
        message.data,
        agentId,
        message.info.streamSequence,
      );
      await publishDlqFn(nc, {
        id: `invalid-${message.info.streamSequence}`,
        source: "urn:alm:invalid",
        subject: "invalid-envelope",
        data: { rawReference },
      }, {
        agentId,
        deliveryCount,
        reason: error,
        streamSequence: message.info.streamSequence,
      });
      message.term("invalid ALM envelope");
      return { received: true, outcome: "dlq", error: String(error) };
    }
    if (event.recipient !== agentId) {
      await publishDlqFn(nc, event, {
        agentId,
        deliveryCount,
        reason: `recipient mismatch: envelope=${event.recipient}, worker=${agentId}`,
        streamSequence: message.info.streamSequence,
      });
      message.term("recipient mismatch");
      return { received: true, outcome: "dlq", event };
    }
    const previousTerminal = await getTerminalDecisionFn(nc, event, agentId);
    if (previousTerminal) {
      await publishDlqFn(nc, event, {
        agentId,
        deliveryCount,
        reason: previousTerminal.reason,
        streamSequence: message.info.streamSequence,
      });
      message.term(String(previousTerminal.reason).slice(0, 500));
      return { received: true, outcome: "dlq", event, deliveryCount, resumedTerminal: true };
    }
    if (deliveryCount > Number(maxDeliver)) {
      const reason = `handler attempt limit ${maxDeliver} was already reached`;
      await persistTerminalDecisionFn(nc, event, {
        agentId,
        deliveryCount,
        reason,
        streamSequence: message.info.streamSequence,
      });
      await publishDlqFn(nc, event, {
        agentId,
        deliveryCount,
        reason,
        streamSequence: message.info.streamSequence,
      });
      message.term(reason);
      return { received: true, outcome: "dlq", event, deliveryCount, error: reason };
    }
    const result = await runHandler(command, event, deliveryCount, {
      timeoutMs: handlerTimeoutMs,
      streamSequence: message.info.streamSequence,
    });
    if (result.code === 0 && !result.timedOut) {
      const confirmed = await message.ackAck({ timeout: 5_000 });
      if (!confirmed) throw new Error(`broker did not confirm ack for event ${event.id}`);
      return { received: true, outcome: "acked", event, deliveryCount };
    }
    const terminal = result.code === 64 || deliveryCount >= Number(maxDeliver);
    const reason = result.timedOut
      ? `handler timed out after ${handlerTimeoutMs}ms`
      : result.error || `handler exited ${result.code}${result.signal ? ` (${result.signal})` : ""}`;
    if (terminal) {
      await persistTerminalDecisionFn(nc, event, {
        agentId,
        deliveryCount,
        reason,
        streamSequence: message.info.streamSequence,
      });
      await publishDlqFn(nc, event, {
        agentId,
        deliveryCount,
        reason,
        streamSequence: message.info.streamSequence,
      });
      message.term(String(reason).slice(0, 500));
      return { received: true, outcome: "dlq", event, deliveryCount, error: String(reason) };
    }
    const retryDelay = backoffMs[Math.min(deliveryCount - 1, backoffMs.length - 1)] || 0;
    message.nak(retryDelay);
    return {
      received: true,
      outcome: "retry",
      event,
      deliveryCount,
      delay: retryDelay,
      error: String(reason),
    };
  });
}

export async function consumerStatus(nc, agentId) {
  const jsm = await jetstreamManager(nc);
  return jsm.consumers.info(MESSAGE_STREAM, consumerName(agentId));
}

export async function listDlq(nc, agentId, limit = 20) {
  const jsm = await jetstreamManager(nc);
  const targetIndex = dlqIndexSubject(agentId);
  const maxMessages = Math.min(MAX_DLQ_INDEX_ENTRIES, Math.max(0, Number(limit) || 0));
  if (maxMessages === 0) return [];
  const index = await jsm.direct.getMessage(DLQ_STREAM, { last_by_subj: targetIndex });
  if (!index) return [];
  const entries = index.json()?.entries;
  if (!Array.isArray(entries)) throw new Error(`DLQ index ${targetIndex} is malformed`);
  const matches = [];
  const allowedPrefix = `${dlqSubject(agentId)}.entry.`;
  for (const entry of entries.slice(0, maxMessages)) {
    if (typeof entry?.subject !== "string" || !entry.subject.startsWith(allowedPrefix)) {
      throw new Error(`DLQ index ${targetIndex} contains an invalid entry subject`);
    }
    const stored = await jsm.direct.getMessage(DLQ_STREAM, { last_by_subj: entry.subject });
    if (stored) matches.push(stored.json());
  }
  return matches;
}
