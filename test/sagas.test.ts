import test from 'node:test';
import assert from 'node:assert/strict';
import { candidates, describeCoverage, describePlan, editText, explore, formatPlan, parsePlan, parseSaga, simulate, suggestFixes } from '../src/engine/index.ts';
import { sampleText } from './helpers.ts';

const three = (turns = 'step', extra = '') => parseSaga(`
services: { a: { n: 0 }, b: { n: 0 } }
steps:
  - { id: one, service: a, do: n += 1 }
  - { id: two, service: b, do: n += 1 }
other:
  - { id: ben, turns: ${turns}, steps: same ${extra} }
  - { id: chi, turns: ${turns}, steps: [{ id: x, service: a, do: n += 10 }] }
rules:
  - { id: rule, then: "a.n <= 12 and ben.outcome != stuck and chi.outcome != stuck" }
`);
const order = (plan: string, saga = three()) => simulate(saga, parsePlan(plan)).trace.filter((e) => e.commit).map((e) => e.step).join(' ');

test('several sagas run after the first one unless the plan says otherwise', () => {
  assert.equal(order(''), 'one two ben-one ben-two x');
  assert.equal(order('one:do:1=other-step.chi,two:do:1=other-step.ben'), 'x one ben-one two ben-two');
  // Once the first saga is over, the next one in the file leads.
  assert.equal(order('ben-two:do:1=other-step.chi'), 'one two ben-one x ben-two');
  assert.equal(order('two:do:1=other-starts.ben', three('whole')), 'one ben-one ben-two two x');
  assert.deepEqual(simulate(three(), parsePlan('one:do:1=other-step.dan')).unused, ['one:do:1=other-step.dan']);
});

test('every order of three sagas is run once', () => {
  // Messages 2, 2 and 1 in a fixed order within each saga: 5! / (2! 2! 1!) ways to mix them.
  const e = explore(three(), { maxFaults: 0 });
  assert.equal(e.runs, 30);
  assert.ok(e.complete);
  // As a whole: 3 places for ben, then chi before any message of what leads.
  const seen = new Set<string>();
  const places = ['one', 'two', 'ben-one', 'ben-two'].map((s) => `${s}:do:1`);
  for (const b of ['', ...places]) for (const c of ['', ...places]) for (const flip of [false, true]) {
    const parts = [b && `${b}=other-starts.ben`, c && `${c}=other-starts.chi`].filter(Boolean);
    const plan = (flip ? parts.reverse() : parts).join(',');
    const run = simulate(three('whole'), parsePlan(plan));
    if (!run.unused.length) seen.add(run.trace.filter((x) => x.commit).map((x) => x.step).join());
  }
  assert.equal(explore(three('whole'), { maxFaults: 0 }).runs, seen.size);
  assert.match(describeCoverage(e), /with the three sagas taking turns in every possible order/);
});

test('a copy has its own step ids, its own keys, and the settings of the original', () => {
  const saga = three('step', ', failures: true, name: Ben');
  assert.deepEqual(saga.others[0]!.steps.map((s) => s.id), ['ben-one', 'ben-two']);
  assert.equal(order('ben-one:do:1=duplicate', saga), 'one two ben-one ben-one ben-two x');
  assert.equal(describePlan(parsePlan('one:do:1=other-step.ben,two:do:1=other-starts.chi')), 'no failure at all, and ben sends a message just before one, and chi runs just before two');
});

test('three friends block each other in a circle, and two never do', () => {
  const text = sampleText('circle');
  const e = explore(parseSaga(text));
  const plan = e.rules[0]!.shortest!;
  assert.equal(formatPlan(plan.filter((p) => !p.fault.startsWith('other'))), '');
  const end = simulate(parseSaga(text), plan).state;
  assert.deepEqual(['saga', 'ben', 'chi'].map((k) => end.get(`${k}.outcome`)), ['rolled_back', 'rolled_back', 'rolled_back']);
  // More than one change gives them a common order. Each is offered only after a full search with it.
  assert.ok(suggestFixes(parseSaga(text), plan, 'someone-gets-away')[0]!.clears);
  const fix = candidates(parseSaga(text)).find((f) => f.title === 'Move chi-boat after chi-cabin in chi');
  assert.equal(parseSaga(editText(text, fix!.edits)).others[1]!.steps[0]!.id, 'chi-cabin');
  // Take any one of them away and somebody always gets to go.
  const two = text.replace(/  - id: chi[\s\S]*?(?=rules:)/, '\n').replace(' and chi.outcome == rolled_back', '');
  assert.equal(explore(parseSaga(two)).rules[0]!.shortest, null);
});

