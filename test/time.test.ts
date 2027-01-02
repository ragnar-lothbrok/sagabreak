import test from 'node:test';
import assert from 'node:assert/strict';
import { editText, explore, formatPlan, parsePlan, parseSaga, simulate, suggestFixes } from '../src/engine/index.ts';
import { sampleText, tiny } from './helpers.ts';

const secs = (saga: ReturnType<typeof parseSaga>, plan = '') => simulate(saga, parsePlan(plan)).state.get('saga.seconds');

test('seconds add up: work, waiting for nothing, and pauses between tries', () => {
  assert.equal(secs(tiny()), 2);
  assert.equal(secs(tiny(', takes: 4')), 5);
  // 10 waited, 3 paused, 4 for the second try, 1 for the next step.
  assert.equal(secs(tiny(', takes: 4, pause: 3'), 'one:do:1=crash-before-commit'), 18);
  // A repeat with a key is answered at once.
  assert.equal(secs(tiny(', takes: 4, idempotent: true'), 'one:do:1=lost-reply'), 11);
  assert.equal(secs(tiny(', takes: 0.1'), 'one:do:1=orchestrator-crash'), 1.2);
  // The last step is undone in 1 second after three tries of 10 for the next one.
  assert.equal(secs(tiny(), 'two:do:1=outage'), 32);
});

test('a service slower than its caller waits does the work and is not heard', () => {
  const slow = simulate(tiny(', takes: 12'), []);
  assert.deepEqual([slow.outcome, slow.state.get('a.n')], ['rolled_back', 3]);
  assert.equal(slow.trace.filter((e) => e.label === 'Answer too late').length, 3);
  // With a key, the second try is answered from what was saved.
  const keyed = simulate(tiny(', takes: 12, idempotent: true'), []);
  assert.deepEqual([keyed.outcome, keyed.state.get('a.n')], ['completed', 1]);
  assert.equal(simulate(tiny(', takes: 10'), []).outcome, 'completed');
  // A refusal can come too late as well.
  assert.match(simulate(tiny(', takes: 12, retries: 0'), parsePlan('one:do:1=reject')).trace.map((e) => e.label).join(), /Refused,No answer in time/);
  const [fix] = suggestFixes(tiny(', takes: 12, idempotent: false'), [], 'rule').filter((f) => f.pattern === 'longer wait');
  assert.equal(fix!.title, 'Wait 12 seconds for one instead of 10');
});

test('an answer from the outbox can come too late', () => {
  const at = (s: number) => simulate(tiny(`, outbox: true, outboxTakes: ${s}, retries: 0`), parsePlan('one:do:1=lost-reply'));
  assert.equal(at(9).outcome, 'completed');
  assert.equal(at(9.5).outcome, 'rolled_back');
});

test('the time limit stops new steps and retries, and undoes what is done', () => {
  const run = simulate(tiny(', takes: 5', 'timeLimit: 5'), []);
  assert.equal(run.outcome, 'rolled_back');
  assert.ok(!run.trace.some((e) => e.step === 'two'));
  assert.equal(run.state.get('a.n'), 0);
  assert.equal(simulate(tiny(', takes: 5', 'timeLimit: 5.1'), []).outcome, 'completed');
  // Two tries of 10 seconds reach the limit, so the third is not made.
  const tries = simulate(tiny('', 'timeLimit: 15'), parsePlan('one:do:1=outage'));
  assert.equal(tries.trace.filter((e) => e.lost).length, 2);
  // A step that must go through is tried to the end.
  const must = simulate(tiny(', onTimeout: wait', 'timeLimit: 15'), parsePlan('one:do:1=outage'));
  assert.equal(must.trace.filter((e) => e.lost).length, 3);
});

const events = (extra = '', step = '') => parseSaga(`
style: choreography
services: { a: { n: 0 }, b: { n: 0 }, c: { n: 0 } }
${extra}
steps:
  - { id: one, service: a, do: n += 1, undo: n -= 1 ${step} }
  - { id: two, service: b, do: n += 1, undo: n -= 1 ${step} }
  - { id: three, service: c, do: n += 1 ${step} }
rules:
  - { id: rule, then: saga.outcome != stuck }
  - { id: clean, when: saga.outcome == rolled_back, then: a.n + b.n + c.n == 0 }
`);

