// ctx.sandbox() (decision 0030): opened through ai with the task and a key the same across runs, then talked to straight
// at its machine, every request signed over its whole path (the sandbox's id in it) with the attempt it comes from;
// every call a step that says where and what; and a refusal or a sandbox gone said as its own error, with its code.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, verify } from 'node:crypto';
import { NotFoundError, SpredrError } from '../src/errors.ts';
import { openSandbox, SandboxStopped, SandboxUnavailable, secret, username, type SandboxDeps } from '../src/sandbox.ts';
import type { Step } from '../src/types.ts';

const ID = 'sbx_aaaaaaaaaaaaaaaaaaaa';
const pair = generateKeyPairSync('ed25519');

function world(options: { refuse?: SpredrError; boxAnswers?: (path: string) => Response; waiting?: string } = {}) {
  const asked: { method: string; path: string; body: unknown }[] = [];
  const steps: Step[] = [];
  const requests: { url: string; method: string; headers: Record<string, string>; body: string }[] = [];
  const deps: SandboxDeps = {
    client: {
      async call<T>(method: string, path: string, body?: unknown): Promise<T> {
        asked.push({ method, path, body });
        if (options.refuse) throw options.refuse;
        const answer: unknown = method !== 'POST' ? null
          : options.waiting ? { sandbox: { id: ID, state: 'placing', kind: 'code', url: '', waiting: options.waiting } }
          : { sandbox: { id: ID, state: 'ready', kind: 'code', url: `https://box-1.box.spredr.test/${ID}` } };
        return answer as T;
      },
    },
    taskPath: '/agent/tasks/task_1',
    attempt: 2,
    openWaitMs: 30,
    signer: { from: 'ag_support', key: pair.privateKey },
    report: async (step) => { steps.push(step); },
    fetch: async (input, init) => {
      const url = String(input);
      const headers = Object.fromEntries(Object.entries(init?.headers ?? {}).map(([name, value]) => [name, String(value)]));
      const body = typeof init?.body === 'string' ? init.body : init?.body ? Buffer.from(init.body as Uint8Array).toString('utf8') : '';
      requests.push({ url, method: init?.method ?? 'GET', headers, body });
      const path = new URL(url).pathname;
      if (options.boxAnswers) return options.boxAnswers(path);
      if (path.endsWith('/exec')) return new Response(JSON.stringify({ exitCode: 0, stdout: 'ok\n', stderr: '', ms: 12, timedOut: false }));
      if (path.endsWith('/files') && init?.method === 'GET') return new Response('hola');
      return new Response(JSON.stringify({ path: '/work/x', bytes: 4 }));
    },
  };
  return { deps, asked, steps, requests };
}

const signedOver = (request: { method: string; headers: Record<string, string>; body: string }, path: string): boolean => {
  const text = [request.method, path, request.headers['x-spredr-time'], request.headers['x-spredr-nonce'], createHash('sha256').update(request.body).digest('hex')].join('\n');
  return verify(null, Buffer.from(text), pair.publicKey, Buffer.from(request.headers['x-spredr-signature'] ?? '', 'base64'));
};

test('it opens through ai with the task\'s key for it, then signs every request over the sandbox\'s own path', async () => {
  const { deps, asked, requests } = world();
  const box = await openSandbox(deps, { kind: 'code', purpose: 'Run the tests' }, '1');
  assert.deepEqual(asked[0], { method: 'POST', path: '/agent/tasks/task_1/sandboxes', body: { key: '1', kind: 'code', purpose: 'Run the tests' } });
  const run = await box.exec('npm test', { cwd: 'app' });
  assert.deepEqual([run.exitCode, run.stdout], [0, 'ok\n']);
  const sent = requests[0];
  assert.ok(sent);
  assert.equal(sent.url, `https://box-1.box.spredr.test/${ID}/exec`);
  assert.ok(signedOver(sent, `/${ID}/exec`), 'signed over its id and the door');
  assert.equal(sent.headers['x-spredr-from'], 'ag_support');
  assert.equal(sent.headers['x-spredr-attempt'], '2', 'the attempt it comes from');
  assert.equal(sent.headers['x-spredr-task'], 'task_1', 'and its task: a session\'s box hears only the task that holds it now');
  assert.deepEqual(JSON.parse(sent.body), { command: 'npm test', cwd: 'app', timeoutSeconds: 60 });
});

