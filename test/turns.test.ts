import test from 'node:test';
import assert from 'node:assert/strict';
import { candidates, describeCoverage, describePlan, editText, explore, FAULTS, formatPlan, parsePlan, parseSaga, simulate, suggestFixes } from '../src/engine/index.ts';
import { sample, sampleText } from './helpers.ts';

/** Two sagas on a.n, which taking turns can leave half done. */
const pair = (other = 'turns: step', otherStep = '', rule = '{ id: rule, then: "a.n >= 0" }') => parseSaga(`
services: { a: { n: 0 }, b: { n: 0 } }
steps:
  - { id: one, service: a, do: n += 1, undo: n -= 1, retries: 1 }
  - { id: two, service: b, do: n += 1, retries: 0 }
other:
  ${other}
  steps:
    - { id: grab, service: a, do: n += 1, undo: n -= 1 ${otherStep} }
    - { id: take, service: b, do: n += 1 ${otherStep} }
rules:
  - ${rule}
`);

test('a marker lets the other saga send one message, and the rest follows at the end', () => {
  const run = simulate(pair(), parsePlan('two:do:1=other-step'));
  assert.deepEqual(run.unused, []);
  assert.deepEqual(run.trace.filter((e) => e.label.startsWith('Commit')).map((e) => e.step), ['one', 'grab', 'two', 'take']);
  const both = simulate(pair(), parsePlan('one:do:1=other-step,one:do:1=other-step'));
  assert.deepEqual(both.trace.filter((e) => e.label.startsWith('Commit')).map((e) => e.step), ['grab', 'take', 'one', 'two']);
  // The third marker has nothing left to do, and the run says so.
  assert.deepEqual(simulate(pair(), parsePlan('one:do:1=other-step,one:do:1=other-step,two:do:1=other-step')).unused, ['two:do:1=other-step']);
});

test('two sagas can block each other only when they take turns', () => {
  const text = sampleText('trip');
  const rule = 'someone-gets-the-trip';
  const of = (t: string) => explore(parseSaga(t)).rules.find((r) => r.id === rule)!.shortest;
  assert.equal(formatPlan(of(text)!), 'my-room:do:1=other-step,my-car:do:1=other-step');
  assert.equal(of(text.replace('  turns: step', '  turns: whole').replace('maxFaults: 2', 'maxFaults: 0')), null);
  const [fix] = suggestFixes(parseSaga(text), of(text)!, rule);
  assert.equal(fix!.title, 'Move their-car after their-room in the other saga');
  assert.ok(fix!.clears);
  assert.deepEqual(parseSaga(editText(text, fix!.edits)).others[0]!.steps.map((s) => s.id), ['their-room', 'their-car']);
});

test('messages of the other saga fail only when the file asks for it', () => {
  const plan = parsePlan('grab:do:1=duplicate');
  assert.deepEqual(simulate(pair(), plan).unused, ['grab:do:1']);
  const on = pair('{ turns: step, failures: true }'.slice(2, -2).replace(', ', '\n  '));
  assert.deepEqual(simulate(on, plan).unused, []);
  assert.equal(simulate(on, plan).state.get('a.n'), 3);
  const stuck = simulate(on, parsePlan('take:do:1=reject,grab:undo:1=outage'));
  assert.equal(stuck.state.get('other.outcome'), 'stuck');
  assert.equal(stuck.outcome, 'completed');
  // Fixes may then change the other saga as well, and only then.
  const touches = (s: typeof on) => candidates(s).some((f) => f.edits.some((e) => 'step' in e && e.step === 'grab'));
  assert.deepEqual([touches(on), touches(pair())], [true, false]);
});

test('taking turns, each schedule with each set of failures is run once and none is missed', () => {
  // Independent brute force over every way to put up to two markers and one failure.
  for (const failures of [false, true]) {
    const saga = pair(failures ? 'turns: step\n  failures: true' : 'turns: step', failures ? ', retries: 1' : '');
    const mine = ['one:do:1', 'one:do:2', 'one:undo:1', 'one:undo:2', 'two:do:1'];
    const theirs = ['grab:do:1', 'grab:do:2', 'grab:undo:1', 'grab:undo:2', 'grab:undo:3', 'take:do:1', 'take:do:2'];
    const faults = ['', ...[...mine, ...theirs].flatMap((m) => FAULTS.map((f) => `${m}=${f}`))];
    // At most one failure, so the other saga sends at most four messages, and the first saga four.
    const places: string[][] = [[]];
    for (const p of places) if (p.length < 5) for (const m of mine) if (!p.length || mine.indexOf(m) >= mine.indexOf(p[p.length - 1]!)) places.push([...p, m]);
    let want = 0;
    for (const p of places) for (const f of faults) {
      const plan = [...p.map((m) => `${m}=other-step`), f].filter(Boolean).join(',');
      if (simulate(saga, parsePlan(plan), false).unused.length === 0) want++;
    }
    const e = explore(saga, { maxFaults: 1 });
    assert.ok(e.complete);
    assert.equal(e.runs, want, `failures: ${failures}`);
  }
});

test('the coverage sentence says how the sagas were mixed', () => {
  const say = (other: string) => describeCoverage(explore(pair(other), { maxFaults: 0 }));
  assert.match(say('turns: step'), /with the two sagas taking turns in every possible order\.$/);
  assert.match(say('failures: true'), /with the other saga started at every point between two messages and failures in both\.$/);
  assert.equal(describePlan(parsePlan('one:do:1=other-step,one:do:1=other-step,two:do:1=reject')), 'two: refused, and the other saga sends 2 messages just before one');
});

test('a rule checked at every moment sees what the end hides', () => {
  const at = (check: string) => pair('turns: step', '', `{ id: rule, then: "a.n == b.n"${check} }`);
  assert.deepEqual(simulate(at(''), []).broken, []);
  const run = simulate(at(', check: always'), []);
  assert.deepEqual(run.broken, ['rule']);
  const first = run.moments.get('rule')!;
  assert.equal(run.trace[first.event]!.label, 'Commit: n += 1');
  assert.deepEqual([first.state.get('a.n'), first.state.get('b.n')], [1, 0]);
  // The starting data counts too.
  assert.equal(simulate(pair('turns: step', '', '{ id: rule, then: "a.n > 0", check: always }'), []).moments.get('rule')!.event, 0);
  // A step with several changes is one commit, so the state half way is never seen.
  const atomic = parseSaga('services: { a: { x: 0, y: 0 } }\nsteps:\n  - { id: one, service: a, do: x += 1; y += 1 }\nrules:\n  - { id: rule, then: a.x == a.y, check: always }');
  assert.deepEqual(explore(atomic).rules[0]!.shortest, null);
  assert.ok(sample('course').rules.find((r) => r.always)!.text.endsWith('(at every moment)'));
});
