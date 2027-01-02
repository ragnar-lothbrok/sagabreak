import test from 'node:test';
import assert from 'node:assert/strict';
import { describeCoverage, describePlan, editSaga, editText, explore, faultCount, FAULTS, formatPlan, OTHER_SAGA, parsePlan, parseSaga, simulate, suggestFixes, type Saga } from '../src/engine/index.ts';
import { sample, sampleText, tiny } from './helpers.ts';

const shortest = (saga: Saga, rule: string, limits = {}) => {
  const p = explore(saga, limits).rules.find((r) => r.id === rule)!.shortest;
  return p && formatPlan(p);
};
const end = (saga: Saga, plan: string) => {
  const run = simulate(saga, parsePlan(plan));
  assert.deepEqual(run.unused, [], 'every planned failure happened');
  return Object.fromEntries(run.state);
};

test('the bad samples fail with the expected shortest sequence', () => {
  const expected = {
    order: {
      'paid-means-reserved': 'reserve-stock:do:1=duplicate',
      'charged-once': 'charge-card:do:1=duplicate',
      'sent-means-paid': 'confirm-order:do:1=outage',
      'one-parcel': 'send-parcel:do:1=duplicate',
      'no-stock-left-held': 'reserve-stock:do:1=lost-reply,reserve-stock:do:2=reject',
    },
    travel: {
      'ticket-means-hotel': 'book-hotel:do:1=reject',
      'ticket-means-car': 'book-hotel:do:1=reject',
      'no-hotel-without-ticket': null,
      'never-stuck': 'book-car:do:1=reject,book-hotel:undo:1=outage',
    },
    wallet: {
      'no-money-made-or-lost': 'give-to-ben:do:1=lost-reply',
      'never-stuck': 'give-to-ben:do:1=reject,take-from-asha:undo:1=outage',
    },
    trip: { 'someone-gets-the-trip': 'my-room:do:1=other-step,my-car:do:1=other-step', 'never-overbooked': null },
    course: {
      'paid-means-pass': null,
      'charged-once': 'take-fee:do:1=duplicate',
      'no-pass-before-payment': '',
      'never-stuck': 'hold-place:do:1=lost-reply',
    },
    spend: {
      'ben-never-overdrawn': 'charge-asha:do:1=other-starts,charge-asha:do:1=reject',
      'no-money-made-or-lost': null,
      'never-stuck': null,
    },
  };
  for (const [name, rules] of Object.entries(expected)) {
    const e = explore(sample(name));
    assert.ok(e.complete);
    assert.deepEqual(Object.fromEntries(e.rules.map((r) => [r.id, r.shortest && formatPlan(r.shortest)])), rules, name);
  }
});

test('the shortest sequence really is minimal: dropping any failure makes the rule hold', () => {
  for (const name of ['order', 'travel', 'wallet', 'spend', 'trip', 'course', 'slow', 'party', 'circle']) {
    const saga = sample(name);
    for (const r of explore(saga).rules) if (r.shortest) {
      assert.ok(simulate(saga, r.shortest).broken.includes(r.id));
      r.shortest.forEach((_, i) => {
        const less = r.shortest!.filter((_, k) => k !== i);
        assert.ok(!simulate(saga, less).broken.includes(r.id), `${name} ${r.id} without failure ${i}`);
      });
    }
  }
});

for (const name of ['order', 'travel', 'wallet', 'spend', 'trip', 'course', 'slow', 'party', 'circle']) test(`${name}-fixed passes within the same limits, and one failure deeper`, () => {
  const saga = sample(`${name}-fixed`);
  const bad = sample(name);
  assert.deepEqual([saga.maxFaults, saga.maxRuns, saga.faults], [bad.maxFaults, bad.maxRuns, bad.faults]);
  assert.deepEqual(saga.rules.map((r) => r.text), bad.rules.map((r) => r.text));
  for (const maxFaults of [saga.maxFaults, saga.maxFaults + 1]) {
    const e = explore(saga, { maxFaults, maxRuns: 500_000 });
    assert.ok(e.complete);
    assert.deepEqual(e.rules.filter((r) => r.shortest), []);
  }
});

test('replay is deterministic, and a plan survives being written and read', () => {
  const saga = sample('order');
  for (const r of explore(saga).rules) {
    const text = formatPlan(r.shortest!);
    assert.equal(formatPlan(parsePlan(text)), text);
    assert.deepEqual(simulate(parseSaga(sampleText('order')), parsePlan(text)), simulate(saga, r.shortest!));
  }
  assert.deepEqual(explore(saga), explore(sample('order')));
});

