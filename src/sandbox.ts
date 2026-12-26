// A task's sandbox (ctx.sandbox): a short-lived machine for this task, to run commands and read and write files in it.
// spredr opens it on a machine of its own (never beside anyone's agents), closed to the network for now, with no keys
// of yours inside, and ends it when the task ends, when its time is up, or when it sits idle.
//
//   const box = await ctx.sandbox({ kind: 'code', purpose: 'Run the tests' });   // at once: it starts while you go on
//   const run = await box.exec('npm test', { cwd: 'app' });       // { exitCode, stdout, stderr, ms, timedOut }
//   await box.write('data.csv', csv);
//   const report = await box.readText('out/report.md');
//   await box.close();                                              // or it closes with the task
//
// A Browser sandbox (kind: 'browser') drives its own Chrome: the person in the panel watches it live and every step
// is kept as a picture with where the pointer was.
//
//   const web = box.browser();
//   await web.goto('file:///work/portal.html');
//   await web.type({ selector: '#email' }, 'laura@example.com');
//   await web.click('Entrar');                                      // by the words it shows, or { selector }
//   await web.type({ selector: '#user' }, username('acme.com'));     // saved in spredr for that site, with its
//   await web.type({ selector: '#password' }, secret('acme.com'));   // password: typed for you, never seen by your code,
//                                                                   // and only into that site's pages
//   const page = await web.text();
//
// A project box (kind: 'project') has a Chrome too, on its own localhost: the app it runs, seen as a person sees it.
//
//   await box.exec('npm run dev > /tmp/dev.log 2>&1 &');
//   await box.browser().goto('http://localhost:5173');
//
// Every call is a step of the task, with what it did: the panel shows it in the sandbox's own page. The same call in a
// task that runs again (after a question, a retry) gives the same sandbox while it lives: its key is how many came
// before in this task, unless you name it. Talking to it goes straight to its machine, signed with your agent's key:
// nobody but your agent can use it.

import type { KeyObject } from 'node:crypto';
import { NotFoundError, SpredrError } from './errors.ts';
import type { Client } from './http.ts';
import { signedHeaders } from './sign.ts';
import type { Step } from './types.ts';

export type SandboxKind = 'data' | 'code' | 'browser' | 'project';

export interface SandboxOptions {
  /** data: files and tables, never any network. code: run and test code. browser: a headless Chrome. project: a
   *  company's project as on a laptop, with Docker for the database its docker-compose.yml describes (a machine of its
   *  own; its variables, saved in the agent's settings, wait in /work/.spredr/env). */
  kind: SandboxKind;
  /** The kind to open instead when `kind` is off for this agent or its plan: `{ kind: 'project', fallback: 'code' }`
   *  opens a project box where its owner turned them on, and a code box everywhere else, with no refusal to handle. */
  fallback?: SandboxKind;
  /** small, medium or large; your agent's settings in spredr otherwise. Never past what its plan allows. */
  size?: 'small' | 'medium' | 'large';
  /** The most minutes it may live; your agent's settings otherwise, never past the plan's. */
  minutes?: number;
  /** What it is for, in words: what the panel lists it as. The task's title otherwise. */
  purpose?: string;
  /** Your name for it, so the same call gives the same sandbox; how many came before in this task otherwise. */
  key?: string;
}

export interface ExecResult { exitCode: number; stdout: string; stderr: string; ms: number; timedOut: boolean }

/** What to act on in the page: the words it shows («Entrar»), or a CSS selector. */
export type BrowserTarget = string | { selector: string } | { label: string };
/** Where the browser is after a step, and the step's number in the recording. */
export interface BrowserPage { page: string; title: string; step: number | null }
/** A look: where the browser is, and what it shows as a picture to hand a model (a JPEG, base64); null from a sandbox
 *  that does not send it yet. */
export interface BrowserLook extends BrowserPage { image: { mediaType: 'image/jpeg'; data: string } | null }
export type BrowserKey = 'Enter' | 'Tab' | 'Escape' | 'Backspace' | 'ArrowDown' | 'ArrowUp';

/** A site's password saved in spredr (the agent's Sandbox settings, on that site of its list), or the username saved
 *  with it. The browser types it only into a page of that site; it never reaches your code, and spredr wipes both from
 *  anything the browser says back. */
export type SavedSecret = { readonly secret: string } | { readonly username: string };
export const secret = (site: string): SavedSecret => ({ secret: site });
export const username = (site: string): SavedSecret => ({ username: site });

