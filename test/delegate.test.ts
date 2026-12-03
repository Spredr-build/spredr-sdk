// ctx.delegate: a part of the task handed to another of the owner's agents. Asked once per key (the same call in the
// same place keeps its key every run), past the parallel cap it waits its turn, it waits while the part works, and it
// gives back the part's result or a PartError.

import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { Agent, PartError, PermissionDeniedError, type Handler } from '../src/index.ts';
import { agentKeys, deliver, delivery, fakeAi, until, type Route } from './helpers.ts';

async function running(t: TestContext, handlers: Record<string, Handler>, route?: Route) {
  const keys = agentKeys();
  const ai = fakeAi(route);
  const agent = new Agent({ ...keys.options, fetch: ai.fetch });
  for (const [kind, handler] of Object.entries(handlers)) agent.on(kind, handler);
  const server = await agent.listen(0);
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  return { ai, give: (body: object) => deliver(server, keys.ai.privateKey, body) };
}

const resultOf = (ai: ReturnType<typeof fakeAi>) => until(() => ai.last('/agent/tasks/tsk_1/result')?.json as { attempt: number; result?: unknown; error?: string } | undefined, 8_000);

test('two parts at once: each asked with its own key, the second waits its turn, both come back', async (t) => {
  let refused = 0;
  const polls = new Map<string, number>();
  const { ai, give } = await running(t, {
    article: async (_, ctx) => {
      const [sources, prices] = await Promise.all([
        ctx.delegate<{ n: number }>('investiga', 'sources', { topic: 'café' }, { title: 'Fuentes' }),
        ctx.delegate<{ n: number }>('investiga', 'sources', { topic: 'precios' }),
      ]);
      return { sources: sources.n, prices: prices.n };
    },
  }, (request) => {
    if (request.method === 'POST' && request.path === '/agent/tasks/tsk_1/parts') {
      const key = (request.json as { key: string }).key;
      // the owner's cap is one at once: the second is refused once and asks again
      if (key.endsWith('.2') && refused === 0) { refused += 1; return { status: 429, body: { error: 'one at once' } }; }
      return { status: 201, body: { part: { id: `tsk_${key}`, agent: 'investiga', kind: 'sources', status: 'queued', result: null, error: '' } } };
    }
    const asked = /^\/agent\/tasks\/tsk_1\/parts\/([^?]+)\?/.exec(request.path);
    if (asked) {
      const id = asked[1] ?? '';
      const seen = (polls.get(id) ?? 0) + 1;
      polls.set(id, seen);
      return { body: { part: { id, agent: 'investiga', kind: 'sources', status: seen < 2 ? 'running' : 'done', result: seen < 2 ? null : { n: id.endsWith('.1') ? 3 : 5 }, error: '' } } };
    }
    return undefined;
  });
  await give(delivery('article', {}));
  assert.deepEqual(await resultOf(ai), { attempt: 1, result: { sources: 3, prices: 5 } });
  const asks = ai.seen.filter((one) => one.method === 'POST' && one.path === '/agent/tasks/tsk_1/parts').map((one) => one.json as { key: string; attempt: number; agent: string; title?: string });
  assert.deepEqual(asks.map((one) => one.key), ['investiga.sources.1', 'investiga.sources.2', 'investiga.sources.2'], 'the same key each try, a key per part');
  assert.equal(asks[0]?.title, 'Fuentes');
  assert.ok(asks.every((one) => one.attempt === 1 && one.agent === 'investiga'));
  // an ai that cannot step tasks aside (it answers nothing readable to /wait): the parts are waited on as before
  const waits = ai.seen.filter((one) => one.method === 'GET' && one.path.startsWith('/agent/tasks/tsk_1/parts/'));
  assert.ok(waits.every((one) => one.path.includes('attempt=1') && one.path.includes('wait=25')), 'each wait names the attempt (it keeps the task\'s place) and holds on ai');
});

