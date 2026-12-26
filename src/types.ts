// What ai answers with, as the SDK hands it back.

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

/** waiting: it handed a part to another agent and stepped aside until the part ends (it holds no place meanwhile). */
export type TaskStatus = 'queued' | 'running' | 'paused' | 'waiting' | 'done' | 'failed' | 'canceled';

/** One kind of task: what goes in, what comes out. */
export interface Kind {
  input: unknown;
  output: unknown;
}

/** An agent's kinds by name. Name none and any kind goes: JSON in, and a result as free as fetch's json(); take them
 *  from the agent (KindsOf) and TypeScript checks each name, its input and its result. */
export type Kinds = { [name: string]: Kind };
// `any` on purpose: the untyped result, the way fetch's json() is; KindsOf types it exactly
export type AnyKinds = { [name: string]: { input: Json; output: any } };

export interface Task<Result = Json> {
  id: string;
  agent: string;
  kind: string;
  status: TaskStatus;
  input: Json;
  result: Result | null;
  error: string;
  attempt: number;
  by: 'owner' | 'caller' | 'schedule' | 'hook' | 'agent' | 'trial' | 'judge' | 'finder';
  key: string | null;
  thread: string | null;
  /** Whom the agent worked for in it ("" is no one in particular). */
  tenant: string;
  /** What its asker called it ("" when it named none). */
  title: string;
  trial: boolean;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
}

export interface TaskEvent {
  seq: number;
  type: string;
  at: string;
  data: Json;
}

export interface Pause {
  id: string;
  task: string;
  /** Its task's tenant: whose question it is. */
  tenant: string;
  action: string;
  question: string;
  options: string[] | null;
  data: Json;
  status: 'open' | 'answered' | 'canceled';
  answer: Answer | null;
  answeredBy: string;
  auto: boolean;
  createdAt: string;
  answeredAt: string | null;
}

export interface Answer {
  yes: boolean;
  /** What to do instead, when the person changed it. */
  value?: Json;
  note?: string;
}

/** What an agent can ask a person to give it in spredr's panel (ctx.need):
 *  - site: a host its sandbox may reach (`pokeapi.co`)
 *  - app: an app of spredr's catalog to connect (`github`)
 *  - repo: a repository its GitHub connection shares with it (`owner/name`)
 *  - agent: another agent of its owner it may ask (`researcher`)
 *  - variable: a variable of its project sandbox (`DATABASE_URL`), whose value only the person types
 *  - folder: the folder of the person's computer its session works in (`project`; spredr local, `ctx.task.folder` null) */
export type NeedKind = 'site' | 'app' | 'repo' | 'agent' | 'variable' | 'folder';

export interface Need {
  kind: NeedKind;
  /** The one thing: a host, an app, owner/name, an agent's name, a variable's name. A site may come as a URL. */
  target: string;
  /** Why the task needs it, in a few words for the person (at most 120 characters). */
  why?: string;
}

export interface Fact {
  id: string;
  tenant: string;
  scope: string;
  key: string | null;
  text: string;
  data: Json;
  updatedAt: string;
}

/** The agent's redeploy after its keys changed: asked for, not asked for, or refused by spredr (and why). The agent
 *  is made, or its new key taken, either way. */
export type Redeploy = { status: 'started' | 'skipped' } | { status: 'failed'; error: string };

export interface AgentInfo {
  id: string;
  name: string;
  service: string;
  url: string;
  state: 'new' | 'awake' | 'waking' | 'asleep';
  description: string;
  tasks: { kind: string; description: string }[];
  actions: { name: string; neverAuto: boolean }[];
  /** Quiet minutes before it sleeps, null never: the owner's choice when they made one, else what it declared. */
  sleepAfterMinutes: number | null;
  /** Whether that is the owner's choice (the panel's «Dormir») rather than its own. */
  sleepChosen?: boolean;
  lessonsVersion: number;
  tools?: { name: string; description: string; asks: boolean }[];
  limits?: Limits;
}