/** A Browser sandbox's Chrome. Each call is a step of the task (named by `title`, or by what it did) and a picture in
 *  the sandbox's recording; one that cannot be done (nothing matches what to click) throws, its step marked failed. */
export interface SandboxBrowser {
  goto(url: string, options?: { title?: string }): Promise<BrowserPage>;
  click(target: BrowserTarget, options?: { title?: string }): Promise<BrowserPage>;
  /** Types into `target` (clicked first), or where the focus is when there is none. */
  type(target: BrowserTarget | null, text: string | SavedSecret, options?: { title?: string }): Promise<BrowserPage>;
  press(key: BrowserKey, options?: { title?: string }): Promise<BrowserPage>;
  /** The page's text, or one part of it (a CSS selector). */
  text(selector?: string, options?: { title?: string }): Promise<string>;
  /** A picture of the page as it is, kept as a step, and back to you to see it: what it looks like, not only its text. */
  look(title?: string): Promise<BrowserLook>;
}

export interface Sandbox {
  /** Its id, once spredr answered the open ('' until then: `await box.ready()` to be sure). */
  readonly id: string;
  /** The kind asked for: with a fallback the one opened is either (a project box has `docker`; a code box does not). */
  readonly kind: SandboxKind;
  /** Runs a command in bash, in /work (in spredr local, the folder of yours the box opened), or `cwd` under it, at most
   *  `timeoutSeconds` (60 by default, 600 at most). */
  exec(command: string, options?: { cwd?: string; env?: Record<string, string>; timeoutSeconds?: number; title?: string }): Promise<ExecResult>;
  write(path: string, data: string | Uint8Array, options?: { title?: string }): Promise<void>;
  /** `optional`: the file may not be there. It still throws NotFoundError, and its step does not count as failed. */
  read(path: string, options?: { title?: string; optional?: boolean }): Promise<Uint8Array>;
  readText(path: string, options?: { title?: string; optional?: boolean }): Promise<string>;
  /** Waits until it answers. Never needed: the first call waits for it. It throws what the open could not do
   *  (SandboxUnavailable: its sandbox time spent, too many open, a kind turned off, no room). */
  ready(): Promise<void>;
  /** Its Chrome: a Browser sandbox's, or a project box's, which opens the box's own app (`goto('http://localhost:5173')`)
   *  and starts on its first step. A code box has none. */
  browser(): SandboxBrowser;
  /** Ends it now (otherwise it ends with the task, at its time, or when idle). */
  close(): Promise<void>;
}

/** It could not be opened: today's or this month's sandbox time is spent, or the account is closed for the reason
 *  its message gives (X05), as many open as the plan allows (X07), a kind that is off (X08), no room right now (X06, try
 *  again in a moment), or no machine of spredr's took it in time (X09: on spredr's side, never the task's; its message
 *  says what it waited on). `code` says which. */
export class SandboxUnavailable extends SpredrError {}
/** It is gone: its time ran out, it sat idle, its owner stopped it, or its machine went away. Open another. */
export class SandboxStopped extends SpredrError {}

/** `waiting`: while no machine has taken it, what it waits on in spredr's words (a machine starting, and its step). */
interface Opened { sandbox: { id: string; state: string; kind: string; url: string; waiting?: string } }
/** Where an open sandbox answers. */
interface Where { id: string; url: string }

/** Set by a tool on a command of its own, which no person would type: a look at the box. The box's console leaves it out,
 *  and its step says it was a look, so it is never taken for work its agent did. */
const QUIET_ENV = 'SPREDR_QUIET';
/** A line that never says why something failed: what npm prints whatever ran under it, where in the code it went through,
 *  the runner's sums and what did pass. */