test('every call is a step of the task: what it did there, and whether it went well', async () => {
  const { deps, steps } = world({ boxAnswers: (path) => (path.endsWith('/exec') ? new Response(JSON.stringify({ exitCode: 1, stdout: '', stderr: 'FAIL src/a.test.ts', ms: 900, timedOut: false })) : new Response('hola')) });
  const box = await openSandbox(deps, { kind: 'code' }, '1');
  await box.exec('npm test', { title: 'Corre las pruebas' });
  await box.readText('out/report.md');
  assert.deepEqual(steps.map((step) => [step.name, step.ok, step.sandbox]), [
    ['Opens a computer', true, { id: ID, action: 'open' }],
    ['Corre las pruebas', false, { id: ID, action: 'exec' }],
    ['out/report.md', true, { id: ID, action: 'read' }],
  ]);
  assert.match(steps[1]?.detail ?? '', /exit 1: FAIL/);
});

test('a refusal comes as SandboxUnavailable with its code: from ready() and from the first call, said once as a failed step', async () => {
  const { deps, steps, requests } = world({ refuse: new SpredrError(402, 'Today\'s sandbox time is spent', 'trc_1', 'X05') });
  const box = openSandbox(deps, { kind: 'data' }, '1');
  const refused = (error: unknown) => error instanceof SandboxUnavailable && error.code === 'X05' && error.status === 402;
  await assert.rejects(box.ready(), refused);
  await assert.rejects(box.exec('ls'), refused);
  assert.equal(requests.length, 0, 'nothing reached a machine');
  assert.deepEqual(steps.map((step) => [step.name, step.ok]), [['Opens a computer', false]]);
  await box.close();
});

test('no machine took it in time: it is closed, and its error says on whose side and what it waited on (X09), never only «did not start»', async () => {
  const waiting = 'The last machine spredr started did not start: its install stopped while securing itself (step 4 of 5). spredr starts another one in a moment.';
  const { deps, asked, steps } = world({ waiting });
  const box = openSandbox(deps, { kind: 'code' }, '1');
  await assert.rejects(box.ready(), (error: unknown) => error instanceof SandboxUnavailable && error.code === 'X09' && error.message === `The sandbox did not start: no machine of spredr's took it in time. ${waiting}`);
  assert.deepEqual(asked.at(-1), { method: 'DELETE', path: `/agent/tasks/task_1/sandboxes/${ID}`, body: undefined }, '10 Dec 2026: it lived on as «Done» until its task ended');
  assert.deepEqual(steps.map((step) => [step.name, step.ok]), [['Opens a computer', false]]);
  assert.match(steps[0]?.detail ?? '', /securing itself/, 'the session\'s step says it too');
});

test('it comes back at once: the open goes on while the agent does, and the first call waits for it', async () => {
  const { deps, requests } = world();
  let answer: () => void = () => undefined;
  const held = new Promise<void>((done) => { answer = done; });
  const call = deps.client.call.bind(deps.client);
  deps.client = { async call<T>(...args: Parameters<typeof call>): Promise<T> { await held; return call<T>(...args); } };
  const box = openSandbox(deps, { kind: 'code' }, '1');
  assert.equal(box.id, '', 'no id before spredr answered');
  const run = box.exec('echo ok');
  await new Promise((done) => setTimeout(done, 20));
  assert.equal(requests.length, 0, 'the call waits for its sandbox');
  answer();
  assert.equal((await run).exitCode, 0);
  assert.equal(box.id, ID);
});

