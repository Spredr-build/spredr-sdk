// What an agent asks a person to give it (ctx.need): a site its sandbox may reach, an app to connect, a repository
// GitHub shares with it, another agent it may ask, a variable of its project sandbox, the
// folder of a person's computer its session works in. One list for everything a task is
// missing, asked once: the task waits on it, the panel shows it as a list with a button per row, and once a person gave
// all of it the task comes back with a yes. Kinds are fixed and each target is checked the way ai checks it, so an agent
// can never ask for something vague («everything», a wildcard) that a person might give without seeing what it is.

import type { Need, NeedKind } from './types.ts';

/** The action a list of needs is asked under: reserved, like the question an agent asks a person. */
export const PERMISSION_ACTION = 'permission';
/** At most this many in one list. */
export const NEEDS_MOST = 10;
/** A reason, in a few words for the person. */
const WHY_MOST = 120;

const HOST = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;
const TARGETS: Readonly<Record<NeedKind, { pattern: RegExp; says: string }>> = {
  site: { pattern: HOST, says: 'a host, like pokeapi.co (no scheme, port, path or wildcard)' },
  app: { pattern: /^[a-z][a-z0-9_-]{0,63}$/, says: 'an app of spredr\'s catalog, like github' },
  repo: { pattern: /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9._-]{1,100}$/, says: 'a repository as owner/name' },
  agent: { pattern: /^[a-z][a-z0-9-]{1,39}$/, says: 'an agent\'s name, like researcher' },
  variable: { pattern: /^[A-Z_][A-Z0-9_]{0,127}$/, says: 'a variable\'s name, like DATABASE_URL' },
  folder: { pattern: /^project$/, says: '«project», the folder its session works in' },
};

const isKind = (kind: string): kind is NeedKind => Object.prototype.hasOwnProperty.call(TARGETS, kind);

/** A site given as a URL is its host: what a person allows is the host, never a page of it. */
function targetOf(kind: NeedKind, target: string): string {
  const trimmed = target.trim();
  if (kind !== 'site') return trimmed;
  const host = trimmed.includes('://') ? URL.parse(trimmed)?.hostname ?? trimmed : trimmed;
  return host.toLowerCase();
}

/** The list as it is asked: each need checked, a site as its host, the same one once. Throws on what ai would refuse. */
export function needsOf(needs: readonly Need[]): Need[] {
  if (!Array.isArray(needs) || needs.length === 0) throw new Error('ctx.need takes a list with at least one need.');
  const asked: Need[] = [];
  for (const need of needs) {
    // what a model or plain JavaScript sends may be anything: its kind is read as the string it is
    const kind = String(need.kind);
    if (!isKind(kind)) throw new Error(`«${kind}» is not a kind of need: use ${Object.keys(TARGETS).join(', ')}.`);
    const target = targetOf(kind, String(need.target ?? ''));
    const rule = TARGETS[kind];
    if (!rule.pattern.test(target)) throw new Error(`«${target}» is not a ${kind} to ask for: send ${rule.says}.`);
    if (asked.some((one) => one.kind === kind && one.target === target)) continue;
    const why = typeof need.why === 'string' ? need.why.trim().slice(0, WHY_MOST) : '';
    asked.push(why ? { kind, target, why } : { kind, target });
  }
  if (asked.length > NEEDS_MOST) throw new Error(`ctx.need asks for at most ${String(NEEDS_MOST)} at once: it got ${String(asked.length)}.`);
  return asked;
}

/** The pause's question, for where the list is not drawn (a log, a caller's own screen). */
export function needsQuestion(needs: readonly Need[], why: string | undefined): string {
  const said = why?.trim().slice(0, WHY_MOST);
  if (said) return said;
  const [only] = needs;
  if (only?.kind === 'folder' && needs.length === 1) return 'Needs the project\'s folder';
  return needs.length === 1 && only ? `Needs ${only.kind} ${only.target}` : `Needs ${String(needs.length)} permissions`;
}
