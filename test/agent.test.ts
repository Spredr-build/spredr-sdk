// The agent itself, listening for real on a free port: it says hello with what it handles, takes only tasks ai signed,
// reports what its handler returns or throws, stops to ask, and reports each step, memory and later task.

import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { stripVTControlCharacters } from 'node:util';
import { Agent, currentTask, type AgentOptions, type Context, type Handler } from '../src/index.ts';
import { SDK_VERSION } from '../src/version.ts';
import { agentKeys, deliver, delivery, fakeAi, until, type Route } from './helpers.ts';

async function running(t: TestContext, handlers: Record<string, Handler>, route?: Route, manifest: Partial<AgentOptions> = {}) {
  const keys = agentKeys();
  const ai = fakeAi(route);
  const agent = new Agent({ ...keys.options, fetch: ai.fetch, ...manifest });
  for (const [kind, handler] of Object.entries(handlers)) agent.on(kind, handler);
  const server = await agent.listen(0);
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  return { ai, agent, server, give: (body: object) => deliver(server, keys.ai.privateKey, body), keys };
}

const resultOf = (ai: ReturnType<typeof fakeAi>, id = 'tsk_1') => until(() => ai.last(`/agent/tasks/${id}/result`)?.json as { attempt: number; result?: unknown; error?: string } | undefined);

test('it says hello with its manifest, the kinds it handles (the judge apart) and its SDK\'s version, its package\'s own', async (t) => {
  const { ai } = await running(t, { reply: () => 'ok', grade: () => 'ok' }, undefined, { description: 'Answers the shop', judge: 'grade', sleepAfterMinutes: 15 });
  assert.deepEqual(ai.last('/agent/hello')?.json, { description: 'Answers the shop', judge: 'grade', sleepAfterMinutes: 15, tasks: [{ kind: 'reply' }], sdk: SDK_VERSION });
  const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string };
  assert.equal(SDK_VERSION, version, 'what ai reads to know the agent reports its work is the version that shipped');
  assert.equal(ai.last('/agent/hello')?.headers['x-spredr-from'], 'ag_test');
});

test('a task says whether its owner can talk to it from the panel, and the hello carries it as said', async (t) => {
  const { ai } = await running(t, { reply: () => 'ok', chat: () => 'hi' }, undefined, { tasks: [{ kind: 'reply', description: 'Answers a shop customer' }, { kind: 'chat', conversation: true }] });
  assert.deepEqual((ai.last('/agent/hello')?.json as { tasks: unknown }).tasks, [{ kind: 'reply', description: 'Answers a shop customer' }, { kind: 'chat', conversation: true }]);
});

test('it answers /health, and nothing but tasks elsewhere', async (t) => {
  const { server } = await running(t, {});
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  assert.equal(await (await fetch(`http://127.0.0.1:${port}/health`)).text(), 'ok');
  assert.equal((await fetch(`http://127.0.0.1:${port}/other`)).status, 404);
  assert.equal((await fetch(`http://127.0.0.1:${port}/spredr/task`)).status, 404, 'a GET is not a task');
});

test('a task not signed by ai is turned away, and its handler never runs', async (t) => {
  let ran = false;
  const { server, keys } = await running(t, { reply: () => { ran = true; return 'x'; } });
  assert.equal((await deliver(server, keys.agent.privateKey, delivery('reply', {}))).status, 401, 'signed with another key');
  assert.equal((await deliver(server, keys.ai.privateKey, delivery('reply', {}), 'ag_other')).status, 401, 'signed as someone else');
  assert.equal(ran, false);
});

test('a kind it does not handle is said back, not run', async (t) => {
  const { give } = await running(t, { reply: () => 'x' });
  const answer = await give(delivery('refund', {}));
  assert.equal(answer.status, 200);
  assert.match(String((await answer.json() as { error: string }).error), /does not handle «refund»/);
});