test('the search tries each combination once and misses none', () => {
  // Independent brute force: try every one or two failures on any message name, keep those that happen.
  const saga = tiny(', retries: 1, undoRetries: 1');
  const all: string[] = [];
  for (const s of ['one', 'two']) for (const a of ['do', 'undo']) for (const n of [1, 2, 3]) for (const f of FAULTS) all.push(`${s}:${a}:${n}=${f}`);
  const happens = (p: string) => simulate(saga, parsePlan(p)).unused.length === 0;
  let want = 1 + all.filter(happens).length;
  for (let i = 0; i < all.length; i++) for (let j = i + 1; j < all.length; j++) {
    if (all[i]!.split('=')[0] !== all[j]!.split('=')[0] && happens(`${all[i]},${all[j]}`)) want++;
  }
  assert.equal(explore(saga, { maxFaults: 2 }).runs, want);
});

test('duplicates break a step without a key, and not one with a key', () => {
  assert.equal(shortest(tiny(), 'rule', { maxFaults: 1 }), 'one:do:1=duplicate');
  assert.equal(end(tiny(), 'one:do:1=duplicate')['a.n'], 2);
  assert.equal(end(tiny(', idempotent: true'), 'one:do:1=duplicate')['a.n'], 1);
  assert.equal(shortest(tiny(', idempotent: true'), 'rule'), null);
});

test('each failure does what it says', () => {
  const n = (plan: string, extra = '') => end(tiny(extra), plan)['a.n'];
  assert.equal(n('one:do:1=crash-before-commit'), 1);
  assert.equal(n('one:do:1=crash-after-commit'), 2);
  assert.equal(n('one:do:1=crash-after-commit', ', outbox: true'), 1);
  assert.equal(n('one:do:1=lost-reply', ', outbox: true'), 1);
  assert.equal(n('one:do:1=reject'), 0);
  assert.equal(n('one:do:1=outage'), 0);
  assert.equal(n('one:do:1=delay-short'), 2);
  assert.equal(n('one:do:1=delay-long'), 2);
  assert.equal(n('two:do:1=reject'), 0);
  assert.equal(n('two:do:1=reject,one:undo:1=duplicate'), -1);
  assert.equal(n('two:do:1=reject,one:undo:1=duplicate', ', undoIdempotent: true'), 0);
});

test('a late request after the undo is refused only when the key was closed', () => {
  const plan = 'one:do:1=delay-long';
  const base = ', retries: 0, idempotent: true, undoIdempotent: true';
  assert.equal(end(tiny(base), plan)['a.n'], 1);
  assert.equal(end(tiny(`${base}, onTimeout: undo-too`), plan)['a.n'], 0);
});

test('a failing compensation ends in the dead-letter queue, and a replay repairs it', () => {
  const plan = 'two:do:1=reject,one:undo:1=outage';
  const left = simulate(tiny(', undoIdempotent: true'), parsePlan(plan));
  assert.equal(left.outcome, 'stuck');
  assert.equal(left.state.get('a.n'), 1);
  assert.ok(left.trace.some((e) => e.to === 'dead letters'));
  const replayed = simulate(tiny(', undoIdempotent: true', 'deadLetters: replay'), parsePlan(plan));
  assert.equal(replayed.outcome, 'rolled_back');
  assert.equal(replayed.state.get('a.n'), 0);
});

test('coverage says when the run limit stopped the search', () => {
  const cut = explore(sample('order-fixed'), { maxRuns: 100 });
  assert.deepEqual([cut.runs, cut.complete, cut.fullyExplored], [100, false, 1]);
  const edge = explore(sample('order-fixed'), { maxRuns: 36 });
  assert.deepEqual([edge.runs, edge.complete, edge.fullyExplored], [36, false, 1]);
  assert.equal(explore(sample('order-fixed'), { maxFaults: 1, maxRuns: 36 }).complete, true);
});

test('suggested fixes stop the sequence, and edits to the text match edits to the model', () => {
  // Not "slow": how long a customer may wait is a choice that no fix can make.
  for (const name of ['order', 'travel', 'wallet', 'spend', 'trip', 'course', 'party', 'circle']) {
    let text = sampleText(name);
    let rounds = 0;
    for (;;) {
      const saga = parseSaga(text);
      const hit = explore(saga).rules.filter((r) => r.shortest).sort((a, b) => a.shortest!.length - b.shortest!.length)[0];
      if (!hit) break;
      assert.ok(++rounds <= 15, `${name} still breaks after ${rounds} fixes`);
      const [fix] = suggestFixes(saga, hit.shortest!, hit.id);
      assert.ok(fix, `${name} ${hit.id} has a fix`);
      const next = editText(text, fix.edits);
      assert.ok(!simulate(parseSaga(next), hit.shortest!).broken.includes(hit.id));
      assert.deepEqual(explore(parseSaga(next)), explore(editSaga(saga, fix.edits)));
      assert.ok(next.includes(text.split('\n')[0]!), 'comments are kept');
      text = next;
    }
  }
});

