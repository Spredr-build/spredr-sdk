// The contract both SDKs keep (contract.json): each call makes the request ai expects. The Python SDK runs the same
// file (sdk-python/tests/test_contract.py), so the two cannot drift apart without a test saying where.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Spredr } from '../src/index.ts';
import { BASE, fakeAi } from './helpers.ts';

interface Call { on: 'owner' | 'agent' | 'tasks' | 'tenant'; call: string; args: unknown[]; options?: Record<string, unknown>; expect: [string, string, unknown] }
const contract = JSON.parse(readFileSync(new URL('./contract.json', import.meta.url), 'utf8')) as { calls: Call[]; reply: object };

/** The path with its query's pairs in order, so two SDKs that write them in another order still agree. */
const normal = (path: string): string => {
  const [where = '', search = ''] = path.split('?');
  const pairs = search ? search.split('&').sort() : [];
  return pairs.length ? `${where}?${pairs.join('&')}` : where;
};

test('every call of the contract makes the request ai expects', async () => {
  const ai = fakeAi(() => ({ body: contract.reply }));
  const spredr = new Spredr({ token: 'spr_test', ai: BASE, fetch: ai.fetch });
  const targets: Record<Call['on'], object> = { owner: spredr, agent: spredr.agent('shop'), tasks: spredr.agent('shop').tasks, tenant: spredr.agent('shop').for('user_42') };
  for (const one of contract.calls) {
    const target = targets[one.on] as Record<string, (...args: unknown[]) => Promise<unknown>>;
    const method = target[one.call];
    assert.equal(typeof method, 'function', `${one.on}.${one.call} exists`);
    await method?.apply(target, [...one.args, ...(one.options ? [one.options] : [])]);
    const sent = ai.seen.at(-1);
    const [verb, path, body] = one.expect;
    assert.equal(sent?.method, verb, `${one.on}.${one.call}: method`);
    assert.equal(normal(sent?.path ?? ''), normal(path), `${one.on}.${one.call}: path`);
    assert.deepEqual(sent?.json ?? null, body, `${one.on}.${one.call}: body`);
  }
});