test('a sandbox gone (its time ran out, stopped) comes as SandboxStopped, and is a failed step', async () => {
  const { deps, steps } = world({ boxAnswers: () => new Response('No service answers on this address.\n', { status: 404 }) });
  const box = await openSandbox(deps, { kind: 'code' }, '1');
  await assert.rejects(box.exec('ls'), SandboxStopped);
  assert.equal(steps.at(-1)?.ok, false);
  await assert.rejects(box.readText('src/game.mjs', { optional: true }), SandboxStopped);
  assert.equal(steps.at(-1)?.ok, false, 'a sandbox gone is a failure, whatever was asked of it');
});

test('a refusal of the sandbox\'s own (a file it does not have) is not «gone»: it is there and says why', async () => {
  const { deps, steps } = world({ boxAnswers: () => Response.json({ error: 'no file at src/game.mjs' }, { status: 404 }) });
  const box = await openSandbox(deps, { kind: 'code' }, '1');
  const refused = await box.readText('src/game.mjs').then(() => null, (error: unknown) => error);
  assert.ok(refused instanceof NotFoundError && !(refused instanceof SandboxStopped), 'a file not found, never a sandbox gone');
  assert.match(String(refused), /said: no file at src\/game\.mjs/);
  assert.equal(steps.at(-1)?.ok, false);
  // one that may not be there still throws, and its step did not fail
  await assert.rejects(box.readText('src/game.mjs', { optional: true }), NotFoundError);
  assert.deepEqual([steps.at(-1)?.ok, steps.at(-1)?.detail], [true, '']);
  // a proxy's page while it does not answer is still gone
  const down = world({ boxAnswers: () => new Response('<html>502 Bad Gateway</html>', { status: 502 }) });
  await assert.rejects((await openSandbox(down.deps, { kind: 'code' }, '1')).exec('ls'), SandboxStopped);
});

test('the proxy giving up on a slow sandbox (524) says so in words: it is there, and what it ran may still run', async () => {
  const cloudflare = '<!DOCTYPE html>\n<html><head><title>spredr.cloud | 524: A timeout occurred</title></head><body>…</body></html>';
  const slow = world({ boxAnswers: () => new Response(cloudflare, { status: 524 }) });
  const failed = await (await openSandbox(slow.deps, { kind: 'project' }, '1')).exec('npm run dev').then(() => null, (error: unknown) => error);
  assert.ok(failed instanceof SpredrError && !(failed instanceof SandboxStopped), 'slow, never gone');
  assert.match(String(failed), /took longer than its front door waits \(100 s\)/);
  assert.doesNotMatch(String(failed), /DOCTYPE|<html/);
  assert.equal(slow.steps.at(-1)?.ok, false);
  // another proxy page is said by its title, never its HTML
  const other = world({ boxAnswers: () => new Response(cloudflare.replace(/524: A timeout occurred/, '520: Web server is returning an unknown error'), { status: 520 }) });
  const said = await (await openSandbox(other.deps, { kind: 'code' }, '1')).exec('ls').then(() => null, (error: unknown) => error);
  assert.match(String(said), /said 520: spredr\.cloud \| 520: Web server is returning an unknown error$/);
});

test('closing it goes through ai; one already gone closes quietly', async () => {
  const { deps, asked } = world();
  const box = await openSandbox(deps, { kind: 'code' }, '1');
  await box.close();
  assert.deepEqual(asked.at(-1), { method: 'DELETE', path: `/agent/tasks/task_1/sandboxes/${ID}`, body: undefined });
});

test('a look hands back what the page shows as a picture for a model; a sandbox that does not send one says null', async () => {
  let sends = true;
  const { deps } = world({ boxAnswers: (path) => (path.endsWith('/browser')
    ? new Response(JSON.stringify({ ok: true, page: 'https://spredr.cloud/', pageTitle: 'spredr', frame: 7, name: '', text: '', error: '', ...(sends ? { picture: '/9j/4AAQ' } : {}) }))
    : new Response('{}')) });
  const web = (await openSandbox(deps, { kind: 'project' }, '1')).browser();
  assert.deepEqual(await web.look(), { page: 'https://spredr.cloud/', title: 'spredr', step: 7, image: { mediaType: 'image/jpeg', data: '/9j/4AAQ' } });
  sends = false;
  assert.equal((await web.look()).image, null);
});

