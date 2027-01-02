import { explore, type Exploration, type Limits } from './explore.ts';
import { editSaga, type Edit } from './format.ts';
import { simulate, waitsFor } from './simulate.ts';
import type { PlannedFault, Saga, Step } from './types.ts';

export type Pattern = 'idempotency key' | 'outbox' | 'retry' | 'undo after a timeout' | 'reorder' | 'durable log' | 'longer wait' | 'one after the other' | 'watchdog';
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
  return [
    ...forSteps(saga, saga.steps, saga.style === 'orchestration'),
    // Its settings only matter when its messages can fail.
    ...saga.others.flatMap((o) => (o.failures && !o.copy ? forSteps(saga, o.steps, o.style === 'orchestration') : [])),
    ...oneByOne(saga),
    ...sameOrder(saga),
    ...forFile(saga),
  ];
}

function forSteps(saga: Saga, steps: Step[], orchestrated: boolean): Fix[] {
  const out: Fix[] = [];
  const lastCanFail = steps.map((s) => s.canFail).lastIndexOf(true);
  // With "after", the order in the file is not the order of the run.
  const ordered = steps.every((s) => !s.after);
  const reply = orchestrated ? 'answer' : 'event';
  const replay = replayEdit(saga);
  steps.forEach((s, i) => {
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
    if (orchestrated && s.undo && s.onTimeout === 'assume-failed') out.push({
      pattern: 'undo after a timeout', title: `Undo ${step} too when it never answers`,
      why: `No answer does not mean no change. The orchestrator sends the undo for ${step} as well, and the undo is safe when nothing was done.`,
      edits: [
        { set: 'step', step, key: 'onTimeout', value: 'undo-too' },
        ...(s.undoIdempotent ? [] : [{ set: 'step', step, key: 'undoIdempotent', value: true } as Edit]),
        ...(s.idempotent ? [] : [{ set: 'step', step, key: 'idempotent', value: true } as Edit]),
      ],
    });
    if (orchestrated && s.onTimeout !== 'wait') out.push({
      pattern: 'retry', title: `Keep retrying ${step} until it answers`,
      why: `The orchestrator never guesses. It parks ${step} in the dead-letter queue and sends it again later, with a key so that a repeat is safe.`,
      edits: [
        { set: 'step', step, key: 'onTimeout', value: 'wait' },
        ...(s.idempotent ? [] : [{ set: 'step', step, key: 'idempotent', value: true } as Edit]),
        ...replay,
      ],
    });
    const needs = s.takes + (s.outbox ? s.outboxTakes : 0);
    if (needs > s.waits) out.push({
      pattern: 'longer wait', title: `Wait ${needs} seconds for ${step} instead of ${s.waits}`,
      why: `${s.service} needs ${needs} seconds, so ${orchestrated ? 'the orchestrator gives up' : 'the queue delivers the message again'} while the work is still going on.`,
      edits: [{ set: 'step', step, key: 'waits', value: needs }],
    });
    if (!s.outbox) out.push({
      pattern: 'outbox', title: `Send the ${reply} of ${step} through an outbox`,
      why: `${s.service} saves its ${reply} in the same commit as the change, so a crash or a lost message cannot swallow it.`,
      edits: [{ set: 'step', step, key: 'outbox', value: true }],
    });
    // Only offered when something can see the change too early: a second saga, or a rule that is checked all the time.
    if (ordered && (saga.others.length || saga.rules.some((r) => r.always)) && s.undo && i < lastCanFail) out.push({
      pattern: 'reorder', title: `Move ${step} after ${steps[lastCanFail]!.id}`,
      why: `${saga.others.length ? 'Another saga' : 'Everyone else'} can see what ${step} changed before this saga is sure to finish. After every step that can still say no, there is nothing left to take back. Check that the new order makes sense for your business.`,
      edits: [{ set: 'move', step, after: steps[lastCanFail]!.id }],
    });
    if (ordered && !s.undo && i < lastCanFail) out.push({
      pattern: 'reorder', title: `Move ${step} after ${steps[lastCanFail]!.id}`,
      why: `${step} cannot be undone, so it should run after every step that can still say no. Check that the new order makes sense for your business.`,
      edits: [{ set: 'move', step, after: steps[lastCanFail]!.id }],
    });
  });
  return out;
}

