// What a handler gets besides its input: the task, its lessons, and the way to ask, remember, report steps and schedule
// more work. Every call goes to ai signed as the agent, under the task's attempt.
//
// A task works for one tenant (ctx.tenant: a user, an account, a team, a business; "" when no one in particular). Its notes calls name the
// task, and ai takes the tenant from it: whatever the model is talked into, a task reaches its own tenant's notes and
// no other's. A task it schedules (ctx.later) is for the same tenant and thread.

import type { KeyObject } from 'node:crypto';
import { captureReporter, stepKey, type CaptureTarget } from './capture.ts';
import { openSandbox, type Sandbox, type SandboxOptions } from './sandbox.ts';
import type { Client } from './http.ts';
import { BadRequestError, ConflictError, NotFoundError, PartError, RateLimitError } from './errors.ts';
import { query } from './http.ts';
import { needsOf, needsQuestion, PERMISSION_ACTION } from './needs.ts';
import type { Answer, Block, ContextParts, Fact, Json, ModelAccess, ModelInUse, ModelProvider, ModelWire, Need, Precedent, SessionFile, Step, Task } from './types.ts';
import { usageOf } from './usage.ts';

/** Two JSON values with the same content, whatever the order of their keys. */
function sameJson(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const keys = Object.keys(a);
  if (keys.length !== Object.keys(b).length) return false;
  return keys.every((key) => Object.prototype.hasOwnProperty.call(b, key) && sameJson(Reflect.get(a, key), Reflect.get(b, key)));
}

/** The task before this one in its conversation (its thread): what was asked, how it ended, each step it took. */
export interface Before {
  id: string;
  kind: string;
  title: string;
  status: string;
  input: Json;
  result: Json;
  error: string;
  steps: { kind: string | null; name: string | null; ok: boolean | null; detail: string | null }[];
}

/** What a session's conversation said so far, for a task of it to read before it works: the message that started it,
 *  then what its agents asked each other and answered and what people replied there (the newest; `earlier` were cut),
 *  and its loop's rounds. */
export interface Talk {
  started: { by: string; text: string } | null;
  said: { at: string; by: string; to?: string; person?: boolean; status?: string; text: string }[];
  earlier: number;
  rounds: { used: number; of: number | null };
}

/** A conversation's loop, as the task in it sees it (ctx.loop). */
export interface Loop {
  /** This task closes it: the one somebody asked for, that answers last. A part never does. */
  closes: boolean;
  /** Its rounds: the parts handed on so far, and how many it may. */
  used: number;
  of: number;
}

export interface Delivery {
  /** Whom ai addressed it to, inside what it signs: an agent refuses one addressed to another. Absent from an older ai. */
  to?: { agent: string };
  task: {
    id: string; kind: string; input: Json; attempt: number; by: Task['by']; trial: boolean; judges: string | null; createdAt: string; tenant?: string; thread?: string | null;
    /** The language of whoever asked ("es", "en"; "" unknown): answer in it by default. */
    lang?: string;
    /** The task before it in its conversation, when there is one. */
    before?: Before;
    /** Its session's conversation, when it is a task of one (and of a loop, or something was handed on in it). */
    talk?: Talk;
    /** The name of the folder of a person's computer its session works in (spredr local): its sandbox opens there. null:
     *  a session there with none chosen yet, which ctx.need asks for (kind `folder`). */
    folder?: string | null;
  };
  /** The last answer only: what an ai from before the journal sends. */
  resume: (Answer & { pause: string; action: string; question?: string; data?: Json | null }) | null;
  /** Every answer the task's questions got, in the order asked (free ones too). */
  answers?: (Answer & { pause: string; action: string; auto?: boolean; question?: string; data?: Json | null })[];
  /** What each finished step gave back, in order: `key` is the step as the handler named it. */
  memo?: { key: string; has: boolean; value: Json }[];
  lessons: { version: number; items: string[] };
  /** Its session's files, without their bytes: what an ai from before sessions' files does not send. */
  files?: SessionFile[];
  /** Its tenant's judged tasks, as files to search: what an ai from before precedents does not send. */
  precedents?: Precedent[];
  /** Where it reports the steps spredr cannot see, when its owner keeps what it does (capture.ts); absent or null, none. */
  capture?: CaptureTarget | null;
  /** The notes its owner applied to its files: what to read each file with. */
  notes?: { path: string; note: string }[];
}