test('what the handler returns is the result, what it throws is the error; both carry the attempt', async (t) => {
  const { ai, give } = await running(t, {
    reply: (input) => ({ reply: `got ${(input as { text: string }).text}` }),
    broken: () => { throw new Error('the shop API is down'); },
    nothing: () => undefined as never,
  });
  assert.equal((await give(delivery('reply', { text: 'hola' }))).status, 202);
  assert.deepEqual(await resultOf(ai), { attempt: 1, result: { reply: 'got hola' } });
  await give(delivery('broken', {}, { id: 'tsk_2' }));
  assert.deepEqual(await resultOf(ai, 'tsk_2'), { attempt: 1, error: 'the shop API is down' });
  await give(delivery('nothing', {}, { id: 'tsk_3' }));
  assert.deepEqual(await resultOf(ai, 'tsk_3'), { attempt: 1, result: null }, 'nothing returned is a null result');
});

test('ctx carries the task, its lessons, its precedents and whether it is a trial', async (t) => {
  let seen: unknown;
  const { ai, give } = await running(t, { reply: (_, ctx) => { seen = { id: ctx.task.id, lessons: ctx.lessons, precedents: ctx.precedents, trial: ctx.trial }; return 'ok'; } });
  const precedent = { path: 'precedents/reply/tsk_0.md', text: 'Precedente: …\nLo correcto era: Sí, con Nequi.' };
  await give(delivery('reply', {}, { lessons: ['Offer two times'], precedents: [precedent], trial: true }));
  await resultOf(ai);
  assert.deepEqual(seen, { id: 'tsk_1', lessons: ['Offer two times'], precedents: [precedent], trial: true });
  await give(delivery('reply', {}, { id: 'tsk_2' }));
  await resultOf(ai, 'tsk_2');
  assert.deepEqual((seen as { precedents: unknown }).precedents, [], 'an ai from before precedents sends none');
});

test('it says it takes how hard to think; an ai from before that refuses the hello is greeted again without it, once', async (t) => {
  const { ai } = await running(t, { reply: () => 'ok' }, undefined, { takesLevel: true });
  assert.equal((ai.last('/agent/hello')?.json as { takesLevel?: boolean }).takesLevel, true);
  const old = await running(t, { reply: () => 'ok' }, ({ path, json }) => (path === '/agent/hello' && 'takesLevel' in (json as object) ? { status: 400, body: { error: 'takesLevel is not something an agent says.' } } : undefined), { takesLevel: true, description: 'Answers the shop' });
  const hellos = old.ai.seen.filter((one) => one.path === '/agent/hello');
  assert.equal(hellos.length, 2, 'at once, not after a wait');
  assert.deepEqual(hellos[1]?.json, { description: 'Answers the shop', tasks: [{ kind: 'reply' }], sdk: SDK_VERSION });
});

test('ctx.modelInUse says the task\'s model, how it is spoken to and how hard to think; null when there is none', async (t) => {
  let using: unknown = { provider: 'claude-code', model: 'opus', wire: 'anthropic', chosen: true, level: 'high' };
  let seen: unknown = 'not run';
  const route: Route = ({ path }) => (path.startsWith('/model') ? { body: { using } } : undefined);
  const { ai, give } = await running(t, { reply: async (_, ctx) => { const now = await ctx.modelInUse(); seen = [now, now && ctx.modelAccess(now.provider, now.wire)?.baseURL]; return 'ok'; } }, route, { modelUrl: 'https://api.spredr.cloud/ai/model/', mcpKey: 'mcp_k' });
  await give(delivery('reply', {}));
  await resultOf(ai);
  assert.deepEqual(seen, [{ provider: 'claude-code', model: 'opus', wire: 'anthropic', level: 'high' }, 'https://api.spredr.cloud/ai/model/task/tsk_1/claude-code']);
  const asked = ai.last('/model?task=tsk_1');
  assert.equal(asked?.headers['x-api-key'], 'mcp_k', 'this task\'s own, with the agent\'s key');
  // an ai from before says neither its wire nor a level
  using = { provider: 'ollama', model: 'qwen4' };
  await give(delivery('reply', {}, { id: 'tsk_2' }));
  await resultOf(ai, 'tsk_2');
  assert.deepEqual(seen, [{ provider: 'ollama', model: 'qwen4', wire: 'openai', level: null }, 'https://api.spredr.cloud/ai/model/task/tsk_2/ollama/v1']);
  using = null;
  await give(delivery('reply', {}, { id: 'tsk_3' }));
  await resultOf(ai, 'tsk_3');
  assert.deepEqual(seen, [null, null]);
});

