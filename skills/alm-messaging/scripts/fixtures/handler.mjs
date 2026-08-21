#!/usr/bin/env node

import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";

let input = "";
for await (const chunk of process.stdin) input += chunk;
const event = JSON.parse(input);
const mode = process.env.ALM_TEST_MODE || "success";
const logPath = process.env.ALM_TEST_LOG;
const counterPath = process.env.ALM_TEST_COUNTER;

if (logPath) {
  appendFileSync(logPath, `${JSON.stringify({
    eventId: event.id,
    recipient: event.recipient,
    deliveryCount: Number(process.env.ALM_DELIVERY_COUNT || 0),
    mode,
    type: event.type,
    taskId: event.taskid,
    correlationId: event.correlationid,
    causationId: event.causationid,
    body: event.data?.body,
  })}\n`);
}

if (mode === "slow-success") {
  await delay(Number(process.env.ALM_TEST_DELAY_MS || 1_000));
  process.exit(0);
}

if (mode === "timeout-exit-zero") {
  process.once("SIGTERM", () => process.exit(0));
  setInterval(() => {}, 1_000);
  await new Promise(() => {});
}

if (mode === "terminal") process.exit(64);
if (mode === "always-fail") process.exit(1);

if (mode === "retry-once") {
  const count = counterPath && existsSync(counterPath)
    ? Number(readFileSync(counterPath, "utf8"))
    : 0;
  if (counterPath) writeFileSync(counterPath, String(count + 1));
  process.exit(count === 0 ? 1 : 0);
}

process.exit(0);