export interface Context {
  task: Delivery['task'];
  /** Whom it works for in this task (a user, an account, a team, a business): its notes, freedom, lessons and caps are that tenant's.
   *  "" when the asker named no one. */
  tenant: string;
  /** The conversation it belongs to (a customer, a ticket), when the asker named one. */
  thread: string | null;
  /** The live lessons this task carries: put them in the prompt. */
  lessons: string[];
  /** Tasks a person judged (its tenant's, newest first, never the one a trial replays), each as a file: what came in,
   *  what the agent did, what was right. Search them for the ones like this task (Rein) rather than putting them all in
   *  the prompt: each holds for cases like it, not as a rule. */
  precedents: Precedent[];
  /** A trial replays an old task with new lessons: do nothing real. */
  trial: boolean;
  /** The conversation's loop when this task is in one (a session's message sent with the loop on); null outside one.
   *  The one that closes it should only close once something was done (worked()), or say why not (unfinished()). */
  loop: Loop | null;
  /** Whether this task, or a part it handed on (and theirs), changed something: a command run or a file written in a
   *  sandbox, its browser's clicks, an app write, a step that says it `did`. Asked of ai, after the steps still held go.
   *  A loop ends «done» only when this is true and nothing was said unfinished. */
  worked(): Promise<boolean>;
  /** Why this task stops short of what was asked, in a line for its owner (at most 300 characters): sent with its
   *  result, and the loop it closes ends «stopped» with these words. "" takes it back. */
  unfinished(reason: string): void;
  /** Asks before an action and returns the answer; the first time the task stops here and comes back with it. Asked
   *  again when the task runs again, it gives back the same answer without asking. */
  ask(action: string, question: string, extra?: { options?: string[]; data?: Json }): Promise<Answer>;
  /** Asks a person for everything this task is missing, as one list (sites, apps, repositories, agents, variables):
   *  the task stops here, its panel shows the list with a button per row, and once a person gave all of it the task
   *  comes back with a yes (a no when they said no). Each need is checked as ai checks it: a wrong one throws. */
  need(needs: Need[], why?: string): Promise<Answer>;
  progress(data: Json): Promise<void>;
  /** Shows a block in the task's page in spredr's panel: an answer with its sources, findings, an image with what was
   *  read in it, a batch of images, a record, a table or a voice recording (Block). Shown in the order sent, kept with
   *  the task, and part of its export. Up to 256 KB each; media by reference. */
  show(block: Block): Promise<void>;
  /** The next piece of its answer, for whoever watches the task live (the caller's stream()): sent in order, a few at a
   *  time. A view, never the outcome: what the task returns is its result, and the pieces go once it is done. */
  stream(text: string): void;
  /** What it writes now, for whoever watches its session: the latest look and only that one, over the one before
   *  (what it thinks, its words, the file or the command it is writing). Give a function when a look costs something to
   *  make: it is asked for only when one is sent, a few a second at most, and seldom while nobody watches. `now` sends it
   *  at once. Null: nothing any more. A view, never kept with the task. */
  writing(look: Writing | (() => Writing | null) | null, now?: boolean): void;
  /** Sends what stream() and the steps still hold: done for you before the task's result and before a question. */
  flush(): Promise<void>;
  /** Reports one step it took (a model call, a tool): its trace and its costs come from these. Steps go to spredr in
   *  groups, a quarter of a second at most after they are taken; all of them before the task's result. */
  step(step: Step): Promise<void>;
  /** Runs `work`, times it, and reports it as a step (failed when it throws). Tokens and cost from what it returns, if
   *  `usage` reads them. Done once per task: when the task runs again (after a question, a retry) it gives back what
   *  `work` gave the first time, as JSON, without running it. Put side effects here so they never happen twice. */
  track<T>(kind: Step['kind'], name: string, work: () => Promise<T>, usage?: (value: T) => Pick<Step, 'model' | 'tokensIn' | 'tokensOut' | 'cacheReadTokens' | 'cacheWriteTokens' | 'costUsd' | 'detail' | 'did' | 'read' | 'answer'>): Promise<T>;
  /** Where this task's calls to a model go, for the SDK that speaks it: `new Anthropic(ctx.modelAccess('anthropic'))`,
   *  `new OpenAI(ctx.modelAccess('openai'))`; a Claude deployed on Azure, `new Anthropic(ctx.modelAccess('azure',
   *  'anthropic'))`. Calls made there are this task's: spredr counts them and, when the owner keeps what their agents
   *  do, keeps them for its tenant, encrypted. Null when this agent has no model through spredr (SPREDR_MODEL_URL or
   *  SPREDR_MCP_KEY not set). */
  modelAccess(provider: ModelProvider, wire?: ModelWire): ModelAccess | null;
  /** This task's model, asked now: which one, how it is spoken to and how hard it was asked to think, for modelAccess and
   *  the call. Null when this agent has no model through spredr or its owner connected none. An agent that passes the
   *  level on says so with `takesLevel: true`. */
  modelInUse(): Promise<ModelInUse | null>;
  /** A model call, timed and reported with its model and tokens read from the answer (Claude, OpenAI, the AI SDK):
   *  `await ctx.model(() => claude.messages.create({ … }))`. `name` defaults to the model. `context` says what filled its
   *  prompt, for the session's card. Done once per task, as track. */
  model<T>(work: () => Promise<T>, name?: string, context?: ContextParts): Promise<T>;
  /** A task for later (a reminder, a follow-up), for the same tenant and thread. Done once per task, as track. */
  later(kind: string, input: Json, at: Date | string, key?: string): Promise<void>;
  /** Hands a part of this task to another of your agents (by name) and waits for what it gives back: its result, or a
   *  PartError when it failed or was canceled. The part is that agent's own task, for the same tenant and thread, and
   *  the panel draws it under this one. Your owner says in each agent's settings whom it may ask, how many parts at
   *  once (past that, the next waits its turn here) and how long a chain may grow. Asked once: when this task runs
   *  again, the same call gives back the same part (its key is the agent, the kind and how many such parts came
   *  before; pass `key` to name it yourself). Several at once: `await Promise.all([ctx.delegate(…), ctx.delegate(…)])`. */
  delegate<T = Json>(agent: string, kind: string, input?: Json, options?: { title?: string; key?: string }): Promise<T>;
  /** Asks for a part and goes on: what it is now, or null when as many parts as its owner allows are going already. Its
   *  key is its name, so a run that comes back finds the same one. Its own name asks for a clean task of its own. */
  hand(agent: string, kind: string, input: Json, options: { title?: string; key: string }): Promise<PartNow | null>;
  /** Stops a part it no longer wants; one that ended already stays as it was. */
  drop(partId: string): Promise<void>;
  /** Steps aside until one of these parts ends or somebody writes in its thread (this run ends here and the next one
   *  comes back to the same place); goes on at once when one had ended already. */
  aside(parts: readonly PartNow[]): Promise<void>;
  /** What its conversation may still spend and what people wrote in its thread, as of the last steps it reported (asked
   *  for when there are none yet, or with `fresh`). */
  standing(fresh?: boolean): Promise<Standing>;
  /** The agents this one may ask, as its owner connected them: what each does and the tasks it may be asked for (what
   *  a model reads to decide). Read once per run. */
  peers(): Promise<Peer[]>;
  /** Its session's files (the thread's, for its tenant): whatever its caller left for it to read, without their bytes. */
  files: SessionFile[];
  /** One of them, by id or by name, as its bytes and type: read inside this task, the way its code wants. */
  file(idOrName: string): Promise<{ data: Uint8Array; type: string; name: string }>;
  /** A short-lived machine for this task, to run commands and read and write files in (sandbox.ts): opened by spredr on
   *  a machine of its own, closed with the task. Asked again when the task runs again, it gives the same one while it
   *  lives (its key is how many came before in this task, unless `key` names it). */
  sandbox(options: SandboxOptions): Promise<Sandbox>;
  /** The agent's notes for this tenant (this task's), each under its own key: remember with a key keeps it, or replaces
   *  the one that key held. They take none of its space and are never forgotten by themselves. What it learns of people
   *  over time will come from Rein, not from here. */
  memory: {
    /** Done once per task, as track. The note kept, or null when it was not: one with no `extra.key` is never kept. The
     *  task goes on either way, and why is printed in its logs. */
    remember(scope: string, text: string, extra?: { key?: string; data?: Json }): Promise<Fact | null>;
    /** Its notes, newest first: those of one scope, or all of them (50 unless `limit`, 200 at most). */
    recall(options: { scope?: string; limit?: number }): Promise<Fact[]>;
    forget(id: string): Promise<void>;
  };
}