test('a watchdog undoes a choreography that has gone quiet', () => {
  const keys = ', idempotent: true, undoIdempotent: true';
  const lost = parsePlan('one:do:1=lost-reply');
  assert.equal(simulate(events(), lost).outcome, 'stuck');
  const safe = simulate(events('timeLimit: 60', keys), lost);
  assert.deepEqual([safe.outcome, safe.state.get('a.n'), safe.state.get('b.n')], ['rolled_back', 0, 0]);
  assert.ok((safe.state.get('saga.seconds') as number) >= 60);
  // Without keys, the undo of a step that never ran changes the data.
  assert.equal(simulate(events('timeLimit: 60'), lost).state.get('b.n'), -1);
  // It asks again when an undo is not confirmed, and gives up after three rounds.
  const again = simulate(events('timeLimit: 60', keys), parsePlan('one:do:1=lost-reply,one:undo:1=lost-reply'));
  assert.equal(again.trace.filter((e) => e.label === 'Time limit reached').length, 2);
  assert.equal(again.outcome, 'rolled_back');
  const never = simulate(events('timeLimit: 60', keys), parsePlan('one:do:1=lost-reply,one:undo:1=lost-reply,one:undo:2=lost-reply,one:undo:3=lost-reply'));
  assert.equal(never.outcome, 'stuck');
  // It steps in while messages are still moving, when they are too slow.
  const slow = simulate(events('timeLimit: 3', `${keys}, takes: 2`), []);
  assert.equal(slow.outcome, 'rolled_back');
  // The event that starts the third step was already out, so that step still runs. The rule catches it.
  assert.deepEqual(['a.n', 'b.n', 'c.n'].map((k) => slow.state.get(k)), [0, 0, 1]);
  assert.deepEqual(slow.broken, ['clean']);
  // And it is offered as a fix that is tested like the others.
  const [fix] = suggestFixes(events(), lost, 'rule').filter((f) => f.pattern === 'watchdog');
  assert.ok(fix && parseSaga(editText(sampleText('course'), [fix.edits[0]!])).timeLimit);
});

test('a queue delivers again while a slow service is still working', () => {
  const run = simulate(events('', ', takes: 12'), []);
  assert.ok((run.state.get('a.n') as number) > 1);
  assert.equal(simulate(events('', ', takes: 12, idempotent: true'), []).state.get('c.n'), 1);
});

test('files that say nothing about time show no seconds and mean what they did', () => {
  assert.ok(simulate(tiny(), []).trace.every((e) => e.seconds === undefined));
  assert.ok(simulate(tiny(', waits: 3'), []).trace.every((e) => typeof e.seconds === 'number'));
  assert.equal(tiny('', '', 'saga.seconds <= 5').timed, true);
});

test('time values are checked', () => {
  for (const [step, top, then, want] of [
    [', takes: -1', '', 'a.n <= 1', /takes must be a number of seconds from 0/], [', waits: soon', '', 'a.n <= 1', /waits must be a number/],
    ['', 'timeLimit: -3', 'a.n <= 1', /timeLimit must be/], [', outboxTakes: 3', '', 'a.n <= 1', /no effect without outbox/],
    ['', '', 'other.seconds < 3', /only when the file has an "other" saga/],
  ] as const) assert.throws(() => tiny(step, top, then), want);
  assert.throws(() => parseSaga(sampleText('slow').replace('then: saga.seconds <= 120', 'check: always\n    then: saga.seconds <= 120')), /checked at the end/);
});

test('the slow sample breaks with no failure, and the fixed one holds', () => {
  const e = explore(parseSaga(sampleText('slow')), { maxFaults: 1 });
  assert.ok(e.rules.every((r) => r.shortest && formatPlan(r.shortest) === ''));
  const fixed = explore(parseSaga(sampleText('slow-fixed')));
  assert.ok(fixed.complete && fixed.rules.every((r) => !r.shortest));
});