test('the first fix fits the failure', () => {
  const first = (name: string, rule: string) => {
    const saga = sample(name);
    return suggestFixes(saga, explore(saga).rules.find((r) => r.id === rule)!.shortest!, rule)[0]!;
  };
  assert.equal(first('order', 'charged-once').title, 'Give charge-card an idempotency key');
  assert.equal(first('travel', 'ticket-means-hotel').pattern, 'reorder');
  assert.equal(first('wallet', 'no-money-made-or-lost').pattern, 'retry');
});

test('an orchestrator crash resends the open message when it resumes from its log', () => {
  const plan = 'one:do:1=orchestrator-crash';
  assert.equal(end(tiny(), plan)['a.n'], 2);
  assert.equal(end(tiny(', idempotent: true'), plan)['a.n'], 1);
  const run = simulate(tiny(), parsePlan(plan));
  assert.equal(run.outcome, 'completed');
  assert.equal(run.state.get('b.n'), 1);
  assert.ok(run.trace.some((e) => e.label === 'Restart from the log'));
  // During a rollback the undo is the open message.
  assert.equal(end(tiny(), 'two:do:1=reject,one:undo:1=orchestrator-crash')['a.n'], -1);
  assert.equal(end(tiny(', undoIdempotent: true'), 'two:do:1=reject,one:undo:1=orchestrator-crash')['a.n'], 0);
  assert.equal(shortest(tiny('', 'faults: [orchestrator-crash]'), 'rule'), plan);
  assert.equal(shortest(tiny(', idempotent: true', 'faults: [orchestrator-crash]'), 'rule'), null);
  // Leaving the failure out of the list turns it off.
  assert.deepEqual(simulate(tiny('', 'faults: [reject]'), parsePlan(plan)).unused, ['one:do:1']);
});

