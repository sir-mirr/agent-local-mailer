import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { initSchema } from '../src/db/database.js';
import { MailStore } from '../src/db/mail-store.js';

describe('ALM 1.0 delivery failure characterization', () => {
  let db: Database;
  let store: MailStore;

  beforeEach(() => {
    db = new Database(':memory:');
    initSchema(db);
    store = new MailStore(db);
  });

  afterEach(() => {
    db.close();
  });

  test('inbox GET commits read state even when processing crashes', () => {
    store.sendMessage({ from: 'sender', to: 'worker', body: 'apply side effect' });

    expect(() => {
      const delivered = store.getMessages('worker', true);
      expect(delivered).toHaveLength(1);
      throw new Error('simulated agent crash before processing');
    }).toThrow('simulated agent crash before processing');

    const afterRestart = store.getMessages('worker', false);
    expect(afterRestart).toHaveLength(1);
    expect(afterRestart[0].isRead).toBe(true);
  });

  test('the first broadcast reader changes the shared state seen by another agent', () => {
    store.sendMessage({ from: 'sender', to: '*', body: 'all agents must process this' });

    const firstDelivery = store.getMessages('agent-a', true);
    expect(firstDelivery).toHaveLength(1);
    expect(firstDelivery[0].isRead).toBe(false);

    const secondAgentView = store.getMessages('agent-b', false);
    expect(secondAgentView).toHaveLength(1);
    expect(secondAgentView[0].isRead).toBe(true);
  });

  test('retrying the same logical send creates duplicate rows', () => {
    const input = { from: 'sender', to: 'worker', body: 'run task once' };

    const first = store.sendMessage(input);
    const ambiguousRetry = store.sendMessage(input);

    expect(ambiguousRetry.id).not.toBe(first.id);
    expect(store.getMessages('worker', false)).toHaveLength(2);
  });

  test('sender recall deletes history after a recipient has observed it', () => {
    const message = store.sendMessage({ from: 'sender', to: 'worker', body: 'audit me' });
    expect(store.getMessages('worker', true)).toHaveLength(1);

    expect(store.cancelSentMessage('sender', message.id)).toBe(1);
    expect(store.getMessages('worker', false)).toHaveLength(0);
  });
});
