import { spawnSync } from "node:child_process";

export function parsePrompt(prompt) {
  const value = (label) => {
    const match = prompt.match(new RegExp(`^${label}: (.+)$`, "m"));
    if (!match) throw new Error(`missing ${label} in runtime prompt`);
    return match[1];
  };
  return {
    cli: value("ALM CLI"),
    server: value("Local NATS"),
    outbox: value("Your outbox"),
    event: JSON.parse(value("Incoming event JSON")),
  };
}

export function send({ cli, server, outbox, from, to, body, key, type, event }) {
  const result = spawnSync(process.execPath, [
    cli, "send", "--server", server, "--outbox", outbox,
    "--from", from, "--to", to, "--body", body,
    "--idempotency-key", key, "--type", type,
    "--task-id", event.taskid, "--correlation-id", event.correlationid || event.id,
    "--causation-id", event.id,
    "--reply-to", from,
  ], { encoding: "utf8", timeout: 30_000 });
  if (result.status !== 0) {
    throw new Error(`fake runtime send failed: ${result.stderr || result.stdout}`);
  }
}