test('ctx.modelAccess gives each provider\'s SDK its base through spredr, named after the task, and the MCP key; null without them', async (t) => {
  let seen: unknown;
  const { ai, give } = await running(t, { reply: (_, ctx) => { seen = { anthropic: ctx.modelAccess('anthropic'), openai: ctx.modelAccess('openai'), xai: ctx.modelAccess('xai'), azure: ctx.modelAccess('azure'), azureClaude: ctx.modelAccess('azure', 'anthropic') }; return 'ok'; } }, undefined, { modelUrl: 'https://api.spredr.cloud/ai/model/', mcpKey: 'mcp_k' });
  await give(delivery('reply', {}, { id: 'tsk_a/b' }));
  await resultOf(ai, 'tsk_a%2Fb');
  assert.deepEqual(seen, {
    anthropic: { baseURL: 'https://api.spredr.cloud/ai/model/task/tsk_a%2Fb/anthropic', apiKey: 'mcp_k' },
    openai: { baseURL: 'https://api.spredr.cloud/ai/model/task/tsk_a%2Fb/openai/v1', apiKey: 'mcp_k' },
    xai: { baseURL: 'https://api.spredr.cloud/ai/model/task/tsk_a%2Fb/xai/v1', apiKey: 'mcp_k' },
    azure: { baseURL: 'https://api.spredr.cloud/ai/model/task/tsk_a%2Fb/azure/v1', apiKey: 'mcp_k' },
    azureClaude: { baseURL: 'https://api.spredr.cloud/ai/model/task/tsk_a%2Fb/azure', apiKey: 'mcp_k' },
  }, 'one slash between the base and the task, the id encoded; a Claude deployed on Azure, for Anthropic\'s SDK');

  const saved = { url: process.env.SPREDR_MODEL_URL, key: process.env.SPREDR_MCP_KEY };
  delete process.env.SPREDR_MODEL_URL;
  process.env.SPREDR_MCP_KEY = 'mcp_only';
  t.after(() => {
    if (saved.url === undefined) delete process.env.SPREDR_MODEL_URL; else process.env.SPREDR_MODEL_URL = saved.url;
    if (saved.key === undefined) delete process.env.SPREDR_MCP_KEY; else process.env.SPREDR_MCP_KEY = saved.key;
  });
  let without: unknown = 'not run';
  const other = await running(t, { reply: (_, ctx) => { without = ctx.modelAccess('anthropic'); return 'ok'; } });
  await other.give(delivery('reply', {}));
  await resultOf(other.ai);
  assert.equal(without, null, 'a key with nowhere to send it is no access');
});

test('ask stops the task while the question is open: no result is reported', async (t) => {
  let after = false;
  const { ai, give } = await running(t, {
    refund: async (_, ctx) => { await ctx.ask('refund', 'Refund ana?', { options: ['yes', 'no'] }); after = true; return 'refunded'; },
  }, (request) => (request.path === '/agent/tasks/tsk_1/pause' ? { body: { pause: { status: 'open', answer: null } } } : undefined));
  await give(delivery('refund', {}));
  await until(() => ai.last('/agent/tasks/tsk_1/pause'));
  assert.deepEqual(ai.last('/agent/tasks/tsk_1/pause')?.json, { attempt: 1, action: 'refund', question: 'Refund ana?', options: ['yes', 'no'] });
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(ai.last('/agent/tasks/tsk_1/result'), undefined);
  assert.equal(after, false);
});

test('ask goes on at once when the action is free, and when the task comes back with its answer', async (t) => {
  const { ai, give } = await running(t, {
    refund: async (_, ctx) => ({ answer: await ctx.ask('refund', 'Refund ana?') }),
  }, (request) => (request.path.endsWith('/pause') ? { body: { pause: { status: 'answered', answer: { yes: true, note: 'auto' } } } } : undefined));
  await give(delivery('refund', {}));
  assert.deepEqual((await resultOf(ai)).result, { answer: { yes: true, note: 'auto' } }, 'free: the pause answers itself');
  await give(delivery('refund', {}, { id: 'tsk_2', resume: { pause: 'pz_1', action: 'refund', yes: false, note: 'not this one' } }));
  assert.deepEqual((await resultOf(ai, 'tsk_2')).result, { answer: { pause: 'pz_1', action: 'refund', yes: false, note: 'not this one' } });
  assert.equal(ai.last('/agent/tasks/tsk_2/pause'), undefined, 'coming back with the answer asks nothing new');
});

