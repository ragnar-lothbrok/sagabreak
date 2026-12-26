import test from 'node:test';
import assert from 'node:assert/strict';
import { brokenRules, editSaga, editText, explore, FAULTS, formatPlan, parsePlan, parseSaga, simulate, suggestFixes, type Saga } from '../src/engine/index.ts';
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
  };
  for (const [name, rules] of Object.entries(expected)) {
    const e = explore(sample(name));
    assert.ok(e.complete);
    assert.deepEqual(Object.fromEntries(e.rules.map((r) => [r.id, r.shortest && formatPlan(r.shortest)])), rules, name);
  }
});

test('the shortest sequence really is minimal: dropping any failure makes the rule hold', () => {
  for (const name of ['order', 'travel', 'wallet']) {
    const saga = sample(name);
    for (const r of explore(saga).rules) if (r.shortest) {
      assert.ok(brokenRules(saga, simulate(saga, r.shortest).state).includes(r.id));
      r.shortest.forEach((_, i) => {
        const less = r.shortest!.filter((_, k) => k !== i);
        assert.ok(!brokenRules(saga, simulate(saga, less).state).includes(r.id), `${name} ${r.id} without failure ${i}`);
      });
    }
  }
});

for (const name of ['order', 'travel', 'wallet']) test(`${name}-fixed passes within the same limits, and one failure deeper`, () => {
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
  const edge = explore(sample('order-fixed'), { maxRuns: 32 });
  assert.deepEqual([edge.runs, edge.complete, edge.fullyExplored], [32, false, 1]);
  assert.equal(explore(sample('order-fixed'), { maxFaults: 1, maxRuns: 32 }).complete, true);
});

test('suggested fixes stop the sequence, and edits to the text match edits to the model', () => {
  for (const name of ['order', 'travel', 'wallet']) {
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
      assert.ok(!brokenRules(parseSaga(next), simulate(parseSaga(next), hit.shortest!).state).includes(hit.id));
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