test('a part that failed is a PartError the handler can catch; a trial asks too', async (t) => {
  let caught: unknown;
  const { ai, give } = await running(t, {
    article: async (_, ctx) => {
      try { await ctx.delegate('revisa', 'review', { text: 'hola' }); } catch (error) { caught = error; }
      return 'without review';
    },
  }, (request) => {
    if (request.method === 'POST' && request.path === '/agent/tasks/tsk_1/parts') return { status: 201, body: { part: { id: 'tsk_p', agent: 'revisa', kind: 'review', status: 'failed', result: null, error: 'the model said no' } } };
    return undefined;
  });
  await give(delivery('article', {}));
  assert.deepEqual(await resultOf(ai), { attempt: 1, result: 'without review' });
  assert.ok(caught instanceof PartError);
  assert.equal(caught.agent, 'revisa');
  assert.equal(caught.status, 'failed');
  assert.match(caught.message, /revisa could not do its part: the model said no/);

  // a trial asks too: ai makes its parts trials
  const trial = await running(t, { article: async (_, ctx) => ctx.delegate('revisa', 'review') }, (request) => {
    if (request.method === 'POST' && request.path === '/agent/tasks/tsk_1/parts') return { status: 201, body: { part: { id: 'tsk_t', agent: 'revisa', kind: 'review', status: 'done', result: 'ensayo', error: '' } } };
    return undefined;
  });
  await trial.give(delivery('article', {}, { trial: true }));
  assert.deepEqual(await until(() => trial.ai.last('/agent/tasks/tsk_1/result')?.json as { result?: unknown } | undefined), { attempt: 1, result: 'ensayo' });
});

test('a part waiting for a person is asked less often and still comes back; your own key is the key; a refusal is thrown as it is', async (t) => {
  let polls = 0;
  let refused: unknown;
  const { ai, give } = await running(t, {
    article: async (_, ctx) => {
      const review = await ctx.delegate<string>('revisa', 'review', { text: 'hola' }, { key: 'la revisión del texto' });
      try { await ctx.delegate('nadie', 'x'); } catch (error) { refused = error; }
      return review;
    },
  }, (request) => {
    if (request.method === 'POST' && request.path === '/agent/tasks/tsk_1/parts') {
      const body = request.json as { agent: string; key: string };
      if (body.agent === 'nadie') return { status: 403, body: { error: 'storio may not ask nadie for parts' } };
      return { status: 201, body: { part: { id: 'tsk_r', agent: 'revisa', kind: 'review', status: 'paused', result: null, error: '' } } };
    }
    if (request.path.startsWith('/agent/tasks/tsk_1/parts/tsk_r')) {
      polls += 1;
      return { body: { part: { id: 'tsk_r', agent: 'revisa', kind: 'review', status: polls < 2 ? 'paused' : 'done', result: polls < 2 ? null : 'aprobado', error: '' } } };
    }
    return undefined;
  });
  await give(delivery('article', {}));
  // a paused part is asked every 5 s: two asks here
  assert.deepEqual(await until(() => ai.last('/agent/tasks/tsk_1/result')?.json as { attempt: number; result?: unknown } | undefined, 15_000), { attempt: 1, result: 'aprobado' });
  const asks = ai.seen.filter((one) => one.method === 'POST' && one.path === '/agent/tasks/tsk_1/parts').map((one) => (one.json as { key: string }).key);
  assert.equal(asks[0], 'la-revisi-n-del-texto', 'your key, only with what a key may hold');
  const waits = ai.seen.filter((one) => one.method === 'GET' && one.path.startsWith('/agent/tasks/tsk_1/parts/tsk_r'));
  assert.ok(waits.every((one) => one.path.includes('wait=0')), 'a paused part is not held on ai: it waits between asks');
  assert.ok(refused instanceof PermissionDeniedError, 'a 403 is the handler\'s to catch, never retried');
  assert.equal(asks.filter((key) => key.startsWith('nadie')).length, 1);
});

// ai that steps tasks aside (0.5): the asking task does not keep running while its part works

const partOf = (status: string, result: unknown = null) => ({ id: 'tsk_p', agent: 'cobra', kind: 'link', status, result, error: '' });