test('need asks for the project\'s folder as its own kind, and a task knows whether its session has one', async (t) => {
  const { ai, give } = await running(t, {
    build: async (_, ctx) => ({ folder: ctx.task.folder ?? null, none: ctx.task.folder === null, answer: await ctx.need([{ kind: 'folder', target: 'project', why: 'to fix the prices' }]) }),
  }, (request) => (request.path.endsWith('/pause') ? { body: { pause: { status: 'answered', answer: { yes: true } } } } : undefined));
  await give(delivery('build', {}, { folder: null }));
  assert.deepEqual((await resultOf(ai)).result, { folder: null, none: true, answer: { yes: true } });
  assert.partialDeepStrictEqual(ai.last('/agent/tasks/tsk_1/pause')?.json, { data: { needs: [{ kind: 'folder', target: 'project', why: 'to fix the prices' }] } });
  await give(delivery('build', {}, { id: 'tsk_2', folder: 'shop' }));
  assert.partialDeepStrictEqual((await resultOf(ai, 'tsk_2')).result, { folder: 'shop' });
});

test('need asks for its whole list as one pause: a site as its host, the same need once, its question from the list', async (t) => {
  const { ai, give } = await running(t, {
    build: async (_, ctx) => ({ answer: await ctx.need([
      { kind: 'site', target: 'https://PokeAPI.co/api/v2/pokemon', why: ' to read the pokémon ' },
      { kind: 'site', target: 'pokeapi.co' },
      { kind: 'repo', target: 'karttofer/tienda' },
      { kind: 'variable', target: 'DATABASE_URL' },
    ]) }),
  }, (request) => (request.path.endsWith('/pause') ? { body: { pause: { status: 'answered', answer: { yes: true, note: 'all set' } } } } : undefined));
  await give(delivery('build', {}));
  assert.deepEqual((await resultOf(ai)).result, { answer: { yes: true, note: 'all set' } });
  assert.deepEqual(ai.last('/agent/tasks/tsk_1/pause')?.json, {
    attempt: 1, action: 'permission', question: 'Needs 3 permissions',
    data: { needs: [{ kind: 'site', target: 'pokeapi.co', why: 'to read the pokémon' }, { kind: 'repo', target: 'karttofer/tienda' }, { kind: 'variable', target: 'DATABASE_URL' }] },
  });
});

test('need refuses what ai would: an unknown kind, a wildcard site, a vague variable, an empty list, more than ten', async (t) => {
  const asked = [
    [{ kind: 'everything', target: 'all' }],
    [{ kind: 'site', target: '*.example.com' }],
    [{ kind: 'variable', target: 'database url' }],
    [],
    Array.from({ length: 11 }, (_, index) => ({ kind: 'variable', target: `VAR_${String(index)}` })),
  ];
  let current: Parameters<Context['need']>[0] = [];
  const { ai, give } = await running(t, { build: async (_, ctx) => ctx.need(current) });
  for (const [index, needs] of asked.entries()) {
    const id = `tsk_${String(index + 1)}`;
    current = needs as Parameters<Context['need']>[0];
    await give(delivery('build', {}, { id }));
    assert.match((await resultOf(ai, id)).error ?? '', /kind of need|not a site|not a variable|at least one|at most 10/, `case ${String(index + 1)} is refused`);
    assert.equal(ai.last(`/agent/tasks/${id}/pause`), undefined, `case ${String(index + 1)} asks nothing`);
  }
});

test('track times a step and reports it, with what usage reads; a failed step is reported and thrown', async (t) => {
  const { ai, give } = await running(t, {
    reply: async (_, ctx) => {
      const answer = await ctx.track('model', 'reply', async () => ({ usage: { in: 120, out: 30 } }), (value) => ({ model: 'claude-haiku-5-5', tokensIn: value.usage.in, tokensOut: value.usage.out }));
      await ctx.track('tool', 'orders.find', async () => { throw new Error('no such order'); }).catch(() => undefined);
      return answer.usage.in;
    },
  });
  await give(delivery('reply', {}));
  assert.equal((await resultOf(ai)).result, 120);
  const steps = ai.seen.filter((one) => one.path === '/agent/tasks/tsk_1/steps').map((one) => (one.json as { steps: Record<string, unknown>[] }).steps[0]);
  assert.equal(steps.length, 2);
  assert.deepEqual({ kind: steps[0]?.kind, name: steps[0]?.name, model: steps[0]?.model, tokensIn: steps[0]?.tokensIn, tokensOut: steps[0]?.tokensOut }, { kind: 'model', name: 'reply', model: 'claude-haiku-5-5', tokensIn: 120, tokensOut: 30 });
  assert.equal(typeof steps[0]?.ms, 'number');
  assert.deepEqual({ kind: steps[1]?.kind, ok: steps[1]?.ok, detail: steps[1]?.detail }, { kind: 'tool', ok: false, detail: 'no such order' });
});

