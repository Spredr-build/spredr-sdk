// What the agent tells spredr's model gateway that spredr cannot see (rein-l PLAN.md, decision D1): a step it ran on
// its own (a tool, a call to its own service, a model it calls with a key of its own) and what that step gave back.
// The agent never holds a key: it sends the step with its MCP key and the gateway encrypts it with its tenant's key,
// like every call it sees. Only when ai says the owner keeps what this agent does (the delivery's `capture`).
//
// It never stands in the task's way: each report goes in the background, one that fails is logged once and dropped,
// and the task's result waits for those under way (settled). What a model gave back through ctx.modelAccess is kept
// by the gateway itself and never reported again here.

import { createHash } from 'node:crypto';

/** The most one step carries (the gateway's own limit): a larger answer is not reported. */
export const CAPTURE_MAX_BYTES = 20 * 1024 * 1024;
/** How long one report may take before it is let go. */
const CAPTURE_TIMEOUT_MS = 30_000;

export interface CaptureTarget {
  /** The gateway's /capture. */
  url: string;
  mode: 'full' | 'audit';
}

export interface ReportedStep {
  kind: string;
  name: string;
  /** The step's place in the task, the same in every run of it: a retry of the same step is kept once. */
  key: string;
  ms: number;
  ok: boolean;
  /** What it gave back, or the error it threw. */
  value: unknown;
}

export interface CaptureReporter {
  report(step: ReportedStep): void;
  /** Waits for the reports under way (never throws). */
  settled(): Promise<void>;
}

const NOTHING: CaptureReporter = { report: () => undefined, settled: () => Promise.resolve() };

/** A name as the gateway takes it: printable ASCII, up to 200 (accents dropped, anything else as «_»). */
const plainName = (name: string, kind: string): string => name.normalize('NFKD').replace(/[̀-ͯ]/g, '').replace(/[^\x20-\x7e]/g, '_').slice(0, 200) || kind;

/** A step's key as the gateway takes it ([A-Za-z0-9_.:-]): its kind, its place and a short hash of its name, so two
 *  steps never share one even when their names read alike. */
export const stepKey = (kind: string, place: number, name: string): string => `${kind}.${place}.${createHash('sha256').update(name).digest('hex').slice(0, 12)}`;

/** What it gave back as JSON; null when it cannot be said as JSON (a cycle, a BigInt) or is past the limit. */
function bodyOf(step: ReportedStep): string | null {
  let text: string | undefined;
  try {
    text = JSON.stringify(step.ok ? step.value ?? null : { error: step.value instanceof Error ? step.value.message : String(step.value) });
  } catch {
    return null;
  }
  const body = text ?? 'null';
  return Buffer.byteLength(body) > CAPTURE_MAX_BYTES ? null : body;
}

export function captureReporter(target: CaptureTarget | null | undefined, options: { mcpKey: string; task: string; fetch?: typeof fetch; warn?: (line: string) => void }): CaptureReporter {
  if (!target?.url || !options.mcpKey) return NOTHING;
  const fetcher = options.fetch ?? globalThis.fetch;
  const warn = options.warn ?? ((line: string) => console.warn(line));
  const pending = new Set<Promise<void>>();
  let warned = false;
  const said = (why: string): void => {
    if (warned) return;
    warned = true;
    warn(`spredr: a step of this task could not be kept (${why}); the task goes on, and the ones after are tried too.`);
  };
  return {
    report(step) {
      const body = bodyOf(step);
      if (!body) return;
      const sending = fetcher(target.url, {
        method: 'POST',
        headers: {
          'x-api-key': options.mcpKey, 'content-type': 'application/octet-stream',
          'x-spredr-task': options.task, 'x-spredr-kind': step.kind, 'x-spredr-name': plainName(step.name, step.kind), 'x-spredr-step': step.key,
          // nothing of what was sent: a tool's arguments are in the model's answer that asked for it, kept by the gateway
          'x-spredr-sent-bytes': '0', 'x-spredr-ms': String(Math.max(0, Math.round(step.ms))),
          // how it ended, as a process does: 0 it gave back, 1 it threw
          'x-spredr-status': step.ok ? '0' : '1',
        },
        body,
        signal: AbortSignal.timeout(CAPTURE_TIMEOUT_MS),
      }).then(async (answer) => {
        if (!answer.ok) said(`the gateway answered ${answer.status}`);
        await answer.body?.cancel();
      }).catch((error: unknown) => said(error instanceof Error ? error.message : 'no answer'));
      pending.add(sending);
      void sending.finally(() => pending.delete(sending));
    },
    settled: () => Promise.all([...pending]).then(() => undefined),
  };
}
