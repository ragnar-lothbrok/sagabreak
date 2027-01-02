import test from 'node:test';
import assert from 'node:assert/strict';
import { candidates, editText, explore, FAULTS, formatPlan, parsePlan, parseSaga, simulate } from '../src/engine/index.ts';
import { sample, sampleText } from './helpers.ts';

/** a, then b and c at the same time, then d when both are over. */
const diamond = (o: { top?: string; a?: string; b?: string; c?: string; d?: string; rule?: string } = {}) => parseSaga(`
services: { w: { n: 0 }, x: { n: 0 }, y: { n: 0 }, z: { n: 0 } }
${o.top ?? ''}
steps:
  - { id: a, service: w, do: n += 1, undo: n -= 1, retries: 1 ${o.a ?? ''} }
  - { id: b, service: x, do: n += 1, undo: n -= 1, retries: 1, after: a ${o.b ?? ''} }
  - { id: c, service: y, do: n += 1, undo: n -= 1, retries: 1, after: a ${o.c ?? ''} }
  - { id: d, service: z, do: n += 1, retries: 0, after: [b, c] ${o.d ?? ''} }
rules:
  - { id: rule, then: "${o.rule ?? 'w.n <= 1'}" }
`);
const commits = (r: ReturnType<typeof simulate>) => r.trace.filter((e) => e.commit).map((e) => (e.commit === 'undo' ? `-${e.step}` : e.step)).join(' ');
const counts = (r: ReturnType<typeof simulate>) => ['w.n', 'x.n', 'y.n', 'z.n'].map((k) => r.state.get(k));

test('steps that run at the same time can go in either order, and the next one waits for both', () => {
  assert.equal(commits(simulate(diamond(), [])), 'a b c d');
  const swapped = simulate(diamond(), parsePlan('b:do:1=ahead.c'));
  assert.equal(commits(swapped), 'a c b d');
  assert.deepEqual(swapped.unused, []);
  // c gets in between two tries of b.
  assert.equal(commits(simulate(diamond(), parsePlan('b:do:1=crash-before-commit,b:do:2=ahead.c'))), 'a c b d');
  // d is not running yet, so it cannot go first, and the run says so.
  assert.deepEqual(simulate(diamond(), parsePlan('b:do:1=ahead.d')).unused, ['b:do:1=ahead.d']);
});

test('time runs next to each other for parallel steps', () => {
  const run = simulate(diamond({ b: ', takes: 5', c: ', takes: 8' }), []);
  assert.equal(run.state.get('saga.seconds'), 10);
});

test('a refusal lets what is already on its way finish, and then undoes it all, newest first', () => {
  assert.equal(commits(simulate(diamond(), parsePlan('b:do:1=reject'))), 'a c -c -a');
  assert.equal(commits(simulate(diamond(), parsePlan('b:do:1=ahead.c,c:do:1=reject'))), 'a b -b -a');
  assert.equal(commits(simulate(diamond(), parsePlan('d:do:1=reject'))), 'a b c -c -b -a');
  assert.equal(commits(simulate(diamond(), parsePlan('b:do:1=ahead.c,d:do:1=reject'))), 'a c b -b -c -a');
});

test('a step is left out when its condition is false, and is not undone', () => {
  const off = simulate(diamond({ b: ', when: w.n == 5' }), []);
  assert.equal(commits(off), 'a c d');
  assert.deepEqual(off.trace.filter((e) => e.skipped).map((e) => e.label), ['b is skipped']);
  assert.equal(off.outcome, 'completed');
  assert.equal(commits(simulate(diamond({ b: ', when: w.n == 5' }), parsePlan('d:do:1=reject'))), 'a c -c -a');
  assert.equal(commits(simulate(diamond({ b: ', when: w.n == 1' }), [])), 'a b c d');
  // The choice between two ways on.
  const either = (n: number) => commits(simulate(diamond({ b: `, when: w.n == ${n}`, c: `, when: w.n != ${n}` }), []));
  assert.deepEqual([either(1), either(2)], ['a b d', 'a c d']);
});