export interface Freedom {
  action: string;
  tenant: string;
  level: 'ask' | 'auto';
  earned: boolean;
  neverAuto: boolean;
  streak: number;
  approved: number;
  edited: number;
  rejected: number;
  undone: number;
}

export interface Lesson {
  id: string;
  tenant: string;
  text: string;
  /** What to do, or what never to do. */
  kind: 'do' | 'dont';
  why: string;
  sources: string[];
  by: string;
  status: 'proposed' | 'accepted' | 'refused' | 'retired';
}

/** A task a person judged, as a file to search: what came in, what the agent did, what was right. A case for cases
 *  like it, never a rule (Rein reads it as one of its files). */
export interface Precedent {
  path: string;
  text: string;
}

export interface LessonVersion {
  version: number;
  lessons: string[];
  status: 'trial' | 'live' | 'superseded' | 'failed' | 'discarded';
  trial: { total: number; done: number; passed: number };
}

export interface Feedback {
  seq: number;
  task: string;
  verdict: 'good' | 'bad';
  correction: Json;
  note: string;
  by: string;
  at: string;
}

export interface AskOptions {
  /** Your own key for this task: asking twice with the same key is the same task. */
  key?: string;
  /** Seconds to wait for the outcome (up to 60). */
  wait?: number;
  /** When to start (a Date or ISO time); absent: now. */
  at?: Date | string;
  /** The conversation it belongs to (a customer, a ticket): tasks with the same thread read as one. */
  thread?: string;
  /** Whom the agent works for in it (a user, an account, a team, a business): its notes, freedom, lessons and caps are that tenant's.
   *  A tenant session (`caller.for(tenant)`) sets it for you. */
  tenant?: string;
  /** What you call this task, so its owner tells it apart in the panel: «Refund for order 1042». One line, up to 120. */
  title?: string;
}

/** One step inside a task: a model call, a tool, a note read. Its trace and its costs come from these. */
/** What the task shows in its page in spredr's panel (ctx.show): a block of one of the types the panel draws, with its
 *  fields, or a type of your own with `as`, the base type to draw it with (until then the panel shows it as JSON).
 *  - answer: `sections` [{ title, paragraphs: [[text | { cite: [n] }]] }], `sources` [{ id, title, domain, date, cited }]
 *  - findings: `findings` [{ title, where, severity: critical | high | medium | low, category, description, fix, evidence? }]
 *  - image: `src`, `fields` [{ key, value, confidence, box? }], `checks` [{ label, ok }]
 *  - vision: `images` [{ src, name, width, height, detections: [{ label, confidence, box: { x, y, w, h } }] }]
 *  - record: `title`, `record` (any object), `date?`, `state?`, `amount?`
 *  - table: `columns` [{ key, kind }], `rows`, `metrics?`
 *  - audio: `src`, `duration`, `speakers`, `turns` [{ at, end, speaker, text }], `moments?`
 *  Media go by reference (a URL or your bucket's path), never as bytes. Up to 256 KB a block. */
export interface Block {
  type: 'answer' | 'findings' | 'image' | 'vision' | 'record' | 'table' | 'audio' | (string & {});
  /** For a type of your own: the base type the panel draws it with. */
  as?: 'answer' | 'findings' | 'image' | 'vision' | 'record' | 'table' | 'audio';
  /** What the block is about, above it: «Comprobante», «Ventas de octubre». */
  title?: string;
  [field: string]: Json | undefined;
}

/** What filled a model call's prompt, by what it is: its instructions, its tools (what they are, their calls and what
 *  they gave), what it learned (its owner's rules, its memory), files it read or wrote, and what was said. Any unit, the
 *  same for all (characters do): spredr turns them into the call's own tokens. */
export interface ContextParts {
  instructions?: number;
  tools?: number;
  learned?: number;
  files?: number;
  talk?: number;
}