const NOISE = /^\s*(?:npm (?:notice|fund|warn)\b|node:internal\/|Node\.js v\d|ℹ |✔ |\^+\s*$|$)|^\s+at\s/;
/** One that says it: an error by its name, a test that failed, a compiler's or git's own word. */
const TELLS = /^\s*(?:\[?[\w.]*(?:Error|Exception)(?=:| \[| in |$)|[✖✗×]|not ok\b|FAIL(?:ED)?\b|E {2,}|error\b|fatal:)|: error\b/;
const COLOURS = /\u001b\[[\d;]*m/g;
/** How much of what it printed a failed command's step keeps. */
const WHY_MOST = 240;
/** Why a command failed, for its step: from the first line that says it, on its stderr or else its stdout, where most test
 *  runners do; with none, the end of what it printed. A person read «at async ModuleLoader.executeModuleJob» in place of
 *  the error over it (25 Dec 2026). */
function whyOf(run: ExecResult): string {
  const said = [run.stderr, run.stdout].map((text) => text.replace(COLOURS, '').split('\n').filter((line) => !NOISE.test(line)).map((line) => line.trimEnd()));
  for (const lines of said) {
    const from = lines.findIndex((line) => TELLS.test(line));
    if (from >= 0) return `: ${lines.slice(from).join('\n').trim().slice(0, WHY_MOST)}`;
  }
  const last = said.map((lines) => lines.join('\n').trim()).find((text) => text !== '');
  return last === undefined ? '' : `: ${last.slice(-WHY_MOST)}`;
}

const QUOTED = /'[^']*'|"(?:\\.|[^"\\])*"/g;
const SEARCHES = /^(?:git\s+)?(?:[ef]?grep|rg)\b/;
/** A search that found nothing ends with 1 and prints nothing: it went well, and said that there is none (25 Dec 2026: a
 *  person read «Falló, exit 1» in red over a grep of an agent that was only looking). */
const foundNothing = (command: string, run: ExecResult): boolean =>
  run.exitCode === 1 && !run.timedOut && run.stdout.trim() === '' && run.stderr.trim() === ''
  && SEARCHES.test((command.replace(QUOTED, "''").split(/\|\||&&|[|;&\n]/).at(-1) ?? '').trim());

export interface SandboxDeps {
  client: Pick<Client, 'call'>;
  /** /agent/tasks/<id> */
  taskPath: string;
  attempt: number;
  signer: { from: string; key: KeyObject };
  report(step: Step): Promise<void>;
  /** A call stands waiting for the box to start (true), and it started or could not (false). */
  waits?(on: boolean): void;
  /** Milliseconds a call waits before it says so (TOLD_WAITS_MS). */
  waitsAfterMs?: number;
  fetch?: typeof fetch;
  /** Milliseconds a call to the sandbox may take beyond its command's own time. */
  slackMs?: number;
  /** Milliseconds an open keeps asking while it starts (OPEN_WAIT_MS). */
  openWaitMs?: number;
}

/** How long an open keeps asking for its sandbox (the same key: the same sandbox) while it starts: when no machine has
 *  room, spredr buys one (about three minutes) and places it there. Each ask is held at most ~30 s by spredr. */
const OPEN_WAIT_MS = 8 * 60_000;
/** How long a call waits for its box before whoever watches is told so: a warm one starts in less. */
const TOLD_WAITS_MS = 2_000;
/** Between two asks that came back at once, so a quick answer never turns into a tight loop. */
const OPEN_PAUSE_MS = 2_000;
const DEFAULT_EXEC_S = 60;
/** The task's id, from its path (/agent/tasks/<id>): a session's box hears only the task that holds it now. */
const taskOf = (taskPath: string): string => decodeURIComponent(taskPath.split('/').pop() ?? '');

const isOpened = (value: unknown): value is Opened =>
  typeof value === 'object' && value !== null && 'sandbox' in value && typeof value.sandbox === 'object' && value.sandbox !== null && 'id' in value.sandbox && typeof value.sandbox.id === 'string';

/** The step an open is: how long its computer took to answer. */
const OPEN_STEP = 'Opens a computer';

/** Opens (or finds again) a sandbox for the task, and gives it back at once: spredr starts it while your agent goes on
 *  (thinking, calling its model), and its first call waits for it. What the open could not do (its time spent, too many open)
 *  comes out of that first call, or of `ready()`. The opening is a step of its own: how long the computer took. */
export function openSandbox(deps: SandboxDeps, options: SandboxOptions, key: string): Sandbox {
  const asked = Date.now();
  const opening = askUntilPlaced(deps, options, key).then(async (box) => {
    await deps.report({ kind: 'tool', name: OPEN_STEP, ms: Date.now() - asked, ok: true, detail: `${options.kind}${options.size ? `, ${options.size}` : ''}`, sandbox: { id: box.id, action: 'open' } });
    return box;
  }, async (error: unknown) => {
    // it could not open: a failed step that says why (its time spent, too many open), before the call that needed it throws
    await deps.report({ kind: 'tool', name: OPEN_STEP, ms: Date.now() - asked, ok: false, detail: (error instanceof Error ? error.message : String(error)).slice(0, 300) });
    throw error;
  });
  // one opened and never used must not end the process with an unhandled rejection: its calls say what went wrong
  opening.catch(() => undefined);
  return sandboxAt(deps, opening, options.kind);
}


async function askUntilPlaced(deps: SandboxDeps, options: SandboxOptions, key: string): Promise<Where> {
  let opened: Opened | null = null;
  const deadline = Date.now() + (deps.openWaitMs ?? OPEN_WAIT_MS);
  for (let first = true; !opened?.sandbox.url && (first || Date.now() < deadline); first = false) {
    const asked = Date.now();
    try {
      const answer: unknown = await deps.client.call('POST', `${deps.taskPath}/sandboxes`, { key, kind: options.kind, ...(options.fallback ? { fallback: options.fallback } : {}), ...(options.size ? { size: options.size } : {}), ...(options.minutes ? { minutes: options.minutes } : {}), ...(options.purpose ? { purpose: options.purpose } : {}) });
      if (isOpened(answer)) opened = answer;
    } catch (error) {
      if (error instanceof SpredrError && error.code) throw new SandboxUnavailable(error.status, error.message, error.trace, error.code);
      throw error;
    }
    if (!opened?.sandbox.url && Date.now() - asked < OPEN_PAUSE_MS) await new Promise((done) => setTimeout(done, Math.min(OPEN_PAUSE_MS, Math.max(0, deadline - Date.now()))));
  }
  if (!opened?.sandbox.url) {
    const waiting = opened?.sandbox.waiting ?? '';
    // given up on: closed now, so it ends as never started (with what it waited on) instead of living on until the task
    // ends, and the session shows it at once
    if (opened) await deps.client.call('DELETE', `${deps.taskPath}/sandboxes/${encodeURIComponent(opened.sandbox.id)}`).catch(() => undefined);
    throw waiting
      ? new SandboxUnavailable(503, `The sandbox did not start: no machine of spredr's took it in time. ${waiting}`, '', 'X09')
      : new SandboxUnavailable(503, 'The sandbox did not start in time: try again in a moment.', '', 'X06');
  }
  return { id: opened.sandbox.id, url: opened.sandbox.url };
}

/** How long one browser step may take in the sandbox (a page that loads slowly, a pointer that glides). */
const BROWSER_MS = 60_000;
/** What a browser does that changes something, so its task worked: opening a page, clicking, typing, a key. Reading the
 *  page and looking at it never do. */
const BROWSER_DOING = new Set(['goto', 'click', 'type', 'press']);

type BrowserCall = (name: string, asked: Record<string, string>) => Promise<BrowserPage & { text: string; picture: string }>;

const targetOf = (target: BrowserTarget): { selector?: string; label?: string; said: string } =>
  typeof target === 'string' ? { label: target, said: target } : 'selector' in target ? { selector: target.selector, said: target.selector } : { label: target.label, said: target.label };

function browserOf(call: BrowserCall): SandboxBrowser {
  const page = async (name: string, asked: Record<string, string>): Promise<BrowserPage> => {
    const { page: at, title, step } = await call(name, asked);
    return { page: at, title, step };
  };
  const pick = (target: BrowserTarget): Record<string, string> => {
    const { said: _said, ...rest } = targetOf(target);
    return Object.fromEntries(Object.entries(rest).filter((entry): entry is [string, string] => typeof entry[1] === 'string'));
  };
  return {
    goto: (url, options = {}) => page(options.title ?? `Opens ${url}`, { action: 'goto', url }),
    click: (target, options = {}) => page(options.title ?? `Clicks «${targetOf(target).said}»`, { action: 'click', ...pick(target) }),
    type: (target, text, options = {}) => {
      const what: Record<string, string> = typeof text === 'string' ? { text } : 'secret' in text ? { secret: text.secret } : { username: text.username };
      const name = options.title ?? (typeof text === 'string' ? (target ? `Types in «${targetOf(target).said}»` : 'Types') : 'secret' in text ? `Types the saved password of ${text.secret}` : `Types the saved username of ${text.username}`);
      return page(name, { action: 'type', ...what, ...(target ? pick(target) : {}) });
    },
    press: (key, options = {}) => page(options.title ?? `Presses ${key}`, { action: 'press', key }),
    text: async (selector, options = {}) => (await call(options.title ?? 'Reads the page', { action: 'text', ...(selector ? { selector } : {}) })).text,
    look: async (title) => {
      const { page: at, title: pageTitle, step, picture } = await call(title ?? 'Looks at the page', { action: 'look' });
      return { page: at, title: pageTitle, step, image: picture ? { mediaType: 'image/jpeg', data: picture } : null };
    },
  };
}

/** What the proxy in front of the sandbox (Cloudflare) answers when the sandbox took longer than it waits: the sandbox is
 *  there, and what it ran may still be running (19 Dec 2026: a dev server not seen for 150 s came back as the proxy's
 *  whole HTML page, and its task ended on it). */
const PROXY_GAVE_UP = 524;
/** How long that proxy waits for the sandbox to answer. */
const PROXY_WAITS_S = 100;
const PAGE_TITLE = /<title>([^<]*)<\/title>/i;

/** What a page that is not the sandbox's says, in a line: its title, not its HTML. */
function proxyWords(text: string): string {
  return PAGE_TITLE.exec(text)?.[1]?.trim() || text;
}

/** The sandbox's own refusal, as it words every one ({ error }), or null when something else answered for it: the
 *  machine's «No service answers» once it is gone, or a proxy's page while it does not answer. */
function ownRefusal(text: string): string | null {
  try {
    const read: unknown = JSON.parse(text);
    if (typeof read !== 'object' || read === null || !('error' in read)) return null;
    return typeof read.error === 'string' ? read.error : null;
  } catch {
    return null;
  }
}

function sandboxAt(deps: SandboxDeps, opening: Promise<Where>, kind: SandboxKind): Sandbox {
  const fetcher = deps.fetch ?? globalThis.fetch;
  const slackMs = deps.slackMs ?? 15_000;
  let known: Where | null = null;
  const where = opening.then((at) => { known = at; return at; });
  where.catch(() => undefined);
  /** Where it answers, once it does. A call that has to wait for it says so (25 Dec 2026: «Corre cat README.md» for 98 s,
   *  while its box waited for memory). */
  async function there(): Promise<Where> {
    if (known) return known;
    let told = false;
    const soon = setTimeout(() => { told = true; deps.waits?.(true); }, deps.waitsAfterMs ?? TOLD_WAITS_MS);
    try {
      return await where;
    } finally {
      clearTimeout(soon);
      if (told) deps.waits?.(false);
    }
  }

  /** One signed request to the sandbox: the whole path is signed, its id in it, so it opens this sandbox and no other. */
  async function ask(method: 'GET' | 'POST' | 'PUT', rest: string, body: string | Uint8Array, timeoutMs: number): Promise<Response> {
    const { id, url } = await there();
    const base = url.replace(/\/+$/, '');
    const path = `${new URL(base).pathname}${rest}`;
    const headers = { ...signedHeaders(deps.signer.from, deps.signer.key, method, path, body), 'x-spredr-attempt': String(deps.attempt), 'x-spredr-task': taskOf(deps.taskPath), ...(method === 'POST' ? { 'content-type': 'application/json' } : {}) };
    let response: Response;
    try {
      response = await fetcher(`${base}${rest}`, { method, headers, ...(method === 'GET' ? {} : { body: typeof body === 'string' ? body : new Uint8Array(body) }), signal: AbortSignal.timeout(timeoutMs) });
    } catch (error) {
      throw new SandboxStopped(0, `The sandbox ${id} did not answer: it may have ended (${error instanceof Error ? error.message : String(error)}).`);
    }
    if (response.ok) return response;
    const text = await response.text().catch(() => '');
    // gone only when something else answers for it: a refusal of its own (a file it does not have, a door it has not)
    // says it is there (15 Dec 2026: a file not found read as «gone: open another», and the agent left a box that was fine)
    const own = ownRefusal(text);
    if (own === null && (response.status === 404 || response.status === 502 || response.status === 503)) throw new SandboxStopped(response.status, `The sandbox ${id} is gone: open another.`);
    if (own !== null && response.status === 404) throw new NotFoundError(404, `The sandbox ${id} said: ${own.slice(0, 300)}`);
    if (own === null && response.status === PROXY_GAVE_UP) throw new SpredrError(response.status, `The sandbox ${id} took longer than its front door waits (${String(PROXY_WAITS_S)} s): what it ran may still be running there. Start something that long in the background and check on it.`);
    throw new SpredrError(response.status, `The sandbox ${id} said ${String(response.status)}: ${(own ?? proxyWords(text)).slice(0, 300)}`);
  }

  /** Runs one call and says it as a step: what it did there, and how it went. `did`: it changes something there that
   *  ai cannot tell from its action alone (a browser's click, not its look): its task worked when it went well. */
  async function stepped<T>(action: string, name: string, work: () => Promise<T>, ok: (value: T) => boolean = () => true, detail: (value: T) => string = () => '', did = false, expected: (error: unknown) => boolean = () => false): Promise<T> {
    // an open that failed is said by its own step: the call only throws it
    const { id } = await there();
    const started = Date.now();
    try {
      const value = await work();
      await deps.report({ kind: 'tool', name: name.slice(0, 200), ms: Date.now() - started, ok: ok(value), ...(did ? { did: true } : {}), detail: detail(value).slice(0, 300), sandbox: { id, action } });
      return value;
    } catch (error) {
      await deps.report({ kind: 'tool', name: name.slice(0, 200), ms: Date.now() - started, ...(expected(error) ? { ok: true, detail: '' } : { ok: false, detail: (error instanceof Error ? error.message : String(error)).slice(0, 300) }), sandbox: { id, action } });
      throw error;
    }
  }

  return {
    get id() { return known?.id ?? ''; },
    kind,
    async ready() { await there(); },
    exec(command, options = {}) {
      const seconds = Math.min(600, Math.max(1, options.timeoutSeconds ?? DEFAULT_EXEC_S));
      return stepped(options.env?.[QUIET_ENV] ? 'look' : 'exec', options.title ?? command, async () => {
        const response = await ask('POST', '/exec', JSON.stringify({ command, ...(options.cwd ? { cwd: options.cwd } : {}), ...(options.env ? { env: options.env } : {}), timeoutSeconds: seconds }), seconds * 1000 + slackMs);
        const run: unknown = await response.json();
        const field = (name: string): unknown => (typeof run === 'object' && run !== null ? Object.entries(run).find(([key]) => key === name)?.[1] : undefined);
        return { exitCode: Number(field('exitCode') ?? 1), stdout: String(field('stdout') ?? ''), stderr: String(field('stderr') ?? ''), ms: Number(field('ms') ?? 0), timedOut: field('timedOut') === true };
      }, (run) => run.exitCode === 0 || foundNothing(command, run), (run) => (run.exitCode === 0 || foundNothing(command, run) ? '' : `exit ${String(run.exitCode)}${run.timedOut ? ' (timed out)' : ''}${whyOf(run)}`));
    },
    write(path, data, options = {}) {
      const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : data;
      return stepped('write', options.title ?? path, async () => { await ask('PUT', `/files?path=${encodeURIComponent(path)}`, bytes, slackMs * 2); }, () => true, () => `${String(bytes.length)} bytes`);
    },
    read(path, options = {}) {
      return stepped('read', options.title ?? path, async () => new Uint8Array(await (await ask('GET', `/files?path=${encodeURIComponent(path)}`, '', slackMs * 2)).arrayBuffer()), () => true, (bytes) => `${String(bytes.length)} bytes`, false, (error) => options.optional === true && error instanceof NotFoundError);
    },
    async readText(path, options = {}) {
      return new TextDecoder().decode(await this.read(path, options));
    },
    browser() {
      if (kind !== 'browser' && kind !== 'project') throw new SpredrError(400, `The sandbox ${known?.id ?? ''} is a ${kind} sandbox: open one with kind 'browser' (or 'project', to open its own app) to have a browser.`);
      return browserOf((name, asked) => stepped('browser', name, async () => {
        const answer: unknown = await (await ask('POST', '/browser', JSON.stringify({ ...asked, title: name }), BROWSER_MS + slackMs)).json();
        const field = (key: string): unknown => (typeof answer === 'object' && answer !== null ? Object.entries(answer).find(([one]) => one === key)?.[1] : undefined);
        if (field('ok') !== true) throw new SpredrError(422, String(field('error') ?? 'The browser could not do that.'));
        return { page: String(field('page') ?? ''), title: String(field('pageTitle') ?? ''), step: typeof field('frame') === 'number' ? Number(field('frame')) : null, text: String(field('text') ?? ''), picture: typeof field('picture') === 'string' ? String(field('picture')) : '' };
      }, undefined, undefined, BROWSER_DOING.has(asked.action ?? '')));
    },
    async close() {
      const { id } = await where.catch(() => ({ id: '' }));
      if (!id) return;
      await deps.client.call('DELETE', `${deps.taskPath}/sandboxes/${encodeURIComponent(id)}`).catch((error: unknown) => {
        if (!(error instanceof SpredrError && error.status === 404)) throw error;
      });
    },
  };
}