/** A part of a task, as it is now; when it began and ended, by ai's clock (an ai from before 24 Dec 2026 does not say). */
export interface PartNow { id: string; agent: string; kind: string; status: string; result: Json; error: string; startedAt?: string | null; finishedAt?: string | null }
/** What stands in a conversation while one of its tasks works. */
export interface Standing { capUsd: number | null; leftUsd: number | null; nextUsd: number; said: { id: string; by: string; text: string }[]; closing?: boolean }

/** What an agent writes at this moment, as its session shows it: `kind` is thinks, words, file, command, asks, list, tool
 *  or next (it writes something that cannot be seen yet); `name`, the file or what it does; `lines`, how many the file has
 *  so far; `done`, written whole: what it asked for is being done; `said`, what it said before what it writes now. */
export interface Writing { kind: string; name?: string; text?: string; lines?: number; done?: boolean; said?: string }

/** Thrown inside ask() to stop a task that waits for an answer; the agent catches it. */
export const PAUSED = Symbol('paused');
/** The most a step leaves for the next run (ai's own limit): past it, the step runs again instead. */
const MAX_MEMO_BYTES = 256 * 1024;

const failedStep = (error: unknown): Pick<Step, 'ok' | 'detail'> => ({ ok: false, detail: error instanceof Error ? error.message.slice(0, 300) : 'failed' });

/** What a model said before it asked for something, when its answer carries it (`saying`): how its step is read. */
function sayingOf(value: unknown): Pick<Step, 'detail'> {
  const saying: unknown = typeof value === 'object' && value !== null ? Reflect.get(value, 'saying') : undefined;
  return typeof saying === 'string' && saying !== '' ? { detail: saying.slice(0, 300) } : {};
}

/** The JSON a memo keeps, or undefined when the value cannot travel (too big, circular, a BigInt): the step then runs
 *  again next time. Nothing given back keeps as nothing. */