test('the same shape works without an orchestrator', () => {
  const of = (plan: string, o = {}) => simulate(diamond({ top: 'style: choreography', ...o }), parsePlan(plan));
  assert.equal(commits(of('')), 'a b c d');
  assert.equal(commits(of('b:do:1=ahead.c')), 'a c b d');
  assert.equal(of('').outcome, 'completed');
  for (const plan of ['b:do:1=reject', 'c:do:1=reject', 'd:do:1=reject', 'a:do:1=reject', 'b:do:1=ahead.c,b:do:1=reject']) {
    const r = of(plan);
    assert.equal(r.outcome, 'rolled_back', plan);
    assert.deepEqual(r.unused, []);
    if (plan === 'd:do:1=reject' || plan === 'a:do:1=reject') assert.deepEqual(counts(r), [0, 0, 0, 0], plan);
  }
  // The undo can overtake the step, which a key on both sides makes safe.
  const keys = ', idempotent: true, undoIdempotent: true';
  const e = explore(diamond({ top: 'style: choreography\ndeadLetters: replay\nlimits: { maxFaults: 1 }\nfaults: [reject, duplicate, crash-before-commit, outage]', a: keys, b: keys, c: keys, d: ', idempotent: true', rule: 'saga.outcome == completed or w.n + x.n + y.n + z.n == 0' }));
  assert.ok(e.complete && e.parallel);
  assert.equal(e.rules[0]!.shortest, null);
  assert.equal(commits(of('', { c: ', when: w.n == 9' })), 'a b d');
});

test('each order with each set of failures is run once and none is missed', () => {
  // Independent brute force: every list of markers in message order, with at most one failure.
  for (const style of ['orchestration', 'choreography']) {
    const saga = diamond({ top: `style: ${style}` });
    const e = explore(saga, { maxFaults: 1 });
    assert.ok(e.complete);
    const messages = ['a', 'b', 'c'].flatMap((s) => [1, 2, 3, 4].flatMap((n) => [`${s}:do:${n}`, `${s}:undo:${n}`])).concat('d:do:1', 'd:do:2', 'd:do:3');
    const names = ['a', 'b', 'c', 'd'].flatMap((s) => (style === 'choreography' ? [s, `${s}/undo`] : [s]));
    const seen = new Set<string>();
    let want = 0;
    for (const f of ['', ...messages.flatMap((m) => FAULTS.map((x) => `${m}=${x}`))]) {
      // Grow the markers one at a time. A run is told apart by what happened, so the same order is counted once.
      const todo = [f], done = new Set<string>();
      while (todo.length) {
        const plan = todo.pop()!;
        if (done.has(plan)) continue;
        done.add(plan);
        const run = simulate(saga, parsePlan(plan), true);
        const open = run.unused.filter((u) => u.includes('='));
        if (open.length) continue;
        if (!run.unused.length) {
          const key = `${f}#${run.deliveries.map((d) => d.address).join()}`;
          if (!seen.has(key)) { seen.add(key); want++; }
        }
        for (const d of run.deliveries) for (const n of names) {
          const next = [...plan.split(',').filter(Boolean), `${d.address}=ahead.${n}`]
            .sort((p, q) => (p.split('=')[0]! < q.split('=')[0]! ? -1 : p.split('=')[0] === q.split('=')[0] ? 0 : 1)).join(',');
          // Not limited to what the engine says can go first. What cannot is reported as unused, and dropped above.
          todo.push(next);
        }
      }
    }
    assert.equal(e.runs, want, style);
  }
});

test('waiting for the answer is offered as a fix, and it clears the sample', () => {
  const text = sampleText('party');
  const e = explore(parseSaga(text), { maxFaults: 1 });
  assert.equal(formatPlan(e.rules[0]!.shortest!), 'hire-tent:do:1=reject');
  const fix = candidates(parseSaga(text)).find((f) => f.pattern === 'one after the other' && f.title.includes('order-food'))!;
  assert.equal(fix.title, 'Start order-food only after hire-tent and book-band');
  const fixed = parseSaga(editText(text, fix.edits));
  assert.deepEqual(fixed.steps.find((s) => s.id === 'order-food')!.after, ['hire-tent', 'book-band']);
  assert.ok(explore(fixed, { maxFaults: 1 }).rules.every((r) => !r.shortest));
  assert.ok(sample('party-fixed').steps.some((s) => s.after?.length === 2));
});

test('what after and when may say is checked', () => {
  assert.throws(() => diamond({ b: 'x' }), /./);
  assert.throws(() => diamond({ top: 'x: 1' }), /unknown key/);
  const bad = (from: string, to: string) => () => parseSaga(sampleText('party').replace(from, to));
  assert.throws(bad('after: book-garden', 'after: order-food'), /is not a step above it/);
  assert.throws(bad('after: book-garden', 'after: hire-tent'), /is not a step above it/);
  assert.throws(bad('when: garden.rain == 1', 'when: garden.sun == 1'), /no "garden.sun"/);
  assert.throws(bad('when: garden.rain == 1', 'when: saga.seconds > 3'), /checked at the end/);
});
