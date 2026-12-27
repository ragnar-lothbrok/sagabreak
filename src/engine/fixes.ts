import { explore, type Exploration, type Limits } from './explore.ts';
import { editSaga, type Edit } from './format.ts';
import { simulate } from './simulate.ts';
import type { PlannedFault, Saga } from './types.ts';

export type Pattern = 'idempotency key' | 'outbox' | 'retry' | 'undo after a timeout' | 'reorder' | 'durable log';
export interface Fix {
  pattern: Pattern;
  title: string;
  why: string;
  edits: Edit[];
}
export interface TestedFix extends Fix {
  /** The same search, run again with the fix in place. */
  after: Exploration;
  /** True when no run broke the rule any more. */
  clears: boolean;
}

/** Every single change this tool knows how to suggest for the saga. */
export function candidates(saga: Saga): Fix[] {
  const out: Fix[] = [];
  const lastCanFail = saga.steps.map((s) => s.canFail).lastIndexOf(true);
  const replay: Edit[] = saga.deadLetters === 'leave' ? [{ set: 'deadLetters', value: 'replay' }] : [];
  saga.steps.forEach((s, i) => {
    const step = s.id;
    if (!s.idempotent) out.push({
      pattern: 'idempotency key', title: `Give ${step} an idempotency key`,
      why: `${s.service} remembers the key, so a repeat of ${step} returns the first answer and changes nothing.`,
      edits: [{ set: 'step', step, key: 'idempotent', value: true }],
    });
    if (s.undo && !s.undoIdempotent) out.push({
      pattern: 'idempotency key', title: `Make the undo of ${step} safe to repeat`,
      why: `The undo checks the key first. It does nothing when there is nothing to undo, and it refuses a late ${step}.`,
      edits: [{ set: 'step', step, key: 'undoIdempotent', value: true }],
    });
    if (s.undo && s.onTimeout === 'assume-failed') out.push({
      pattern: 'undo after a timeout', title: `Undo ${step} too when it never answers`,
      why: `No answer does not mean no change. The orchestrator sends the undo for ${step} as well, and the undo is safe when nothing was done.`,
      edits: [
        { set: 'step', step, key: 'onTimeout', value: 'undo-too' },
        ...(s.undoIdempotent ? [] : [{ set: 'step', step, key: 'undoIdempotent', value: true } as Edit]),
        ...(s.idempotent ? [] : [{ set: 'step', step, key: 'idempotent', value: true } as Edit]),
      ],
    });
    if (s.onTimeout !== 'wait') out.push({
      pattern: 'retry', title: `Keep retrying ${step} until it answers`,
      why: `The orchestrator never guesses. It parks ${step} in the dead-letter queue and sends it again later, with a key so that a repeat is safe.`,
      edits: [
        { set: 'step', step, key: 'onTimeout', value: 'wait' },
        ...(s.idempotent ? [] : [{ set: 'step', step, key: 'idempotent', value: true } as Edit]),
        ...replay,
      ],
    });
    if (!s.outbox) out.push({
      pattern: 'outbox', title: `Send the answer of ${step} through an outbox`,
      why: `${s.service} saves its answer in the same commit as the change, so a crash or a lost message cannot swallow it.`,
      edits: [{ set: 'step', step, key: 'outbox', value: true }],
    });
    // Only offered with a second saga, which is what can see the change too early.
    if (saga.other && s.undo && i < lastCanFail) out.push({
      pattern: 'reorder', title: `Move ${step} after ${saga.steps[lastCanFail]!.id}`,
      why: `Another saga can see what ${step} changed before this saga is sure to finish. After every step that can still say no, there is nothing left to take back. Check that the new order makes sense for your business.`,
      edits: [{ set: 'move', step, after: saga.steps[lastCanFail]!.id }],
    });
    if (!s.undo && i < lastCanFail) out.push({
      pattern: 'reorder', title: `Move ${step} after ${saga.steps[lastCanFail]!.id}`,
      why: `${step} cannot be undone, so it should run after every step that can still say no. Check that the new order makes sense for your business.`,
      edits: [{ set: 'move', step, after: saga.steps[lastCanFail]!.id }],
    });
  });
  if (saga.onOrchestratorCrash === 'forget') out.push({
    pattern: 'durable log', title: 'Keep the orchestrator\'s progress in a durable log',
    why: 'The orchestrator writes each message and each answer to storage that survives a crash. After a restart it reads the log and carries on, instead of leaving the saga half done.',
    edits: [{ set: 'onOrchestratorCrash', value: 'resume' }],
  });
  if (replay.length) out.push({
    pattern: 'retry', title: 'Replay the dead-letter queue',
    why: 'Someone, or a job, sends dead letters again once the service is healthy, so an undo is late but never dropped.',
    edits: replay,
  });
  return out;
}

const share = (e: Exploration) => e.rules.reduce((n, r) => n + r.broken, 0) / e.runs;
const brokenCount = (e: Exploration) => e.rules.filter((r) => r.shortest).length;

/**
 * Suggests fixes for one failing sequence. A change is only suggested if the
 * same sequence stops breaking the rule, and each one is then explored again
 * with the same limits. Pairs are tried when no single change is enough.
 */
export function suggestFixes(saga: Saga, plan: PlannedFault[], ruleId: string, limits: Limits = {}, most = 4): TestedFix[] {
  const rule = saga.rules.find((r) => r.id === ruleId);
  if (!rule) return [];
  const works = (f: Fix) => rule.holds(simulate(editSaga(saga, f.edits), plan, false).state);
  const singles = candidates(saga);
  let found = singles.filter(works);
  if (!found.length) {
    for (let i = 0; i < singles.length; i++) for (let j = i + 1; j < singles.length; j++) {
      const a = singles[i]!, b = singles[j]!;
      const pair: Fix = { pattern: a.pattern, title: `${a.title}, and ${b.title[0]!.toLowerCase()}${b.title.slice(1)}`, why: `${a.why} ${b.why}`, edits: [...a.edits, ...b.edits] };
      if (works(pair)) found.push(pair);
    }
    // Enough to choose from without testing every pair in full.
    found = found.slice(0, 12);
  }
  // A cheap first look decides which ones deserve the full search.
  const quick = { maxFaults: Math.min(limits.maxFaults ?? saga.maxFaults, 2), maxRuns: 3000 };
  const rank = (f: Fix, l: Limits): TestedFix => {
    const after = explore(editSaga(saga, f.edits), l);
    return { ...f, after, clears: !after.rules.find((r) => r.id === ruleId)!.shortest };
  };
  const order = (a: TestedFix, b: TestedFix) =>
    Number(b.clears) - Number(a.clears) || brokenCount(a.after) - brokenCount(b.after) || share(a.after) - share(b.after) || a.edits.length - b.edits.length;
  const tested = found.map((f) => rank(f, quick));
  // Leave out a bigger change when part of it already does the job.
  const has = (big: Fix, small: Fix) => big.edits.length > small.edits.length && small.edits.every((e) => big.edits.some((b) => JSON.stringify(b) === JSON.stringify(e)));
  return tested
    .filter((f) => !tested.some((g) => has(f, g) && g.clears >= f.clears))
    .sort(order).slice(0, most).map((f) => rank(f, limits)).sort(order);
}