function memoOf(value: unknown): { value?: Json } | undefined {
  if (value === undefined) return {};
  try {
    const text = JSON.stringify(value);
    if (text === undefined || Buffer.byteLength(text) > MAX_MEMO_BYTES) return undefined;
    return { value: JSON.parse(text) as Json };
  } catch {
    return undefined;
  }
}

/** What filled a prompt, as ai takes it: whole numbers, none below zero. */
const wholeParts = (parts: ContextParts): ContextParts =>
  Object.fromEntries(Object.entries(parts).filter(([, size]) => Number.isFinite(size)).map(([part, size]) => [part, Math.max(0, Math.round(size))]));

/** How long one ask for a part waits on ai (the agent's heartbeat keeps the task's place meanwhile), how long between
 *  asks while a part waits for a person's answer (an ai that cannot step a task aside), and how long before asking
 *  again for a turn past the parallel cap. A part still going after one such wait, or waiting for a person, makes the
 *  task step aside: its run ends here and ai gives it again when the part ends (the memos replay the way here). */
const PART_WAIT_SECONDS = 25;
const PART_HELD_ASKS = 1;
const PART_PAUSED_MS = 5_000;
const PART_TURN_MS = 2_000;
const PART_KEY_MAX = 64;
/** A part's key from the call: only what ai accepts in a key. */
/** A step as it is told to ai: with what it left for the task's next run, and its place among those. */
type Reported = Step & { memo?: { key: string; value?: Json; place?: number } };

const partKey = (text: string): string => text.replace(/[^A-Za-z0-9._:-]+/g, '-').slice(0, PART_KEY_MAX);
const pause = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));
/** Another agent this one may ask (ctx.peers). `rows`: it knows what a row of a list of work is, and proves its own. */
export interface Peer { name: string; description: string; tasks: { kind: string; description: string }[]; rows?: boolean }

/** How long live text gathers before it is sent, and how much makes it go at once. */
const STREAM_FLUSH_MS = 150;
const STREAM_FLUSH_CHARS = 2_000;
/** How often what it writes now is sent, until ai says otherwise (seldom with nobody watching; 0, not in this task). */
const WRITING_EVERY_MS = 700;
/** Steps go to ai in groups: up to this many in one report (what ai takes at once), gathered this long. One call per
 *  step made a task of 400 steps take minutes over a slow link (22 Nov 2026: 18 min on the dev database). */
const STEPS_PER_REPORT = 50;
const STEPS_FLUSH_MS = 250;

/** Where a provider's model is reached, for the SDK that speaks its wire: Anthropic's adds /v1 itself, OpenAI's takes it
 *  in the base. Without a wire, the provider's own: Anthropic's for Anthropic and Claude Code, OpenAI's for the others (Azure's
 *  deployments of every family but Claude, named as the model). */
const ANTHROPIC_ONLY: ReadonlySet<ModelProvider> = new Set<ModelProvider>(['anthropic', 'claude-code']);
const wireOf = (provider: ModelProvider): ModelWire => (ANTHROPIC_ONLY.has(provider) ? 'anthropic' : 'openai');
const modelBase = (provider: ModelProvider, wire: ModelWire = wireOf(provider)): string => (wire === 'anthropic' ? provider : `${provider}/v1`);

/** What a context reaches besides ai: where its calls to a model go (SPREDR_MODEL_URL), the key it sends there and to
 *  the gateway (SPREDR_MCP_KEY), and the fetch it does it with. */
export interface Reach {
  modelUrl: string;
  mcpKey: string;
  fetch?: typeof fetch;
}

/** The most characters a word on why a task stopped short keeps (ai's own limit). */
const UNFINISHED_MOST = 300;

/** A context, and what its handler said to send with the result (agent.ts). */
export interface Working { ctx: Context; unfinished(): string }

/** The loop a delivery's conversation says it is in: its rounds, when it has any. */
function loopOf(task: Delivery['task']): Loop | null {
  const rounds = task.talk?.rounds;
  if (!rounds || typeof rounds.of !== 'number' || rounds.of <= 0) return null;
  return { closes: task.by !== 'agent', used: rounds.used, of: rounds.of };
}

