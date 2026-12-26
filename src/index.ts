// @spredr/sdk: agents on spredr from three sides.
//   Spredr  an owner, with their token: agents, callers, schedules, hooks, space, freedom, lessons
//   Caller  a backend linked to one agent: ask for tasks, follow them, answer pauses, check callbacks; for(tenant) is
//           the same agent working for one of the many it serves at once (a user, an account, a
//           team, a business), each kept apart
//   Agent   the agent itself: take tasks, ask before acting, remember, learn

export { Agent, type AgentAnswer, type AgentOptions, type Context, type Delivery, type Handler, type KindsOf, type Manifest } from './agent.ts';
export type { Before, Loop, Peer, Talk, Writing } from './context.ts';
export { Caller, type Callback, type CallerOptions } from './caller.ts';
export {
  AuthenticationError, BadRequestError, ConflictError, ConnectionError, InternalServerError, NotFoundError, PermissionDeniedError, RateLimitError,
  PartError, SpredrError, TaskError, TimeoutError,
} from './errors.ts';
export type { CallOptions, ClientOptions } from './http.ts';
export { DEFAULT_AI_URL, OwnedAgent, Spredr, type SpredrOptions } from './owner.ts';
export type { InferInput, InferOutput, StandardSchemaV1 } from './schema.ts';
export { aiVerifier, newKeys, type Incoming } from './sign.ts';
export { NEEDS_MOST, PERMISSION_ACTION } from './needs.ts';
export { currentTask } from './tag.ts';
export { Tasks, Tenant } from './tasks.ts';
export type * from './types.ts';
export { secret, username, SandboxStopped, SandboxUnavailable, type SavedSecret, type BrowserKey, type BrowserLook, type BrowserPage, type BrowserTarget, type ExecResult, type Sandbox, type SandboxBrowser, type SandboxKind, type SandboxOptions } from './sandbox.ts';