export interface Step {
  kind: 'model' | 'tool' | 'memory' | 'other';
  name: string;
  ms: number;
  at?: number;
  detail?: string;
  model?: string;
  /** Input tokens billed in full: without the ones read from or written to the prompt cache. */
  tokensIn?: number;
  tokensOut?: number;
  /** Input tokens read from the model's prompt cache, and written to it. */
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  /** Of a model call: what filled its prompt, so its session shows what takes the room. */
  context?: ContextParts;
  /** What the call cost. Absent: spredr prices its tokens at its model's list price and marks it as an estimate. */
  costUsd?: number;
  ok?: boolean;
  /** It changed something (a commit pushed, a message sent, a record written): what makes its task count as worked,
   *  and a loop end «done» (ctx.worked). A sandbox's runs and writes, and its browser's clicks and keys, say so on their
   *  own; say it of a step of your own with ctx.track's `usage` or ctx.step. Never of a read. */
  did?: boolean;
  /** What people wrote in its thread that it read here, by id (ctx.standing). What an agent ends without reading is
   *  asked of it again. */
  read?: string[];
  /** What it answers whoever wrote there while it goes on working, in markdown: its session shows these words in their
   *  place, as it shows its answer. Up to 4,000 characters. */
  answer?: string;
  /** The sandbox it happened in, and what it did there (exec, write, read): ctx.sandbox() fills it. */
  sandbox?: { id: string; action: string };
}

export interface Summary {
  hours: number;
  tasks: number;
  done: number;
  failed: number;
  failRate: number;
  p50Ms: number | null;
  p95Ms: number | null;
  tokens: number;
  costUsd: number;
  perHour: number[];
  failedPerHour: number[];
  /** Tokens hour by hour, and the typical time a task took in each hour (null where none finished). */
  tokensPerHour?: number[];
  p50PerHour?: (number | null)[];
  tools: { name: string; uses: number }[];
  freedom: { alone: number; asked: number; undone: number };
  /** The model its steps name most in those hours ('' when they name none). */
  model?: string;
  /** What a finished task cost, the typical one and the 95th percentile: past it a task is marked costly. */
  costP50?: number | null;
  costP95?: number | null;
  /** Some of the cost is spredr's estimate from tokens, not the agent's own figure. */
  costEstimated?: boolean;
  /** Model calls of a model spredr has no price for, that came without a cost. */
  unpriced?: number;
  /** Who gave it work: owner, caller, schedule, hook, agent. */
  origins?: string[];
}

export interface Thread {
  thread: string;
  tasks: number;
  lastAt: string;
  lastTask: string;
}

export interface Limits {
  /** What its model calls may cost in a day (from the steps it reports); past it, new tasks are refused until tomorrow. null: no limit. */
  spendPerDayUsd?: number | null;
  /** Quiet minutes before it sleeps, over what it declares: 0 never, 5 to 1440; null leaves it to the agent. */
  sleepAfterMinutes?: number | null;
  /** Days its finished tasks are kept: 7, 30, 60, 90, 365 or 1825, never past what the plan keeps; null: the plan's. */
  keepDays?: 7 | 30 | 60 | 90 | 365 | 1825 | null;
  /** What of each task's content you keep seeing: masked when you read it (a task, the list, the export); the agent and
   *  the task's caller always get it whole. null: everything, as it is. */
  data?: DataRules | null;
}

/** all: everything · rules: with the rules · metrics: only numbers (input and result come back null, hidden: true). */
export interface DataRules {
  keep: 'all' | 'rules' | 'metrics';
  /** Also masks what looks like an email or a card number. */
  auto: boolean;
  /** path: input.… or output.…, with [] for each item of a list (input.messages[].text). hide: covered · hash:
   *  sha256 and 12 hex, the same value the same fingerprint · keep: shown as it is. */
  rules: { path: string; action: 'hide' | 'hash' | 'keep' }[];
}

/** Which tasks an export holds: since and until a moment, some statuses, some kinds. */
export interface ExportFilter {
  since?: Date | string;
  until?: Date | string;
  status?: TaskStatus[];
  kind?: string[];
}

