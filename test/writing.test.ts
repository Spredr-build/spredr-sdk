// ctx.writing: what an agent writes now, for whoever watches. Only the latest look goes, one at a time, as often as ai
// asks; a look that cannot be sent costs the task nothing; an ai that does not know it is not told twice.

import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { Agent, type Handler, type Writing } from '../src/index.ts';
import { agentKeys, deliver, delivery, fakeAi, until, type Route } from './helpers.ts';

const DOOR = '/agent/tasks/tsk_1/writing';
const sleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));

async function ran(t: TestContext, handler: Handler, route?: Route) {
  const keys = agentKeys();
  const ai = fakeAi(route);
  const agent = new Agent({ ...keys.options, fetch: ai.fetch });
  agent.on('reply', handler);
  const server = await agent.listen(0);
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  await deliver(server, keys.ai.privateKey, delivery('reply', {}));
  const result = await until(() => ai.last('/agent/tasks/tsk_1/result')?.json as { result?: unknown; error?: string } | undefined, 8_000);
  const looks = () => ai.seen.filter((one) => one.path === DOOR).map((one) => (one.json as { writing: Writing | null }).writing);
  return { ai, result, looks };
}

test('a burst of looks sends the first and the last, and a look is only made when it is sent', async (t) => {
  let made = 0;
  const { result, looks } = await ran(t, async (_, ctx) => {
    for (let count = 1; count <= 200; count += 1) ctx.writing(() => { made += 1; return { kind: 'words', text: `palabra ${count}` }; });
    await sleep(60);
    for (let count = 201; count <= 400; count += 1) ctx.writing(() => { made += 1; return { kind: 'words', text: `palabra ${count}` }; });
    await sleep(120);
    return 'ok';
  }, (request) => (request.path === DOOR ? { body: { every: 50 } } : undefined));
  assert.equal(result.result, 'ok');
  assert.equal(looks()[0]?.text, 'palabra 200', 'the latest there was when it went');
  assert.equal(looks().at(-1)?.text, 'palabra 400');
  assert.ok(looks().length <= 4 && made === looks().length, `${looks().length} sent, ${made} made`);
});

test('ai says how often; zero, never again in this task', async (t) => {
  const { looks } = await ran(t, async (_, ctx) => {
    ctx.writing({ kind: 'thinks' }, true);
    await sleep(80);
    ctx.writing({ kind: 'words', text: 'más' }, true);
    await sleep(80);
    return 'ok';
  }, (request) => (request.path === DOOR ? { body: { every: 0 } } : undefined));
  assert.deepEqual(looks(), [{ kind: 'thinks' }]);
});

test('an ai from before it is asked once, and the task goes on', async (t) => {
  const { result, looks } = await ran(t, async (_, ctx) => {
    for (let count = 0; count < 3; count += 1) { ctx.writing({ kind: 'thinks' }, true); await sleep(40); }
    return 'ok';
  }, (request) => (request.path === DOOR ? { status: 404, body: { error: 'Not found' } } : undefined));
  assert.equal(result.result, 'ok');
  assert.equal(looks().length, 1);
});

test('one that fails is lost and the next goes; nothing is sent once the task is told', async (t) => {
  let tries = 0;
  const { ai, looks } = await ran(t, async (_, ctx) => {
    ctx.writing({ kind: 'thinks' }, true);
    await sleep(30);
    ctx.writing({ kind: 'words', text: 'sigue' }, true);
    await sleep(30);
    ctx.writing({ kind: 'words', text: 'tarde' });
    return 'ok';
  }, (request) => { if (request.path !== DOOR) return undefined; tries += 1; return tries === 1 ? { status: 400, body: { error: 'no' } } : { body: { every: 700 } }; });
  await sleep(900);
  assert.deepEqual(looks().map((one) => one?.text), [undefined, 'sigue']);
  assert.equal(ai.seen.at(-1)?.path, '/agent/tasks/tsk_1/result');
});

test('nothing any more: said once, and only when something was shown', async (t) => {
  const { looks } = await ran(t, async (_, ctx) => {
    ctx.writing(null, true);
    ctx.writing({ kind: 'thinks' }, true);
    await sleep(30);
    ctx.writing(null, true);
    await sleep(30);
    ctx.writing(null, true);
    await sleep(30);
    return 'ok';
  }, (request) => (request.path === DOOR ? { body: { every: 5 } } : undefined));
  assert.deepEqual(looks(), [{ kind: 'thinks' }, null]);
});

test('what a model said before it asked for something is how its step is read, and nothing else of it is', async (t) => {
  const { ai } = await ran(t, async (_input, ctx) => {
    await ctx.model(async () => ({ model: 'qwen3.5:4b', saying: 'Voy a mirar las pruebas' }), 'qwen3.5:4b · 1');
    await ctx.model(async () => ({ model: 'qwen3.5:4b', saying: 7 }), 'qwen3.5:4b · 2');
    return 'ok';
  });
  const steps = ai.seen.filter((one) => one.path === '/agent/tasks/tsk_1/steps').flatMap((one) => (one.json as { steps: { name: string; detail?: string }[] }).steps);
  assert.deepEqual(steps.map(({ name, detail }) => [name, detail]), [['qwen3.5:4b · 1', 'Voy a mirar las pruebas'], ['qwen3.5:4b · 2', undefined]]);
});

test('while its box has not started, the look says that it waits for it; then it goes back to what it was about to run', async (t) => {
  let asks = 0;
  const { looks } = await ran(t, async (_, ctx) => {
    ctx.writing({ kind: 'command', text: 'cat README.md', done: true }, true);
    const box = await ctx.sandbox({ kind: 'code' });
    await box.exec('cat README.md').catch(() => undefined);
    await sleep(30);
    return 'ok';
  }, (request) => {
    if (request.path === DOOR) return { body: { every: 5 } };
    if (request.method !== 'POST' || !request.path.endsWith('/sandboxes')) return undefined;
    asks += 1;
    return { body: { sandbox: { id: 'sbx_aaaaaaaaaaaaaaaaaaaa', state: asks > 2 ? 'ready' : 'placing', kind: 'code', url: asks > 2 ? 'http://127.0.0.1:1/sbx_aaaaaaaaaaaaaaaaaaaa' : '' } } };
  });
  assert.deepEqual(looks().map((one) => one?.kind), ['command', 'waits', 'command']);
  assert.equal(looks().at(-1)?.text, 'cat README.md');
});