test('a Browser sandbox\'s Chrome: each action a signed step named by what it did, one that changes the page says it did, and one that cannot be done throws', async () => {
  const said: unknown[] = [];
  const { deps, steps } = world({ boxAnswers: (path) => {
    if (!path.endsWith('/browser')) return new Response('{}');
    return new Response(JSON.stringify(said.length === 4
      ? { ok: false, page: 'file:///work/portal.html', pageTitle: 'Portal', frame: 3, name: '', text: '', error: 'nothing on the page matches «Salir»' }
      : { ok: true, page: 'file:///work/portal.html', pageTitle: 'Portal', frame: said.length, name: 'Entrar', text: 'Hola', error: '' }));
  } });
  deps.fetch = ((inner) => async (input, init) => { if (String(input).endsWith('/browser')) said.push(JSON.parse(String(init?.body))); return inner(input, init); })(deps.fetch ?? fetch);
  const box = await openSandbox(deps, { kind: 'browser' }, '1');
  const web = box.browser();
  assert.deepEqual(await web.goto('file:///work/portal.html'), { page: 'file:///work/portal.html', title: 'Portal', step: 1 });
  await web.type({ selector: '#email' }, 'laura@example.com', { title: 'Escribe el correo' });
  await web.click('Entrar');
  await assert.rejects(web.click('Salir'), /nothing on the page matches/);
  await web.look();
  await web.text();
  assert.deepEqual(said, [
    { action: 'goto', url: 'file:///work/portal.html', title: 'Opens file:///work/portal.html' },
    { action: 'type', text: 'laura@example.com', selector: '#email', title: 'Escribe el correo' },
    { action: 'click', label: 'Entrar', title: 'Clicks «Entrar»' },
    { action: 'click', label: 'Salir', title: 'Clicks «Salir»' },
    { action: 'look', title: 'Looks at the page' },
    { action: 'text', title: 'Reads the page' },
  ]);
  // what changes the page is work for its task; a look, a read, or a click that found nothing is not
  assert.deepEqual(steps.map((step) => [step.name, step.ok, step.sandbox?.action, step.did === true]), [
    ['Opens a computer', true, 'open', false], ['Opens file:///work/portal.html', true, 'browser', true], ['Escribe el correo', true, 'browser', true], ['Clicks «Entrar»', true, 'browser', true], ['Clicks «Salir»', false, 'browser', false],
    ['Looks at the page', true, 'browser', false], ['Reads the page', true, 'browser', false],
  ]);
  const code = await openSandbox(deps, { kind: 'code' }, '2');
  assert.throws(() => code.browser(), /open one with kind 'browser'/);
});

test('secret() and username(): the browser is told which site\'s saved login to type, never the login, and the step says so', async () => {
  const said: unknown[] = [];
  const { deps, steps } = world({ boxAnswers: () => new Response(JSON.stringify({ ok: true, page: 'https://portal.acme.test/login', pageTitle: 'Acme', frame: 1, name: 'Contraseña', text: '', error: '' })) });
  deps.fetch = ((inner) => async (input, init) => { if (String(input).endsWith('/browser')) said.push(JSON.parse(String(init?.body))); return inner(input, init); })(deps.fetch ?? fetch);
  const box = await openSandbox(deps, { kind: 'browser' }, '1');
  await box.browser().type({ selector: '#user' }, username('portal.acme.test'));
  await box.browser().type({ selector: '#password' }, secret('portal.acme.test'));
  assert.deepEqual(said, [
    { action: 'type', username: 'portal.acme.test', selector: '#user', title: 'Types the saved username of portal.acme.test' },
    { action: 'type', secret: 'portal.acme.test', selector: '#password', title: 'Types the saved password of portal.acme.test' },
  ]);
  assert.equal(steps.at(-1)?.name, 'Types the saved password of portal.acme.test');
});