/** What a task's stream gives, in order: pieces of its live answer, its other events (steps, progress, a question), and
 *  last the task as it finished, paused or failed. */
export type StreamEvent = { type: 'delta'; text: string; seq: number } | { type: 'event'; event: TaskEvent } | { type: 'end'; task: Task };

/** A file in an agent's session (a thread, for one tenant): what a caller left for the agent's code to read. */
export interface SessionFile {
  id: string;
  name: string;
  type: string;
  bytes: number;
  thread?: string;
  tenant?: string;
  /** Where its bytes are in spredr's files' bucket: owners/<owner>/agents/<agent>/sessions/<tenant>/<thread>/<id>. */
  path?: string;
  createdAt?: string;
  updatedAt?: string;
}

/** An agent's space (its plan's, plus packs bought in spredr): its sessions' files and what Rein-L keeps of its tasks
 *  share it. warn from 80 %, full from 95 % (a new file is refused saying so). Its notes (ctx.memory) take none of it. */
export interface AgentSpace {
  id: string;
  /** Files and data together. */
  usedBytes: number;
  maxBytes: number;
  filesBytes: number;
  dataBytes: number;
  /** usedBytes of maxBytes, 0 to 1. */
  share: number;
  warn: boolean;
  full: boolean;
}

/** Where an agent's traces go: an OTLP/HTTP endpoint and the names of its headers (their values never come back). */
export interface Traces {
  endpoint: string;
  headers: string[];
  withContent: boolean;
}

/** What one tenant may use, on top of the agent's own caps; null is no cap. */
export interface TenantLimits {
  /** Actions it may take alone a day for this tenant; past it, they ask again until tomorrow. */
  autoPerDay?: number | null;
  /** Model spend a day for this tenant; past it, its new tasks are refused until tomorrow (the others go on). */
  spendPerDayUsd?: number | null;
}

/** What one tenant used in a while: its tasks and what their model calls cost. */
export interface TenantUsage {
  tenant: string;
  tasks: number;
  done: number;
  failed: number;
  costUsd: number;
  tokensIn: number;
  tokensOut: number;
  lastAt: string | null;
}

export interface TenantInfo {
  tenant: string;
  /** Its caps as they apply: its own, or every tenant's. */
  caps: Required<TenantLimits>;
  ownCaps: boolean;
  today: TenantUsage;
  month: TenantUsage;
  openQuestions: number;
}

/** What an agent reaches through spredr (Conexiones › Modelos): with its owner's key, and on spredr local the models of
 *  their own computer (Ollama) and their own Claude Code. */
export type ModelProvider = 'anthropic' | 'openai' | 'xai' | 'azure' | 'ollama' | 'claude-code';

/** How hard a model is asked to think, from the least to the most; each model takes some of them. */
export type ModelLevel = 'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';

/** What a task's model is now (ctx.modelInUse): its owner's choice, or whoever chose for this task. */
export interface ModelInUse {
  provider: ModelProvider;
  model: string;
  /** Which SDK speaks to it: ctx.modelAccess(provider, wire). */
  wire: ModelWire;
  /** How hard it was asked to think: Anthropic's `output_config.effort`, OpenAI's `reasoning_effort`. Null when nobody
   *  chose: send nothing, and it thinks as it does. */
  level: ModelLevel | null;
}

/** How a model is spoken to, so which SDK speaks to it: Anthropic's Messages, or OpenAI's chat completions (OpenAI's,
 *  xAI's, and on Azure every family but Claude). An Azure deployment of Claude speaks 'anthropic'. */
export type ModelWire = 'anthropic' | 'openai';

/** Where a task's calls to a model go (ctx.modelAccess): the provider's own SDK takes both as they are. */
export interface ModelAccess {
  /** The provider's address through spredr, named after the task: what Anthropic's SDK, or OpenAI's and xAI's (their
   *  /v1 included), take as baseURL. */
  baseURL: string;
  /** The agent's MCP key, never the provider's: spredr puts its owner's key on the call. */
  apiKey: string;
}
