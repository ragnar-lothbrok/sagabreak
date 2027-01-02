import test from 'node:test';
import assert from 'node:assert/strict';
import { candidates, describePlan, explore, FAULTS, parsePlan, parseSaga, SagaError, simulate } from '../src/engine/index.ts';
import { sample } from './helpers.ts';

const chain = (step = '', top = '', last = '') => parseSaga(`
style: choreography
services: { a: { n: 0 }, b: { n: 0 }, c: { n: 0 } }
${top}
steps:
  - { id: one, service: a, do: n += 1, undo: n -= 1, retries: 1 ${step} }
  - { id: two, service: b, do: n += 1, undo: n -= 1, retries: 1 ${step} }
  - { id: three, service: c, do: n += 1, retries: 1 ${step} ${last} }
rules:
  - { id: rule, then: saga.outcome != stuck }
`);
const end = (saga: ReturnType<typeof chain>, plan: string) => {
  const run = simulate(saga, parsePlan(plan));
  assert.deepEqual(run.unused, [], 'every planned failure happened');
  return [run.outcome, run.state.get('a.n'), run.state.get('b.n'), run.state.get('c.n')];
};
const keys = ', idempotent: true', box = `${keys}, outbox: true`;

test('each service reacts to the one before it, and nobody else is involved', () => {
  const run = simulate(chain(), []);
  assert.deepEqual(end(chain(), ''), ['completed', 1, 1, 1]);
  assert.deepEqual(run.trace.filter((e) => e.from !== e.to).map((e) => `${e.from}>${e.to}`), ['caller>a', 'a>b', 'b>c', 'c>caller']);
  assert.ok(!run.trace.some((e) => e.from === 'orchestrator' || e.detail.includes('orchestrator')));
});

test('a refusal travels back from service to service', () => {
  assert.deepEqual(end(chain(), 'three:do:1=reject'), ['rolled_back', 0, 0, 0]);
  assert.deepEqual(end(chain(), 'one:do:1=reject'), ['rolled_back', 0, 0, 0]);
  const run = simulate(chain(), parsePlan('three:do:1=reject'));
  assert.deepEqual(run.deliveries.map((d) => d.address), ['one:do:1', 'two:do:1', 'three:do:1', 'two:undo:1', 'one:undo:1']);
});

test('a lost event stops the saga, and an outbox repairs it', () => {
  assert.deepEqual(end(chain(), 'two:do:1=lost-reply'), ['stuck', 1, 1, 0]);
  assert.deepEqual(end(chain(', outbox: true'), 'two:do:1=lost-reply'), ['completed', 1, 1, 1]);
  // Also on the way back.
  assert.deepEqual(end(chain(), 'three:do:1=reject,two:undo:1=lost-reply'), ['stuck', 1, 0, 0]);
});

test('the queue delivers again after a crash, and a key makes that safe', () => {
  assert.deepEqual(end(chain(), 'two:do:1=crash-before-commit'), ['completed', 1, 1, 1]);
  assert.deepEqual(end(chain(), 'two:do:1=crash-after-commit'), ['completed', 1, 2, 1]);
  assert.deepEqual(end(chain(keys), 'two:do:1=crash-after-commit'), ['completed', 1, 1, 1]);
  assert.deepEqual(end(chain(box), 'two:do:1=crash-after-commit'), ['completed', 1, 1, 1]);
});

test('without keys a duplicate spreads to every later service', () => {
  assert.deepEqual(end(chain(), 'one:do:1=duplicate'), ['completed', 2, 2, 2]);
  assert.deepEqual(end(chain(keys), 'one:do:1=duplicate'), ['completed', 1, 1, 1]);
  // The second message to a later service can fail on its own.
  assert.deepEqual(end(chain(), 'one:do:1=duplicate,three:do:2=reject'), ['rolled_back', 1, 1, 1]);
});

test('a message that is only late does no harm by itself', () => {
  for (const f of ['delay-short', 'delay-long']) assert.deepEqual(end(chain(), `two:do:1=${f}`), ['completed', 1, 1, 1]);
});

test('a message nobody can handle ends in the dead letters, and a replay carries the saga on', () => {
  for (const plan of ['two:do:1=outage', 'two:do:1=crash-before-commit,two:do:2=crash-before-commit']) {
    assert.deepEqual(end(chain(), plan), ['stuck', 1, 0, 0]);
    assert.deepEqual(end(chain('', 'deadLetters: replay'), plan), ['completed', 1, 1, 1]);
  }
});

test('a step that cannot be undone keeps its change and the event moves on', () => {
  const saga = parseSaga('style: choreography\nservices: { a: { n: 0 }, b: { n: 0 }, c: { n: 0 } }\nsteps:\n  - { id: one, service: a, do: n += 1, undo: n -= 1 }\n  - { id: two, service: b, do: n += 1 }\n  - { id: three, service: c, do: n += 1 }\nrules:\n  - { id: rule, then: saga.outcome != stuck }');
  assert.deepEqual(end(saga, 'three:do:1=reject'), ['rolled_back', 0, 1, 0]);
});

test('the search over a choreography runs each combination once and misses none', () => {
  const saga = chain();
  const all: string[] = [];
  for (const m of ['one:do', 'two:do', 'three:do', 'two:undo', 'one:undo']) for (let n = 1; n <= 5; n++) for (const f of FAULTS) all.push(`${m}:${n}=${f}`);
  const happens = (p: string) => simulate(saga, parsePlan(p), false).unused.length === 0;
  let want = 1 + all.filter(happens).length;
  for (let i = 0; i < all.length; i++) for (let j = i + 1; j < all.length; j++) if (all[i]!.split('=')[0] !== all[j]!.split('=')[0] && happens(`${all[i]},${all[j]}`)) want++;
  assert.equal(explore(saga, { maxFaults: 2 }).runs, want);
});

test('only what makes sense without an orchestrator is offered or accepted', () => {
  assert.ok(!simulate(chain(), []).deliveries.some((d) => d.faults.includes('orchestrator-crash')));
  assert.deepEqual(simulate(chain(), parsePlan('one:do:1=orchestrator-crash')).unused, ['one:do:1']);
  assert.ok(!candidates(chain()).some((f) => f.edits.some((e) => e.set === 'step' && e.key === 'onTimeout')));
  assert.ok(candidates(chain()).some((f) => f.title === 'Send the event of one through an outbox'));
  for (const bad of [() => chain(', onTimeout: wait'), () => chain('', 'onOrchestratorCrash: forget')]) assert.throws(bad, (e: Error) => e instanceof SagaError && /no effect in a choreography/.test(e.message));
  assert.equal(describePlan(parsePlan('one:do:2=lost-reply'), 'choreography'), 'one (delivery 2): event lost');
});

test('a second saga can run next to a choreography', () => {
  const saga = chain('', 'other: { turns: step, steps: [{ id: x, service: a, do: n += 10 }] }');
  const run = simulate(saga, parsePlan('two:do:1=other-step'));
  assert.deepEqual(run.trace.filter((e) => e.label.startsWith('Commit')).map((e) => e.step), ['one', 'x', 'two', 'three']);
  assert.ok(explore(sample('course-fixed')).complete);
});