test('a part still going after one held ask steps the task aside: this run ends with no result, and the next one gets the part', async (t) => {
  let attempt = 1;
  const { ai, give } = await running(t, {
    ticket: async (_, ctx) => {
      const link = await ctx.delegate<{ url: string }>('cobra', 'link', { amount: 24 }, { title: 'Link de pago para Camilo' });
      return { answer: link.url };
    },
  }, (request) => {
    if (request.method === 'POST' && request.path === '/agent/tasks/tsk_1/parts') return { status: attempt === 1 ? 201 : 200, body: { part: attempt === 1 ? partOf('queued') : partOf('done', { url: 'https://pay.example/24' }) } };
    if (request.method === 'GET' && request.path.startsWith('/agent/tasks/tsk_1/parts/tsk_p?')) return { body: { part: partOf('running') } };
    if (request.method === 'POST' && request.path === '/agent/tasks/tsk_1/parts/tsk_p/wait') return { body: { part: partOf('running'), waiting: true } };
    return undefined;
  });
  await give(delivery('ticket', {}));
  await until(() => ai.seen.find((one) => one.path === '/agent/tasks/tsk_1/parts/tsk_p/wait'));
  await new Promise((done) => setTimeout(done, 200));
  assert.equal(ai.last('/agent/tasks/tsk_1/result'), undefined, 'a task that stepped aside sends no result: ai gives it again');
  const held = ai.seen.filter((one) => one.method === 'GET' && one.path.startsWith('/agent/tasks/tsk_1/parts/tsk_p?'));
  assert.equal(held.length, 1, 'one held ask, then it steps aside');
  assert.deepEqual(ai.last('/agent/tasks/tsk_1/parts/tsk_p/wait')?.json, { attempt: 1 });

  // ai gives the task again once the part is done: the same ask (same key) brings the part back, and it goes on
  attempt = 2;
  await give(delivery('ticket', {}, { attempt: 2 }));
  assert.deepEqual(await resultOf(ai), { attempt: 2, result: { answer: 'https://pay.example/24' } });
  const keys = ai.seen.filter((one) => one.method === 'POST' && one.path === '/agent/tasks/tsk_1/parts').map((one) => (one.json as { key: string }).key);
  assert.deepEqual(keys, ['cobra.link.1', 'cobra.link.1'], 'the same key in both runs');
});

test('a part waiting for a person steps the task aside at once, with no held ask', async (t) => {
  const { ai, give } = await running(t, { ticket: async (_, ctx) => ctx.delegate('cobra', 'link') }, (request) => {
    if (request.method === 'POST' && request.path === '/agent/tasks/tsk_1/parts') return { status: 201, body: { part: partOf('paused') } };
    if (request.method === 'POST' && request.path === '/agent/tasks/tsk_1/parts/tsk_p/wait') return { body: { part: partOf('paused'), waiting: true } };
    return undefined;
  });
  await give(delivery('ticket', {}));
  await until(() => ai.seen.find((one) => one.path === '/agent/tasks/tsk_1/parts/tsk_p/wait'));
  await new Promise((done) => setTimeout(done, 200));
  assert.equal(ai.seen.filter((one) => one.method === 'GET' && one.path.includes('/parts/tsk_p')).length, 0);
  assert.equal(ai.last('/agent/tasks/tsk_1/result'), undefined);
});

test('a part that ended while the task was stepping aside comes back in the same run', async (t) => {
  const { ai, give } = await running(t, { ticket: async (_, ctx) => ctx.delegate<string>('cobra', 'link') }, (request) => {
    if (request.method === 'POST' && request.path === '/agent/tasks/tsk_1/parts') return { status: 201, body: { part: partOf('running') } };
    if (request.method === 'GET' && request.path.startsWith('/agent/tasks/tsk_1/parts/tsk_p?')) return { body: { part: partOf('running') } };
    if (request.method === 'POST' && request.path === '/agent/tasks/tsk_1/parts/tsk_p/wait') return { body: { part: partOf('done', 'listo'), waiting: false } };
    return undefined;
  });
  await give(delivery('ticket', {}));
  assert.deepEqual(await resultOf(ai), { attempt: 1, result: 'listo' });
});