export function working(client: Client, delivery: Delivery, signer?: { from: string; key: KeyObject }, reach?: Reach | null): Working {
  const { task } = delivery;
  let unfinished = '';
  let sandboxesAsked = 0;
  const call = client.call.bind(client);
  const began = Date.now();
  const path = `/agent/tasks/${encodeURIComponent(task.id)}`;
  const captured = captureReporter(delivery.capture, { mcpKey: reach?.mcpKey ?? '', task: task.id, ...(reach?.fetch ? { fetch: reach.fetch } : {}) });
  // the live text: gathered, and sent one piece after another, so they arrive in the order written
  let pending = '';
  let flushTimer: ReturnType<typeof setTimeout> | null = null;
  let sending: Promise<void> = Promise.resolve();
  const flushNow = (): Promise<void> => {
    if (flushTimer) clearTimeout(flushTimer);
    flushTimer = null;
    if (pending) {
      const text = pending;
      pending = '';
      // a piece that cannot be sent is lost from the live view only: the result still says all of it
      sending = sending.then(() => call('POST', `${path}/delta`, { attempt: task.attempt, text })).then(() => undefined, () => undefined);
    }
    return sending;
  };
  // what it writes now: the latest look only, one call at a time, as often as ai asks. One that cannot be sent is lost,
  // and an ai from before it (or a task nobody can watch) is not told again
  let look: { of: Writing | (() => Writing | null) | null } | null = null;
  let lookEvery = WRITING_EVERY_MS;
  let lookAt = 0;
  let lookTimer: ReturnType<typeof setTimeout> | null = null;
  let looking: Promise<void> | null = null;
  let lookShown = false;
  let lookLast: Writing | null = null;
  const sendLook = (): void => {
    if (lookTimer) clearTimeout(lookTimer);
    lookTimer = null;
    if (looking || look === null || lookEvery === 0) return;
    const { of } = look;
    look = null;
    const writing = typeof of === 'function' ? of() : of;
    // nothing written and nothing shown: nothing to take back
    if (writing === null && !lookShown) return;
    lookShown = writing !== null;
    lookLast = writing;
    lookAt = Date.now();
    looking = call<{ every?: number }>('POST', `${path}/writing`, { attempt: task.attempt, writing }).then((answer) => {
      if (typeof answer?.every === 'number') lookEvery = answer.every;
    }, (error: unknown) => {
      if (error instanceof NotFoundError || error instanceof ConflictError) lookEvery = 0;
    }).finally(() => {
      looking = null;
      soonLook();
    });
  };
  const soonLook = (): void => {
    if (look === null || lookTimer || looking || lookEvery === 0) return;
    lookTimer = setTimeout(sendLook, Math.max(0, lookAt + lookEvery - Date.now()));
    lookTimer.unref?.();
  };
  // its box not up yet: what it is about to run there has not begun, so the look says that it waits, then goes back to it
  let lookHeld: Writing | (() => Writing | null) | null = null;
  const waits = (on: boolean): void => {
    if (on) lookHeld = look === null ? lookLast : look.of;
    look = { of: on ? { kind: 'waits' } : lookHeld };
    sendLook();
  };
  // the steps: gathered, and sent in order, a group at a time. A step that leaves a memo for the next run goes at once
  // (with those before it): if the process dies, what it did must not run again. Before a question and before the
  // result everything gathered goes (flush). A step that cannot be sent is lost from the trace only, as before.
  let steps: Reported[] = [];
  let stepsTimer: ReturnType<typeof setTimeout> | null = null;
  let reporting: Promise<void> = Promise.resolve();
  let capped = false;
  let standing: Standing | null = null;
  // An ai from before the places refuses a step that says its own, and what it left for the next run went with it: the
  // task did all of it again (25 Dec 2026). They go without from then on, as they did before.
  let placed = true;
  const sent = async (group: Reported[]): Promise<{ dropped?: number; room?: number; standing?: Standing }> => {
    const post = (these: Reported[]) => call<{ dropped?: number; room?: number; standing?: Standing }>('POST', `${path}/steps`, { attempt: task.attempt, steps: these });
    const bare = group.map(({ memo, ...step }): Reported => (memo ? { ...step, memo: { key: memo.key, ...('value' in memo ? { value: memo.value } : {}) } } : step));
    if (!placed) return post(bare);
    try {
      return await post(group);
    } catch (error) {
      if (!(error instanceof BadRequestError) || !group.some((step) => step.memo)) throw error;
      const answer = await post(bare);
      placed = false;
      return answer;
    }
  };
  const sendSteps = (): Promise<void> => {
    if (stepsTimer) clearTimeout(stepsTimer);
    stepsTimer = null;
    while (steps.length) {
      const group = steps.slice(0, STEPS_PER_REPORT);
      steps = steps.slice(STEPS_PER_REPORT);
      reporting = reporting.then(() => sent(group)).then((answer) => {
        if (answer?.standing) standing = answer.standing;
        // past the plan's room for steps the task goes on, its steps are not kept: said once, where its logs are read
        if ((answer?.dropped ?? 0) > 0 && !capped) {
          capped = true;
          console.warn(`spredr: this task reached the ${String(answer?.room ?? '')} steps its plan keeps; the ones after are not kept (its history in spredr says where).`);
        }
      }, () => undefined);
    }
    return reporting;
  };
  const report = (step: Reported): Promise<void> => {
    steps.push(step);
    if (step.memo || steps.length >= STEPS_PER_REPORT) return sendSteps();
    if (!stepsTimer) stepsTimer = setTimeout(() => void sendSteps(), STEPS_FLUSH_MS);
    return Promise.resolve();
  };

  // The journal: what the task already lived. Each ask and each step takes the next entry while the handler does what
  // it did before; the first one that differs (another action, another step) ends the replay, and from there on it all
  // runs for real. What it leaves then goes with its place, and ai keeps it instead of what was there: a run that took
  // another way once is found on the next one (25 Dec 2026: the old way stayed first, so every run after it differed at
  // the same step and did all of it again). An ai from before the journal sends only `resume`, the answer to one question.
  const answers = delivery.answers ?? (delivery.resume ? [delivery.resume] : []);
  const memos = delivery.memo ?? [];
  let nextAnswer = 0;
  let nextMemo = 0;
  // how many of the journal's steps this run has behind it, given back or left by itself
  let journaled = 0;
  const replayed = <T>(key: string): { hit: true; value: T } | { hit: false } => {
    const entry = memos[nextMemo];
    if (!entry) return { hit: false };
    if (entry.key !== key) {
      nextMemo = memos.length;
      return { hit: false };
    }
    nextMemo += 1;
    journaled += 1;
    // what the step gave back the first time, as JSON: the caller's own type
    return { hit: true, value: (entry.has ? entry.value : undefined) as T };
  };

  // each step's place in the run, counted whether it runs or is replayed: the same step has the same place every run
  let places = 0;
  /** Runs a step once per task and reports it to ai; `told`, also what it gave back to the gateway (only steps spredr
   *  does not see: ctx.track). */
  async function once<T>(kind: Step['kind'], key: string, name: string | ((value: T) => string), work: () => Promise<T>, read: (value: T) => Partial<Step>, told = false): Promise<T> {
    places += 1;
    const place = places;
    const memo = replayed<T>(`${kind}:${key}`);
    if (memo.hit) return memo.value;
    const started = Date.now();
    const at = started - began;
    const tell = (named: string, ok: boolean, value: unknown): void => {
      if (told) captured.report({ kind, name: named, key: stepKey(kind, place, `${kind}:${key}`), ms: Date.now() - started, ok, value });
    };
    try {
      const value = await work();
      const kept = memoOf(value);
      const named = typeof name === 'string' ? name : name(value);
      tell(named, true, value);
      await report({ kind, name: named, ms: Date.now() - started, at, ...read(value), ...(kept ? { memo: { key: `${kind}:${key}`, ...kept, place: journaled++ } } : {}) });
      return value;
    } catch (error) {
      // a step that stepped aside did not fail: it goes on in the next run
      if (error === PAUSED) throw error;
      tell(typeof name === 'string' ? name : kind, false, error);
      await report({ kind, name: typeof name === 'string' ? name : kind, ms: Date.now() - started, at, ...failedStep(error) });
      throw error;
    }
  }

  const tenant = task.tenant ?? '';
  const thread = task.thread ?? null;
  // parts asked so far in this run, per agent and kind: the same call in the same place gets the same key every run
  const partsSeen = new Map<string, number>();
  // once one part stepped the task aside, this run is over for every other part it waits on too (Promise.all)
  let steppedAside = false;
  // an ai from before stepping aside answers 404 (or nothing it can read): this run waits on its parts as before
  let mayStepAside = true;
  let peersRead: Promise<Peer[]> | null = null;
  // the blocks this run showed so far (ctx.show): each one's place is its key
  let shown = 0;
  /** Steps the task aside until the part ends: the part when it already ended, PAUSED once the task is waiting, null
   *  when ai cannot step tasks aside. */
  async function stepAside(part: PartNow): Promise<PartNow | null> {
    let answer: { part?: PartNow; waiting?: unknown };
    try {
      answer = await call<{ part?: PartNow; waiting?: unknown }>('POST', `${path}/parts/${encodeURIComponent(part.id)}/wait`, { attempt: task.attempt });
    } catch (error) {
      if (error instanceof NotFoundError) return null;
      throw error;
    }
    if (typeof answer.waiting !== 'boolean' || !answer.part) return null;
    if (!answer.waiting) return answer.part;
    steppedAside = true;
    // what led here is in the trace before the task steps aside, as before a question
    await sendSteps();
    throw PAUSED;
  }
  const ctx: Context = {
    task, tenant, thread, lessons: delivery.lessons.items, precedents: delivery.precedents ?? [], trial: task.trial, loop: loopOf(task),
    async worked() {
      // what it did is in ai before ai is asked: the steps still gathered go first
      await sendSteps();
      const answer = await call<{ task?: { worked?: unknown } }>('GET', path);
      return answer.task?.worked === true;
    },
    unfinished(reason) {
      unfinished = reason.trim().slice(0, UNFINISHED_MOST);
    },
    modelAccess(provider, wire) {
      const base = modelBase(provider, wire);
      if (!reach?.modelUrl || !reach.mcpKey) return null;
      return { baseURL: `${reach.modelUrl.replace(/\/+$/, '')}/task/${encodeURIComponent(task.id)}/${base}`, apiKey: reach.mcpKey };
    },
    async modelInUse() {
      if (!reach?.modelUrl || !reach.mcpKey) return null;
      const url = `${reach.modelUrl.replace(/\/+$/, '')}?task=${encodeURIComponent(task.id)}`;
      const response = await (reach.fetch ?? fetch)(url, { headers: { 'x-api-key': reach.mcpKey } });
      if (!response.ok) return null;
      const { using } = await response.json() as { using?: Omit<ModelInUse, 'wire' | 'level'> & Partial<ModelInUse> | null };
      return using ? { provider: using.provider, model: using.model, wire: using.wire ?? wireOf(using.provider), level: using.level ?? null } : null;
    },
    async ask(action, question, extra = {}) {
      // an answer is this question's only when it was given to the same action, question and data: asked about other
      // data on a re-run (another amount, another account), the earlier yes is not this one's (security audit run-1).
      // An ai from before sends neither question nor data: the action alone decides, as before, and only for the next
      const at = answers.findIndex((one, index) => index >= nextAnswer && one.action === action
        && (one.question === undefined ? index === nextAnswer : one.question === question)
        && (one.data === undefined ? index === nextAnswer : sameJson(one.data, extra.data ?? null)));
      // one asked on a way this run no longer takes is passed over: with it first, the question asked instead never
      // found the answer it got, and was asked again each time (25 Dec 2026)
      const answer = answers[at];
      if (answer) {
        nextAnswer = at + 1;
        return answer;
      }
      // another action than the one answered here: the handler changed its way, so from here on it asks for real
      nextAnswer = answers.length;
      // the steps that led here are in the trace before the task waits
      await sendSteps();
      const { pause } = await call<{ pause: { status: string; answer: Answer | null } }>('POST', `${path}/pause`, { attempt: task.attempt, action, question, ...extra });
      if (pause.status === 'answered' && pause.answer) return pause.answer;
      throw PAUSED;
    },
    async need(needs, why) {
      const asked = needsOf(needs);
      const data: Json = { needs: asked.map((one): Json => (one.why ? { kind: one.kind, target: one.target, why: one.why } : { kind: one.kind, target: one.target })) };
      return ctx.ask(PERMISSION_ACTION, needsQuestion(asked, why), { data });
    },
    stream(text) {
      if (!text) return;
      pending += text;
      if (pending.length >= STREAM_FLUSH_CHARS) void flushNow();
      else if (!flushTimer) flushTimer = setTimeout(() => void flushNow(), STREAM_FLUSH_MS);
    },
    writing(next, now = false) {
      look = { of: next };
      if (now) sendLook(); else soonLook();
    },
    flush: async () => {
      // a look still to be sent is old by the time the rest is in
      if (lookTimer) clearTimeout(lookTimer);
      [look, lookTimer] = [null, null];
      await Promise.all([flushNow(), sendSteps(), captured.settled()]);
    },
    async progress(data) {
      await call('POST', `${path}/progress`, { attempt: task.attempt, data });
    },
    // a block rides on progress: ai keeps it as one of the task's events, and the panel draws what carries «show»
    async show(block) {
      // its place in this run is its key (unless it names one): a run that comes back after a question or a part shows
      // the same block again, and the panel keeps the last of each key, never two of the same
      shown += 1;
      const keyed: Block = { key: `show.${shown}`, ...block };
      const data: Json = Object.fromEntries(Object.entries(keyed).filter((entry): entry is [string, Json] => entry[1] !== undefined));
      await call('POST', `${path}/progress`, { attempt: task.attempt, data: { show: data } });
    },
    async step(step) {
      await report(step);
    },
    sandbox(options) {
      if (!signer) return Promise.reject(new Error('ctx.sandbox() needs the agent\'s own key: it is given to the handler of an Agent.'));
      sandboxesAsked += 1;
      return Promise.resolve(openSandbox({ client, taskPath: path, attempt: task.attempt, signer, report, waits }, options, options.key ?? String(sandboxesAsked)));
    },
    track: (kind, name, work, usage) => once(kind, name, name, work, (value) => (usage ? usage(value) : {}), true),
    model: (work, name, context) => once('model', name ?? '', (value) => name ?? usageOf(value).model ?? 'model', work, (value) => ({ ...usageOf(value), ...sayingOf(value), ...(context ? { context: wholeParts(context) } : {}) })),
    later: (kind, input, at, key) => once('other', `later:${kind}`, `later ${kind}`, async () => {
      await call('POST', '/agent/tasks', { kind, input, at: new Date(at).toISOString(), ...(key ? { key } : {}), ...(tenant ? { tenant } : {}), ...(thread ? { thread } : {}) }, { idempotent: Boolean(key) });
    }, () => ({})),
    async delegate<T>(agent: string, kind: string, input: Json = null, options: { title?: string; key?: string } = {}): Promise<T> {
      // a trial may ask too: ai makes its parts trials, so nothing real happens in them either
      const seen = partsSeen.get(`${agent}\u0000${kind}`) ?? 0;
      partsSeen.set(`${agent}\u0000${kind}`, seen + 1);
      const key = partKey(options.key ?? `${agent}.${kind}.${seen + 1}`);
      // asked once (the key); past the owner's number at once, it waits its turn here
      let part: PartNow;
      for (;;) {
        try {
          const asked = await call<{ part?: PartNow; pause?: { id: string } }>('POST', `${path}/parts`, { attempt: task.attempt, agent, kind, input, key, ...(options.title ? { title: options.title } : {}) }, { idempotent: true });
          // the owner says yes to each part on this connection: ai paused the task with that question; once answered,
          // the same ask (same key) makes the part, or says the owner's no
          if (!asked.part && asked.pause) {
            steppedAside = true;
            await sendSteps();
            throw PAUSED;
          }
          if (!asked.part) throw new Error(`ai answered the ask for a part of ${agent} with nothing to go on.`);
          part = asked.part;
          break;
        } catch (error) {
          if (!(error instanceof RateLimitError)) throw error;
          await pause(PART_TURN_MS);
        }
      }
      // then it waits: one ask held on ai for a while (most parts are quick); past it, or while the part waits for a
      // person, the task steps aside and this run ends. An ai that cannot do that is asked as before: held asks, and a
      // part waiting for a person asked less often
      let held = 0;
      // a part waiting on a part of its own (waiting) is still going, like one waiting for a person
      while (part.status === 'queued' || part.status === 'running' || part.status === 'paused' || part.status === 'waiting') {
        if (steppedAside) throw PAUSED;
        if (mayStepAside && (part.status === 'paused' || part.status === 'waiting' || held >= PART_HELD_ASKS)) {
          const ended = await stepAside(part);
          if (ended) { part = ended; continue; }
          mayStepAside = false;
        }
        if (part.status === 'paused') await pause(PART_PAUSED_MS);
        part = (await call<{ part: PartNow }>('GET', `${path}/parts/${encodeURIComponent(part.id)}${query({ attempt: task.attempt, wait: part.status === 'paused' ? 0 : PART_WAIT_SECONDS })}`)).part;
        held += 1;
      }
      if (part.status === 'done') return part.result as T;
      throw new PartError(part.agent || agent, part.id, part.status, part.error);
    },
    async hand(agent, kind, input, options) {
      try {
        const asked = await call<{ part?: PartNow }>('POST', `${path}/parts`, { attempt: task.attempt, agent, kind, input, key: partKey(options.key), ...(options.title ? { title: options.title } : {}) }, { idempotent: true });
        if (!asked.part) throw new Error(`ai answered the ask for a part of ${agent} with nothing to go on.`);
        return asked.part;
      } catch (error) {
        if (error instanceof RateLimitError) return null;
        throw error;
      }
    },
    async drop(partId) {
      await call('POST', `${path}/parts/${encodeURIComponent(partId)}/cancel`, { attempt: task.attempt }, { idempotent: true });
    },
    async aside(parts) {
      const [first, ...rest] = parts;
      if (!first) return;
      await sendSteps();
      const answer = await call<{ waiting?: boolean }>('POST', `${path}/parts/${encodeURIComponent(first.id)}/wait`, { attempt: task.attempt, also: rest.map((one) => one.id) });
      if (answer.waiting) throw PAUSED;
    },
    async standing(fresh = false) {
      await sendSteps();
      if (fresh || standing === null) standing = (await call<{ standing: Standing }>('GET', path)).standing;
      return standing;
    },
    async peers() {
      // asked from this task: in a rehearsal, ai also shows the connections its owner paused (nothing real happens there)
      peersRead ??= call<{ peers?: Peer[] }>('GET', `/agent/peers${query({ task: task.id })}`).then((answer) => answer.peers ?? []).catch((error: unknown) => {
        // an ai from before peers: nobody to ask that this agent can read about
        if (error instanceof NotFoundError) return [];
        peersRead = null;
        throw error;
      });
      return peersRead;
    },
    files: delivery.files ?? [],
    async file(idOrName) {
      const found = (delivery.files ?? []).find((one) => one.id === idOrName || one.name === idOrName);
      if (!found) throw new Error(`No file «${idOrName}» in this task's session: its files are ${(delivery.files ?? []).map((one) => one.name).join(', ') || 'none'}.`);
      const got = await client.download(`/agent/files/${encodeURIComponent(found.id)}${query({ task: task.id })}`);
      return { data: got.data, type: got.type, name: found.name };
    },
    memory: {
      remember: (scope, text, extra = {}) => once('memory', `remember:${scope}`, 'remember', async () => {
        // with a key, sending it twice keeps one note; without one it is not kept at all
        const answer = await call<{ kept: boolean; fact: Fact | null; why?: string }>('PUT', '/agent/memory', { task: task.id, scope, text, ...extra }, { idempotent: Boolean(extra.key) });
        if (!answer.kept) console.warn(`memory: ${answer.why ?? 'this note was not kept'}`);
        return answer.fact;
      }, () => ({})),
      async recall(options) {
        return (await call<{ facts: Fact[] }>('GET', `/agent/memory${query({ ...options, task: task.id })}`)).facts;
      },
      async forget(id) {
        await call('DELETE', `/agent/memory/${encodeURIComponent(id)}${query({ task: task.id })}`);
      },
    },
  };
  return { ctx, unfinished: () => unfinished };
}
