#!/usr/bin/env node

import { writeFileSync } from "node:fs";
import { parsePrompt, send } from "./fake-agent-lib.mjs";

const args = process.argv.slice(2);
const prompt = args.at(-1);
const outputIndex = args.indexOf("--output-last-message");
if (outputIndex < 0 || !args[outputIndex + 1]) throw new Error("missing output path");
const { cli, server, outbox, event } = parsePrompt(prompt);
const match = event.data?.body?.match(/^CLAUDE_HANDOFF nonce=(\S+)$/);
if (!match) throw new Error("invalid fake CLAUDE_HANDOFF body");
send({
  cli, server, outbox, from: "codex-e2e", to: "claude-e2e",
  body: `CODEX_REPLY nonce=${match[1]} reversed=${[...match[1]].reverse().join("")}`,
  key: `${event.taskid}:codex-reply`, type: "io.alm.task.status", event,
});
writeFileSync(args[outputIndex + 1], "CODEX_SENT\n");
process.stdout.write("CODEX_SENT\n");