test('an orchestrator that forgets leaves the saga half done, and a durable log is the fix', () => {
  const top = 'onOrchestratorCrash: forget';
  const saga = tiny(', idempotent: true', `${top}\nfaults: [orchestrator-crash]`, 'saga.outcome != stuck');
  const run = simulate(saga, parsePlan('one:do:1=orchestrator-crash'));
  assert.equal(run.outcome, 'stuck');
  assert.deepEqual([run.state.get('a.n'), run.state.get('b.n')], [1, 0]);
  assert.ok(!run.trace.some((e) => e.step === 'two' || e.label.startsWith('Undo')), 'nothing runs after the crash');
  assert.equal(shortest(saga, 'rule'), 'one:do:1=orchestrator-crash');
  // The default keeps the earlier model: the same saga without the key is never stuck this way.
  assert.equal(simulate(tiny(', idempotent: true'), parsePlan('one:do:1=orchestrator-crash')).outcome, 'completed');
  const [fix] = suggestFixes(saga, parsePlan('one:do:1=orchestrator-crash'), 'rule');
  assert.equal(fix!.pattern, 'durable log');
  assert.ok(fix!.clears);
  const text = 'services: { a: { n: 0 } }\nonOrchestratorCrash: forget # in memory\nsteps:\n  - { id: one, service: a, do: n += 1, idempotent: true, canFail: false }\nrules:\n  - { id: rule, then: saga.outcome != stuck }\nfaults: [orchestrator-crash]\n';
  const fixed = editText(text, fix!.edits);
  assert.match(fixed, /onOrchestratorCrash: resume # in memory/);
  assert.notEqual(shortest(parseSaga(text), 'rule'), null);
  assert.equal(shortest(parseSaga(fixed), 'rule'), null);
  // A message delayed before the crash still arrives afterwards.
  assert.equal(end(tiny('', top), 'one:do:1=delay-short,one:do:2=orchestrator-crash')['a.n'], 2);
});

const withOther = (step = '', otherStep = '', top = '') => parseSaga(`
services: { a: { n: 0 }, b: { n: 0 }, c: { n: 0 } }
${top}
steps:
  - { id: one, service: a, do: n += 1, undo: n -= 1, retries: 1 ${step} }
  - { id: two, service: b, do: n += 1, retries: 0 }
other:
  steps:
    - { id: grab, service: c, do: n += 1, undo: n -= 1 }
    - { id: take, service: a, do: n -= 1 ${otherStep} }
rules:
  - { id: rule, then: "a.n >= 0" }
`);

test('a step with a condition is refused when the condition is false', () => {
  const need = ', requires: a.n >= 1';
  // After the first saga is over a.n is 1, so the other saga may take it.
  const after = simulate(withOther('', need), []);
  assert.deepEqual([after.state.get('a.n'), after.state.get('c.n'), after.state.get('other.outcome')], [0, 1, 'completed']);
  // Before the first message a.n is 0: the take is refused and the other saga undoes its first step.
  const before = simulate(withOther('', need), parsePlan('one:do:1=other-starts'));
  assert.deepEqual(before.unused, []);
  assert.deepEqual([before.state.get('a.n'), before.state.get('c.n'), before.state.get('other.outcome')], [1, 0, 'rolled_back']);
  assert.ok(before.trace.some((e) => e.label === 'Condition not met'));
  assert.equal(before.trace[0]!.from, OTHER_SAGA);
  // Without the condition the other saga takes what was never put there, even when it runs last.
  const blind = explore(withOther()).rules[0]!;
  assert.equal(formatPlan(blind.shortest!), 'one:do:1=reject');
  assert.equal(explore(withOther('', need)).rules[0]!.shortest!.length, 2);
  assert.equal(faultCount(explore(withOther('', need)).rules[0]!.shortest!), 1);
  // In the first saga a condition works the same way, and the saga rolls back.
  const own = simulate(withOther(', requires: a.n >= 5'), []);
  assert.deepEqual([own.outcome, own.state.get('a.n')], ['rolled_back', -1]);
});

test('the other saga reads a change that is later undone, unless a condition and the step order prevent it', () => {
  const need = ', requires: a.n >= 1';
  const saga = withOther('', need);
  const hit = explore(saga).rules[0]!;
  assert.equal(formatPlan(hit.shortest!), 'two:do:1=other-starts,two:do:1=reject');
  assert.equal(describePlan(hit.shortest!), 'two: refused, and the other saga runs just before two');
  assert.equal(simulate(saga, hit.shortest!).state.get('a.n'), -1);
  // The same failure with the other saga after the end is harmless.
  assert.equal(simulate(saga, parsePlan('two:do:1=reject')).state.get('a.n'), 0);
  // A start point on a message that is never sent falls back to the end and is reported.
  const never = simulate(saga, parsePlan('one:undo:1=other-starts'));
  assert.deepEqual(never.unused, ['one:undo:1=other-starts']);
  assert.equal(never.state.get('other.outcome'), 'completed');
  assert.match(describeCoverage(explore(saga)), /with the other saga started at every point between two messages\.$/);
  assert.doesNotMatch(describeCoverage(explore(tiny())), /other saga/);
});

test('with a second saga the search still tries each combination once and misses none', () => {
  const saga = withOther(', undoRetries: 1');
  const messages: string[] = [];
  for (const s of ['one', 'two']) for (const a of ['do', 'undo']) for (const n of [1, 2, 3]) messages.push(`${s}:${a}:${n}`);
  const faults = messages.flatMap((m) => FAULTS.map((f) => `${m}=${f}`));
  const starts = ['', ...messages.map((m) => `${m}=other-starts`)];
  const happens = (parts: string[]) => simulate(saga, parsePlan(parts.filter(Boolean).join(','))).unused.length === 0;
  let want = 0;
  for (const start of starts) {
    if (happens([start])) want++;
    for (let i = 0; i < faults.length; i++) {
      if (happens([start, faults[i]!])) want++;
      for (let j = i + 1; j < faults.length; j++) {
        if (faults[i]!.split('=')[0] !== faults[j]!.split('=')[0] && happens([start, faults[i]!, faults[j]!])) want++;
      }
    }
  }
  const e = explore(saga, { maxFaults: 2 });
  assert.ok(e.complete);
  assert.equal(e.runs, want);
  assert.equal(e.runsByFaults.length, 3);
  // The run limit still stops it, and says so.
  const cut = explore(saga, { maxFaults: 2, maxRuns: 40 });
  assert.deepEqual([cut.runs, cut.complete], [40, false]);
});

test('the second sample is fixed by the suggested move plus what the fixed file adds', () => {
  const saga = sample('spend');
  const hit = explore(saga).rules.find((r) => r.id === 'ben-never-overdrawn')!;
  const [fix] = suggestFixes(saga, hit.shortest!, hit.id);
  assert.equal(fix!.title, 'Move pay-ben after charge-asha');
  assert.deepEqual(parseSaga(editText(sampleText('spend'), fix!.edits)).steps.map((s) => s.id), sample('spend-fixed').steps.map((s) => s.id));
  // A saga without a second saga is not offered this move for a step that can be undone.
  assert.ok(!suggestFixes(sample('wallet'), parsePlan('give-to-ben:do:1=lost-reply'), 'no-money-made-or-lost').some((f) => f.title.startsWith('Move take-from-asha')));
});
