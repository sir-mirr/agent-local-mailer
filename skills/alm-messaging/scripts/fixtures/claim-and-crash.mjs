#!/usr/bin/env node

import { connectBroker, ensureConsumer } from "../alm-core.mjs";

const [server, agent, maxDeliverValue = "3"] = process.argv.slice(2);
const maxDeliver = Number(maxDeliverValue);
const nc = await connectBroker({ server, name: `claim-crash-${agent}` });
const consumer = await ensureConsumer(nc, agent, {
  ackWaitMs: 400,
  maxDeliver,
  backoffMs: Array.from({ length: maxDeliver }, () => 400),
});
const message = await consumer.next({ expires: 5_000 });
if (!message) process.exit(2);
process.stdout.write(JSON.stringify({
  event: message.json(),
  deliveryCount: message.info.deliveryCount,
}));
// Simulate a power loss: no ack and no graceful drain.
process.exit(17);
