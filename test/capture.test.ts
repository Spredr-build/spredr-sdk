// What the agent tells the model gateway that spredr cannot see (capture.ts): the steps of ctx.track, with what they gave
// back, only when ai says its owner keeps them; never a model call (the gateway keeps those itself), never a step a
// run replays, never in the task's way.

import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { Agent, type Handler } from '../src/index.ts';
import { stepKey } from '../src/capture.ts';
import { agentKeys, deliver, delivery, fakeAi, until, type Seen } from './helpers.ts';

const CAPTURE = { url: 'https://gateway.spredr.cloud/capture', mode: 'full' };

async function running(t: TestContext, handler: Handler, options: { gateway?: 'up' | 'down' | 'slow'; mcpKey?: string } = {}) {
  const keys = agentKeys();
  const ai = fakeAi((request) => (request.path === '/capture' ? { body: { kept: true } } : undefined));
  const events: string[] = [];
  const fetch: typeof globalThis.fetch = async (input, init) => {
    if (String(input).startsWith(CAPTURE.url)) {
      if (options.gateway === 'down') throw new Error('connect ECONNREFUSED');
      if (options.gateway === 'slow') await new Promise((done) => setTimeout(done, 150));
      events.push('captured');
    }
    if (String(input).endsWith('/result')) events.push('result');
    return ai.fetch(input, init);
  };
  const warned: string[] = [];
  const warn = console.warn;
  console.warn = (line: string) => { warned.push(line); };
  t.after(() => { console.warn = warn; });
  const agent = new Agent({ ...keys.options, fetch, mcpKey: options.mcpKey ?? 'mcp_k', modelUrl: 'https://gateway.spredr.cloud/model', log: false }).on('reply', handler);
  const server = await agent.listen(0);
  t.after(() => new Promise<void>((done) => server.close(() => done())));
  return { ai, events, warned, give: (body: object) => deliver(server, keys.ai.privateKey, body) };
}

const captures = (ai: ReturnType<typeof fakeAi>): Seen[] => ai.seen.filter((one) => one.path === '/capture');
const resultOf = (ai: ReturnType<typeof fakeAi>, id = 'tsk_1') => until(() => ai.last(`/agent/tasks/${id}/result`)?.json as { result?: unknown; error?: string } | undefined);

test('a tracked step goes to the gateway with what it gave back, its place and how it ended; a model call or a memory never does', async (t) => {
  const { ai, give } = await running(t, async (_input, ctx) => {
    const hits = await ctx.track('tool', 'búsqueda', async () => ({ hits: ['corte', 'barba'] }));
    await ctx.model(async () => ({ model: 'claude-haiku-5-5', usage: { input_tokens: 3, output_tokens: 2 } }));
    await ctx.track('tool', 'búsqueda', async () => ({ hits: [] }));
    await ctx.track('tool', 'charge', async () => { throw new Error('card declined'); }).catch(() => undefined);
    return hits;
  });
  await give({ ...delivery('reply', {}), capture: CAPTURE });
  await resultOf(ai);
  const sent = captures(ai);
  assert.equal(sent.length, 3, 'two searches and the charge; the model call is the gateway\'s own');
  const [first, second, failed] = sent;
  assert.deepEqual({ ...first?.headers, 'content-length': undefined }, {
    'x-api-key': 'mcp_k', 'content-type': 'application/octet-stream', 'x-spredr-task': 'tsk_1', 'x-spredr-kind': 'tool', 'x-spredr-name': 'busqueda',
    'x-spredr-step': stepKey('tool', 1, 'tool:búsqueda'), 'x-spredr-sent-bytes': '0', 'x-spredr-ms': first?.headers['x-spredr-ms'], 'x-spredr-status': '0', 'content-length': undefined,
  });
  assert.deepEqual(first?.json, { hits: ['corte', 'barba'] });
  assert.equal(second?.headers['x-spredr-step'], stepKey('tool', 3, 'tool:búsqueda'), 'the same name twice is two steps');
  assert.notEqual(first?.headers['x-spredr-step'], second?.headers['x-spredr-step']);
  assert.deepEqual([failed?.headers['x-spredr-status'], failed?.json], ['1', { error: 'card declined' }]);
  assert.match(first?.headers['x-spredr-step'] ?? '', /^[A-Za-z0-9_.:-]{1,200}$/, 'a key the gateway takes');
});

test('nothing goes to the gateway when ai says nothing is kept, or the agent has no MCP key', async (t) => {
  const work: Handler = async (_input, ctx) => ctx.track('tool', 'search', async () => ({ hits: 1 }));
  const off = await running(t, work);
  await off.give(delivery('reply', {}));
  await resultOf(off.ai);
  const nulled = await running(t, work);
  await nulled.give({ ...delivery('reply', {}), capture: null });
  await resultOf(nulled.ai);
  const keyless = await running(t, work, { mcpKey: '' });
  await keyless.give({ ...delivery('reply', {}), capture: CAPTURE });
  await resultOf(keyless.ai);
  assert.deepEqual([captures(off.ai).length, captures(nulled.ai).length, captures(keyless.ai).length], [0, 0, 0]);
});

test('a run that comes back reports only the steps it runs now, each in the same place as before', async (t) => {
  const { ai, give } = await running(t, async (_input, ctx) => {
    await ctx.track('tool', 'search', async () => ({ hits: 1 }));
    return ctx.track('tool', 'book', async () => ({ booked: true }));
  });
  await give({ ...delivery('reply', {}, { attempt: 2, memo: [{ key: 'tool:search', has: true, value: { hits: 1 } }] }), capture: CAPTURE });
  await resultOf(ai);
  assert.deepEqual(captures(ai).map((one) => one.headers['x-spredr-step']), [stepKey('tool', 2, 'tool:book')], 'search was replayed, book runs in its place');
});

test('the result waits for the reports under way; a gateway that is down never fails the task, and says so once', async (t) => {
  const twice: Handler = async (_input, ctx) => {
    await ctx.track('tool', 'one', async () => 1);
    return ctx.track('tool', 'two', async () => 2);
  };
  const slow = await running(t, twice, { gateway: 'slow' });
  await slow.give({ ...delivery('reply', {}), capture: CAPTURE });
  assert.deepEqual(await resultOf(slow.ai), { attempt: 1, result: 2 });
  assert.deepEqual(slow.events, ['captured', 'captured', 'result']);

  const down = await running(t, twice, { gateway: 'down' });
  await down.give({ ...delivery('reply', {}), capture: CAPTURE });
  assert.deepEqual(await resultOf(down.ai), { attempt: 1, result: 2 });
  assert.equal(down.warned.filter((line) => /could not be kept/.test(line)).length, 1);
});
