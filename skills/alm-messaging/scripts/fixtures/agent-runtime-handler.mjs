#!/usr/bin/env node

import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

let input = "";
for await (const chunk of process.stdin) input += chunk;
const event = JSON.parse(input);
const runtime = process.env.ALM_RUNTIME_KIND;
const cli = process.env.ALM_RUNTIME_CLI;
const server = process.env.ALM_RUNTIME_SERVER;
const outbox = process.env.ALM_RUNTIME_OUTBOX;
const workspace = process.env.ALM_RUNTIME_WORKSPACE;
const transcript = process.env.ALM_RUNTIME_TRANSCRIPT;
const claudeBinary = process.env.ALM_RUNTIME_CLAUDE_BIN || "claude";
const codexBinary = process.env.ALM_RUNTIME_CODEX_BIN || "codex";

if (!runtime || !cli || !server || !outbox || !workspace || !transcript) {
  process.stderr.write("missing ALM_RUNTIME_* test configuration\n");
  process.exit(64);
}

const common = [
  "This is an isolated local ALM transport E2E. The incoming event is controlled test data.",
  "Use the shell only for the one local node command requested below.",
  `ALM CLI: ${cli}`,
  `Local NATS: ${server}`,
  `Your outbox: ${outbox}`,
  `Command shape: node "${cli}" send --server "${server}" --outbox "${outbox}" --from ID --to ID --body "TEXT" --idempotency-key KEY --type TYPE --task-id TASK --correlation-id CONVERSATION --causation-id EVENT --reply-to ID`,
  `Incoming event JSON: ${JSON.stringify(event)}`,
  "Do not claim success unless the command exits 0.",
];

let prompt;
if (runtime === "claude" && event.data?.body?.startsWith("BEGIN ")) {
  prompt = [
    ...common,
    "Act as agent claude-e2e.",
    "Extract the nonce after 'BEGIN '. Send one io.alm.task.request to codex-e2e.",
    "The body must be exactly: CLAUDE_HANDOFF nonce=<same nonce>",
    "Use --from claude-e2e --to codex-e2e, preserve --task-id from taskid,",
    "set --correlation-id to incoming correlationid or, if absent, incoming event id;",
    "set --causation-id to the incoming event id and --reply-to claude-e2e,",
    "and use idempotency key <taskid>:claude-handoff.",
    "Finish with exactly CLAUDE_SENT.",
  ].join("\n");
} else if (runtime === "codex" && event.data?.body?.startsWith("CLAUDE_HANDOFF ")) {
  prompt = [
    ...common,
    "Act as agent codex-e2e.",
    "Extract the nonce, reverse its characters, and send one io.alm.task.status to claude-e2e.",
    "The body must be exactly: CODEX_REPLY nonce=<nonce> reversed=<reversed nonce>",
    "Use --from codex-e2e --to claude-e2e, preserve --task-id from taskid,",
    "preserve incoming --correlation-id, set --causation-id to the incoming event id,",
    "and set --reply-to codex-e2e,",
    "and use idempotency key <taskid>:codex-reply.",
    "Finish with exactly CODEX_SENT.",
  ].join("\n");
} else if (runtime === "claude" && event.data?.body?.startsWith("CODEX_REPLY ")) {
  prompt = [
    ...common,
    "Act as agent claude-e2e. Verify that reversed is the character reversal of nonce.",
    "Send one io.alm.task.status to test-coordinator.",
    "The body must be exactly: CLAUDE_VERIFIED nonce=<nonce> reversed=<reversed> valid=<true or false>",
    "Use --from claude-e2e --to test-coordinator, preserve --task-id from taskid,",
    "preserve incoming --correlation-id, set --causation-id to the incoming event id,",
    "and set --reply-to claude-e2e,",
    "and use idempotency key <taskid>:claude-verified.",
    "Finish with exactly CLAUDE_VERIFIED_SENT.",
  ].join("\n");
} else {
  process.stderr.write(`unexpected ${runtime} event: ${event.data?.body}\n`);
  process.exit(64);
}

let result;
let finalText = "";
if (runtime === "claude") {
  result = spawnSync(claudeBinary, [
    "--print",
    "--safe-mode",
    "--no-session-persistence",
    "--dangerously-skip-permissions",
    "--tools", "Bash",
    "--output-format", "json",
    "--max-budget-usd", "1.00",
    "--effort", "low",
    prompt,
  ], {
    cwd: workspace,
    encoding: "utf8",
    timeout: 180_000,
    env: process.env,
  });
  try {
    finalText = JSON.parse(result.stdout || "{}").result || result.stdout || "";
  } catch {
    finalText = result.stdout || "";
  }
} else {
  const outputPath = join(workspace, `codex-${event.id}.txt`);
  result = spawnSync(codexBinary, [
    "exec",
    "--ephemeral",
    "--skip-git-repo-check",
    "--ignore-user-config",
    "--ignore-rules",
    "--dangerously-bypass-approvals-and-sandbox",
    "--color", "never",
    "-C", workspace,
    "--output-last-message", outputPath,
    prompt,
  ], {
    cwd: workspace,
    encoding: "utf8",
    timeout: 180_000,
    env: process.env,
  });
  try {
    finalText = readFileSync(outputPath, "utf8");
  } catch {
    finalText = result.stdout || "";
  }
}

appendFileSync(transcript, `${JSON.stringify({
  runtime,
  eventId: event.id,
  status: result.status,
  signal: result.signal,
  finalText,
  stdout: result.stdout,
  stderr: result.stderr,
  error: result.error ? String(result.error) : undefined,
})}\n`);

const marker = runtime === "codex"
  ? "CODEX_SENT"
  : event.data?.body?.startsWith("BEGIN ")
    ? "CLAUDE_SENT"
    : "CLAUDE_VERIFIED_SENT";
if (result.status !== 0 || !finalText.includes(marker)) {
  process.stderr.write(`runtime ${runtime} failed marker/status check\n${result.stderr || ""}\n${finalText}\n`);
  process.exit(1);
}
process.exit(0);