test('two parts at once: when one steps the task aside, the other stops asking too, and the run sends nothing', async (t) => {
  const { ai, give } = await running(t, {
    ticket: async (_, ctx) => Promise.all([ctx.delegate('cobra', 'link'), ctx.delegate('busca', 'receipt')]),
  }, (request) => {
    if (request.method === 'POST' && request.path === '/agent/tasks/tsk_1/parts') {
      const agent = (request.json as { agent: string }).agent;
      return { status: 201, body: { part: { ...partOf(agent === 'cobra' ? 'paused' : 'running'), id: `tsk_${agent}`, agent } } };
    }
    if (request.method === 'POST' && request.path === '/agent/tasks/tsk_1/parts/tsk_cobra/wait') return { body: { part: { ...partOf('paused'), id: 'tsk_cobra' }, waiting: true } };
    if (request.method === 'GET' && request.path.startsWith('/agent/tasks/tsk_1/parts/tsk_busca?')) return { body: { part: { ...partOf('running'), id: 'tsk_busca', agent: 'busca' } } };
    return undefined;
  });
  await give(delivery('ticket', {}));
  await until(() => ai.seen.find((one) => one.path === '/agent/tasks/tsk_1/parts/tsk_cobra/wait'));
  await new Promise((done) => setTimeout(done, 300));
  assert.equal(ai.last('/agent/tasks/tsk_1/result'), undefined);
  assert.equal(ai.seen.filter((one) => one.path === '/agent/tasks/tsk_1/parts/tsk_busca/wait').length, 0, 'the other part never steps aside on its own: the task already did');
});

test('a connection where the owner says yes to each part: ai pauses the task with the question, and this run ends', async (t) => {
  const { ai, give } = await running(t, { ticket: async (_, ctx) => ctx.delegate('cobra', 'link', { amount: 24 }, { title: 'Un link de $24 para Camilo' }) }, (request) => {
    if (request.method === 'POST' && request.path === '/agent/tasks/tsk_1/parts') return { status: 202, body: { pause: { id: 'pse_1', action: 'agent.cobra', question: 'Un link de $24 para Camilo', status: 'open' } } };
    return undefined;
  });
  await give(delivery('ticket', {}));
  await until(() => ai.seen.find((one) => one.path === '/agent/tasks/tsk_1/parts'));
  await new Promise((done) => setTimeout(done, 200));
  assert.equal(ai.last('/agent/tasks/tsk_1/result'), undefined, 'no result: the task waits for its owner');
  assert.equal(ai.seen.filter((one) => one.path.includes('/parts/')).length, 0, 'nothing is waited on: there is no part yet');
});

test('peers: the agents it may ask, read once per run; an ai from before peers has none', async (t) => {
  let reads = 0;
  const seen: unknown[] = [];
  const { ai, give } = await running(t, {
    ticket: async (_, ctx) => {
      seen.push(await ctx.peers(), await ctx.peers());
      return 'ok';
    },
  }, (request) => {
    if (request.path.startsWith('/agent/peers?task=')) {
      reads += 1;
      return { body: { peers: [{ name: 'cobra', description: 'Cobra con Stripe.', tasks: [{ kind: 'link', description: 'Crea un link de pago' }], when: 'cuando necesite cobrar', asks: false, shadow: false }] } };
    }
    return undefined;
  });
  await give(delivery('ticket', {}));
  await resultOf(ai);
  assert.equal(reads, 1);
  assert.deepEqual(seen[0], [{ name: 'cobra', description: 'Cobra con Stripe.', tasks: [{ kind: 'link', description: 'Crea un link de pago' }], when: 'cuando necesite cobrar', asks: false, shadow: false }]);

  const old = await running(t, { ticket: async (_, ctx) => ctx.peers() }, (request) => (request.path.startsWith('/agent/peers') ? { status: 404, body: { error: 'Not found' } } : undefined));
  await old.give(delivery('ticket', {}));
  assert.deepEqual(await until(() => old.ai.last('/agent/tasks/tsk_1/result')?.json as { result?: unknown } | undefined), { attempt: 1, result: [] });
});

test('a part that waits on a part of its own is still going: the task steps aside for it, never takes it as ended', async (t) => {
  const { ai, give } = await running(t, { ticket: async (_, ctx) => ctx.delegate('cobra', 'link') }, (request) => {
    if (request.method === 'POST' && request.path === '/agent/tasks/tsk_1/parts') return { status: 201, body: { part: partOf('waiting') } };
    if (request.method === 'POST' && request.path === '/agent/tasks/tsk_1/parts/tsk_p/wait') return { body: { part: partOf('waiting'), waiting: true } };
    return undefined;
  });
  await give(delivery('ticket', {}));
  await until(() => ai.seen.find((one) => one.path === '/agent/tasks/tsk_1/parts/tsk_p/wait'));
  await new Promise((done) => setTimeout(done, 200));
  assert.equal(ai.last('/agent/tasks/tsk_1/result'), undefined, 'no result, and no PartError: it waits');
});