/** Steps that run at the same time cannot wait for each other's answer. */
function oneByOne(saga: Saga): Fix[] {
  if (saga.steps.every((s) => !s.after)) return [];
  const needs = waitsFor(saga.steps);
  const before = (i: number): number[] => [...new Set(needs[i]!.flatMap((k) => [k, ...before(k)]))];
  return saga.steps.flatMap((s, i): Fix[] => {
    const known = before(i), open = saga.steps.slice(0, i).filter((x, k) => x.canFail && !known.includes(k)).map((x) => x.id);
    if (!open.length) return [];
    const through = saga.steps.flatMap((x, k) => (open.includes(x.id) ? before(k) : [])).map((k) => saga.steps[k]!.id);
    return [{
      pattern: 'one after the other', title: `Start ${s.id} only after ${open.join(' and ')}`,
      why: `They run at the same time now, so ${s.id} can be done before it is known whether ${open.join(' and ')} will be refused. Waiting makes the saga slower and leaves less to undo.`,
      edits: [{ set: 'step', step: s.id, key: 'after', value: [...needs[i]!.map((k) => saga.steps[k]!.id).filter((x) => !open.includes(x) && !through.includes(x)), ...open] }],
    }];
  });
}

/** Sagas that take the same things in different orders can block each other, two at a time or in a circle. */
function sameOrder(saga: Saga): Fix[] {
  if ([saga, ...saga.others].some((x) => x.steps.some((s) => s.after))) return [];
  // The order in which the file first uses the services is the one that everybody is asked to follow.
  const order = [...new Set([saga, ...saga.others].flatMap((x) => x.steps.map((s) => s.service)))];
  const out: Fix[] = [];
  for (const o of saga.others) {
    if (o.copy) continue;
    o.steps.forEach((a, i) => o.steps.slice(i + 1).forEach((b) => {
      if (order.indexOf(a.service) <= order.indexOf(b.service)) return;
      out.push({
        pattern: 'reorder', title: `Move ${a.id} after ${b.id} in ${o.id === 'other' ? 'the other saga' : o.id}`,
        why: `${o.id === 'other' ? 'Both sagas' : 'All sagas'} then use ${b.service} before ${a.service}. Whoever is first there is first everywhere, so they cannot each hold what the next one needs.`,
        edits: [{ set: 'move', step: a.id, after: b.id }],
      });
    }));
  }
  return out;
}

const replayEdit = (saga: Saga): Edit[] => (saga.deadLetters === 'leave' ? [{ set: 'deadLetters', value: 'replay' }] : []);

function forFile(saga: Saga): Fix[] {
  const out: Fix[] = [];
  const replay = replayEdit(saga);
  if (saga.onOrchestratorCrash === 'forget') out.push({
    pattern: 'durable log', title: 'Keep the orchestrator\'s progress in a durable log',
    why: 'The orchestrator writes each message and each answer to storage that survives a crash. After a restart it reads the log and carries on, instead of leaving the saga half done.',
    edits: [{ set: 'onOrchestratorCrash', value: 'resume' }],
  });
  if (saga.style === 'choreography' && saga.timeLimit === null) {
    const unsafe = saga.steps.filter((s) => s.undo && !(s.undoIdempotent && s.idempotent));
    out.push({
      pattern: 'watchdog', title: 'Add a watchdog that undoes a saga nobody has heard from',
      why: `When the time limit is reached, the watchdog asks every service to undo its step. ${unsafe.length ? 'Each step needs a key for this, because some of them may not have run.' : 'The keys make this safe for steps that never ran.'} Pick a limit that suits your business.`,
      edits: [{ set: 'timeLimit', value: Math.max(60, 3 * saga.steps.reduce((n, s) => n + (s.takes + s.waits) * (1 + s.retries), 0)) },
        ...unsafe.flatMap((s): Edit[] => [{ set: 'step', step: s.id, key: 'idempotent', value: true }, { set: 'step', step: s.id, key: 'undoIdempotent', value: true }])],
    });
  }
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
  if (!saga.rules.some((r) => r.id === ruleId)) return [];
  const works = (f: Fix) => !simulate(editSaga(saga, f.edits), plan, false).broken.includes(ruleId);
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
  // A watchdog only tidies up afterwards, so changes that prevent the trouble come first.
  const last = (f: Fix) => Number(f.pattern === 'watchdog');
  const order = (a: TestedFix, b: TestedFix) =>
    last(a) - last(b) || Number(b.clears) - Number(a.clears) || brokenCount(a.after) - brokenCount(b.after) || share(a.after) - share(b.after) || a.edits.length - b.edits.length;
  const tested = found.map((f) => rank(f, quick));
  // Leave out a bigger change when part of it already does the job.
  const has = (big: Fix, small: Fix) => big.edits.length > small.edits.length && small.edits.every((e) => big.edits.some((b) => JSON.stringify(b) === JSON.stringify(e)));
  return tested
    .filter((f) => !tested.some((g) => has(f, g) && g.clears >= f.clears))
    .sort(order).slice(0, most).map((f) => rank(f, limits)).sort(order);
}