test('a fact ai did not keep (a full memory) comes back null and the task goes on to its result', async (t) => {
  const warned: string[] = [];
  const warn = console.warn;
  console.warn = (...parts: unknown[]) => { warned.push(parts.join(' ')); };
  t.after(() => { console.warn = warn; });
  const { ai, give } = await running(t, {
    reply: async (_, ctx) => {
      const fact = await ctx.memory.remember('customer:ana', 'Prefiere los martes');
      return fact === null ? 'answered anyway' : 'kept';
    },
  }, (request) => (request.path === '/agent/memory' ? { body: { kept: false, fact: null, why: "Not kept: storio's memory is full, 10.00 of 10.00 MB" } } : undefined));
  await give(delivery('reply', {}));
  assert.equal((await resultOf(ai)).result, 'answered anyway');
  assert.ok(warned.some((line) => /memory: Not kept: storio's memory is full/.test(line)), 'why is in its logs');
});

test('memory, progress, steps and later tasks go to ai, signed by the agent', async (t) => {
  const { ai, give } = await running(t, {
    reply: async (_, ctx) => {
      await ctx.progress({ step: 'looking' });
      await ctx.show({ type: 'record', title: 'Pedido 1042', record: { order: 1042, paid: true } });
      await ctx.step({ kind: 'other', name: 'note', ms: 1 });
      await ctx.memory.remember('customer:ana', 'Asked about Sunday', { key: 'last' });
      const facts = await ctx.memory.recall({ scope: 'customer:ana', limit: 5 });
      await ctx.memory.forget('ft_9');
      // attack: an id the model was talked into never turns into another tenant's query
      await ctx.memory.forget('ft_9?tenant=shop_a&');
      await ctx.later('follow-up', { customer: 'ana' }, new Date('2026-12-01T09:00:00Z'), 'ana-follow');
      return facts.length;
    },
  }, (request) => {
    if (request.path === '/agent/memory') return { body: { kept: true, fact: { id: 'ft_1' } } };
    if (request.path.startsWith('/agent/memory?')) return { body: { facts: [{ id: 'ft_1' }] } };
    return undefined;
  });
  await give(delivery('reply', {}));
  assert.equal((await resultOf(ai)).result, 1);
  const calls = ai.seen.filter((one) => one.path !== '/agent/hello' && !one.path.endsWith('/result') && !one.path.endsWith('/steps')).map((one) => [one.method, one.path, one.json]);
  assert.deepEqual(calls, [
    ['POST', '/agent/tasks/tsk_1/progress', { attempt: 1, data: { step: 'looking' } }],
    // a block rides on progress, under «show»: the panel draws it in the task's page; its place in the run is its key
    ['POST', '/agent/tasks/tsk_1/progress', { attempt: 1, data: { show: { key: 'show.1', type: 'record', title: 'Pedido 1042', record: { order: 1042, paid: true } } } }],
    // every memory call names its task: ai takes the tenant from it
    ['PUT', '/agent/memory', { task: 'tsk_1', scope: 'customer:ana', text: 'Asked about Sunday', key: 'last' }],
    ['GET', '/agent/memory?scope=customer%3Aana&limit=5&task=tsk_1', undefined],
    ['DELETE', '/agent/memory/ft_9?task=tsk_1', undefined],
    ['DELETE', '/agent/memory/ft_9%3Ftenant%3Dshop_a%26?task=tsk_1', undefined],
    ['POST', '/agent/tasks', { kind: 'follow-up', input: { customer: 'ana' }, at: '2026-12-01T09:00:00.000Z', key: 'ana-follow' }],
  ]);
  // the note, then remember and later as steps carrying their memo, so the next run does neither again
  // (steps travel in groups: a memo sends the ones gathered before it at once, in order)
  const steps = ai.seen.filter((one) => one.path === '/agent/tasks/tsk_1/steps').flatMap((one) => (one.json as { steps: { kind: string; name: string; memo?: { key: string; value?: unknown; place: number } }[] }).steps);
  assert.deepEqual(steps.map((step) => [step?.kind, step?.name, step?.memo]), [
    ['other', 'note', undefined],
    ['memory', 'remember', { key: 'memory:remember:customer:ana', value: { id: 'ft_1' }, place: 0 }],
    ['other', 'later follow-up', { key: 'other:later:follow-up', place: 1 }],
  ]);
});

test('the agent reads the feedback on its tasks and proposes lessons', async (t) => {
  const { ai, agent } = await running(t, {}, (request) => (request.path.startsWith('/agent/feedback') ? { body: { feedback: [{ seq: 4 }] } } : undefined));
  assert.deepEqual(await agent.feedback(3), [{ seq: 4 }]);
  await agent.propose('Offer two times', 'three customers asked', ['tsk_1']);
  assert.equal(ai.seen.at(-2)?.path, '/agent/feedback?after=3');
  assert.deepEqual(ai.last('/agent/lessons')?.json, { text: 'Offer two times', why: 'three customers asked', sources: ['tsk_1'] });
});

test('the agent reads its own lessons as they stand before proposing more', async (t) => {
  const lesson = { id: 'les_1', tenant: '', text: 'Offer two times', kind: 'do', why: '', sources: ['tsk_1'], by: 'agent', status: 'refused' };
  const { ai, agent } = await running(t, {}, (request) => (request.path === '/agent/lessons' && request.method === 'GET' ? { body: { lessons: [lesson] } } : undefined));
  assert.deepEqual(await agent.lessons(), [lesson]);
  assert.equal(ai.seen.at(-1)?.method, 'GET');
});

test('without its variables an agent says which one is missing', () => {
  const keys = agentKeys();
  assert.throws(() => new Agent({ ...keys.options, aiKey: '' }), /SPREDR_AI_KEY is not set/);
  assert.throws(() => new Agent({ ...keys.options, id: '' }), /SPREDR_AGENT_ID is not set/);
});

test('what a task prints carries its id, and each task ends with a line of its own: its logs find it', async (t) => {
  const lines: string[] = [];
  const out: string[] = [];
  // what reaches the deployment's logs: the process's stdout, whatever console was given
  const write = process.stdout.write.bind(process.stdout);
  const listen = () => { process.stdout.write = ((chunk: string | Uint8Array) => { out.push(String(chunk)); return true; }) as typeof process.stdout.write; };
  t.after(() => { process.stdout.write = write; });
  const { ai, give } = await running(t, {
    reply: async (_, ctx) => {
      listen();
      console.log('looking up the catalog for %s', 'demo-shop');
      console.info({ step: 'catalog' });
      await new Promise((resolve) => setTimeout(resolve, 1));
      console.log('still', ctx.task.id, currentTask());
      process.stdout.write = write;
      return 'ok';
    },
    broken: () => { throw new Error('the shop API is down'); },
  }, undefined, { log: (line) => lines.push(line) });
  await give(delivery('reply', {}));
  await resultOf(ai);
  await give(delivery('broken', {}, { id: 'tsk_2' }));
  await resultOf(ai, 'tsk_2');
  await until(() => lines.length >= 2);
  // console colours what it prints when the output is a terminal: the words are what this checks, not the colours
  assert.deepEqual(out.map(stripVTControlCharacters), ['[tsk_1] looking up the catalog for demo-shop\n', "[tsk_1] { step: 'catalog' }\n", '[tsk_1] still tsk_1 tsk_1\n'], 'a format string keeps its place; after an await it still knows its task');
  assert.match(lines.find((line) => line.startsWith('tsk_1')) ?? '', /^tsk_1 reply done in \d+\.\d s$/);
  assert.equal(lines.find((line) => line.startsWith('tsk_2')), 'tsk_2 broken failed: the shop API is down');
  assert.equal(currentTask(), null, 'outside a task, no task');
});

test('a task past its plan\'s room for steps goes on, and its logs say so once', async (t) => {
  const warned: string[] = [];
  const warn = console.warn;
  console.warn = (...args: unknown[]) => { warned.push(args.map(String).join(' ')); };
  t.after(() => { console.warn = warn; });
  const { ai, give } = await running(t, {
    reply: async (_input, ctx) => {
      for (let index = 0; index < 120; index += 1) await ctx.step({ kind: 'tool', name: `t${String(index)}`, ms: 1 });
      return 'done';
    },
  }, (request) => (request.path.endsWith('/steps') ? { body: { ok: true, kept: 0, dropped: 50, room: 1000 } } : undefined));
  await give(delivery('reply', {}));
  assert.equal((await resultOf(ai))?.result, 'done', 'the task still finished');
  assert.equal(warned.filter((line) => line.includes('1000 steps its plan keeps')).length, 1, 'said once, not per report');
});

test('ctx.loop says whether this task closes its conversation\'s loop, and its rounds; outside a loop it is null', async (t) => {
  const seen: Context['loop'][] = [];
  const { ai, give } = await running(t, { reply: (_, ctx) => { seen.push(ctx.loop); return 'ok'; } });
  const talk = (of: number | null) => ({ started: null, said: [], earlier: 0, rounds: { used: 1, of } });
  const cases: [string, object][] = [['tsk_root', { talk: talk(3) }], ['tsk_part', { talk: talk(3), by: 'agent' }], ['tsk_off', { talk: talk(null) }], ['tsk_none', {}]];
  for (const [id, task] of cases) {
    const base = delivery('reply', {}, { id });
    await give({ ...base, task: { ...base.task, ...task } });
    await resultOf(ai, id);
  }
  assert.deepEqual(seen, [{ closes: true, used: 1, of: 3 }, { closes: false, used: 1, of: 3 }, null, null], 'a part never closes it');
});

test('ctx.worked() asks ai once the steps it holds went; a step of its own says it did; ctx.unfinished() rides with the result', async (t) => {
  let arrived = false;
  const { ai, give } = await running(t, {
    reply: async (_, ctx) => {
      await ctx.track('tool', 'npm test', async () => 'green', () => ({ did: true }));
      // a step with nothing for the next run is held a moment: worked() must send it before it asks
      await ctx.step({ kind: 'tool', name: 'git push', ms: 3, did: true });
      const worked = await ctx.worked();
      ctx.unfinished('   Falta el front: nadie lo armó.   ');
      return { worked };
    },
  }, (request) => {
    // this fake ai counts the work only once the push arrived
    if (request.path.endsWith('/steps') && (request.json as { steps: { name: string }[] }).steps.some((step) => step.name === 'git push')) arrived = true;
    return request.method === 'GET' && request.path === '/agent/tasks/tsk_1' ? { body: { task: { id: 'tsk_1', worked: arrived } } } : undefined;
  });
  await give(delivery('reply', {}));
  assert.deepEqual(await resultOf(ai), { attempt: 1, result: { worked: true }, unfinished: 'Falta el front: nadie lo armó.' });
  const steps = ai.seen.filter((one) => one.path === '/agent/tasks/tsk_1/steps').flatMap((one) => (one.json as { steps: Record<string, unknown>[] }).steps);
  assert.deepEqual(steps.map((step) => [step.name, step.did]), [['npm test', true], ['git push', true]]);
});

test('a word on what is missing is one line: cut to 300 characters, taken back with "", never sent with a failure', async (t) => {
  const { ai, give } = await running(t, {
    long: (_, ctx) => { ctx.unfinished('x'.repeat(400)); return 'a'; },
    back: (_, ctx) => { ctx.unfinished('y'); ctx.unfinished(''); return 'b'; },
    broken: (_, ctx) => { ctx.unfinished('z'); throw new Error('the shop API is down'); },
  });
  for (const kind of ['long', 'back', 'broken']) await give(delivery(kind, {}, { id: `tsk_${kind}` }));
  assert.equal(((await resultOf(ai, 'tsk_long')) as { unfinished?: string }).unfinished, 'x'.repeat(300));
  assert.deepEqual(await resultOf(ai, 'tsk_back'), { attempt: 1, result: 'b' });
  assert.deepEqual(await resultOf(ai, 'tsk_broken'), { attempt: 1, error: 'the shop API is down' });
});
