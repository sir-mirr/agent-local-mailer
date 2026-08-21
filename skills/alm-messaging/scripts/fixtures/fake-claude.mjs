#!/usr/bin/env node

import { parsePrompt, send } from "./fake-agent-lib.mjs";

const { cli, server, outbox, event } = parsePrompt(process.argv.at(-1));
const body = event.data?.body || "";
let marker;
if (body.startsWith("BEGIN ")) {
  const nonce = body.slice("BEGIN ".length);
  send({
    cli, server, outbox, from: "claude-e2e", to: "codex-e2e",
    body: `CLAUDE_HANDOFF nonce=${nonce}`,
    key: `${event.taskid}:claude-handoff`, type: "io.alm.task.request", event,
  });
  marker = "CLAUDE_SENT";
} else if (body.startsWith("CODEX_REPLY ")) {
  const match = body.match(/^CODEX_REPLY nonce=(\S+) reversed=(\S+)$/);
  if (!match) throw new Error("invalid fake CODEX_REPLY body");
  const valid = [...match[1]].reverse().join("") === match[2];
  send({
    cli, server, outbox, from: "claude-e2e", to: "test-coordinator",
    body: `CLAUDE_VERIFIED nonce=${match[1]} reversed=${match[2]} valid=${valid}`,
    key: `${event.taskid}:claude-verified`, type: "io.alm.task.status", event,
  });
  marker = "CLAUDE_VERIFIED_SENT";
} else {
  throw new Error(`unexpected fake Claude body: ${body}`);
}
process.stdout.write(`${JSON.stringify({ result: marker })}\n`);