test('another saga can do without an orchestrator', () => {
  const saga = parseSaga(`
services: { a: { n: 0 }, b: { n: 0 } }
steps: [{ id: one, service: a, do: n += 1 }]
other:
  - id: ben
    style: choreography
    failures: true
    turns: step
    steps:
      - { id: x, service: a, do: n += 1, undo: n -= 1 }
      - { id: y, service: b, do: n += 1 }
rules: [{ id: rule, then: ben.outcome != stuck }]
`);
  const lost = simulate(saga, parsePlan('x:do:1=lost-reply'));
  assert.deepEqual([lost.outcome, lost.state.get('ben.outcome')], ['completed', 'stuck']);
  assert.equal(simulate(saga, parsePlan('y:do:1=reject')).state.get('ben.outcome'), 'rolled_back');
});

test('the list of sagas is checked', () => {
  const text = sampleText('circle');
  const bad = (a: string | RegExp, b: string) => () => parseSaga(text.replace(a, b));
  assert.throws(bad('id: chi\n', 'id: ben\n'), /Two sagas have the same id/);
  assert.throws(bad('id: chi\n', 'id: saga\n'), /cannot be the id of a saga/);
  assert.throws(bad('id: chi\n', 'id: boat\n'), /cannot be the id of a saga/);
  assert.throws(bad('  - id: chi\n    name', '  - name'), /other 2: id/);
  assert.throws(bad('ben.outcome', 'dan.outcome'), /dan\.outcome/);
});

test('a replayed dead letter can fail too, and is replayed until it gets an answer', () => {
  const saga = parseSaga(sampleText('order-fixed').replace(/^limits:.*$/m, ''));
  const wait = saga.steps.find((s) => s.onTimeout === 'wait')!;
  const next = wait.retries + 2;
  const run = simulate(saga, parsePlan(`${wait.id}:do:1=outage,${wait.id}:do:${next}=crash-before-commit`));
  assert.deepEqual(run.unused, []);
  assert.equal(run.trace.filter((e) => e.label.startsWith('Replay')).length, 2);
  assert.equal(run.outcome, 'completed');
});

test('a delay of any length is tried only when the file asks for it', () => {
  const text = (faults: string) => parseSaga(`
services: { a: { n: 0 }, b: { n: 0 }, c: { n: 0 }, d: { n: 0 } }
faults: [${faults}]
limits: { maxFaults: 1 }
steps:
  - { id: one, service: a, do: n = 1, undo: n = 0, retries: 1 }
  - { id: two, service: b, do: n += 1 }
  - { id: three, service: c, do: n += 1 }
  - { id: four, service: d, do: n += 1 }
rules: [{ id: rule, check: always, then: d.n == 0 or a.n == 1 }]
`);
  const at = (n: number) => simulate(text('delay-any'), parsePlan(`one:do:1=delay-any.${n}`)).trace.findIndex((e) => e.label === 'Late one');
  assert.ok(at(2) < at(3) && at(3) < at(4));
  const e = explore(text('delay-any'));
  const plans = e.runs;
  // One run with no failure. Then one for each message and each number of messages that can still follow it.
  let want = 1;
  const base = simulate(text('delay-any'), []).deliveries;
  for (const d of base) for (let n = 2; n < 20; n++) if (!simulate(text('delay-any'), parsePlan(`${d.address}=delay-any.${n}`)).unused.length) want++;
  assert.equal(plans, want);
  assert.ok(explore(text('duplicate')).runs === 5);
  assert.throws(() => parsePlan('one:do:1=delay-any'), /Cannot read/);
  assert.throws(() => parsePlan('one:do:1=delay-any.0'), /Cannot read/);
});
