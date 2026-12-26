import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { explore, parsePlan, parseSaga, SagaError } from '../src/engine/index.ts';

const file = (o: { services?: string; step?: string; rule?: string; extra?: string } = {}) => `
services: ${o.services ?? '{ a: { n: 0, s: NEW, ok: false } }'}
steps:
  - { id: one, service: a, ${o.step ?? 'do: n += 1'} }
rules:
  - { id: r, then: "${o.rule ?? 'a.n == 1'}" }
${o.extra ?? ''}`;

test('JSON works too', () => {
  const s = parseSaga(JSON.stringify({ services: { a: { n: 0 } }, steps: [{ id: 'x', service: 'a', do: 'n = 3' }], rules: [{ id: 'r', then: 'a.n == 3' }] }));
  assert.equal(s.steps[0]!.effects[0]!.value, 3);
});

test('mistakes are reported in plain words', () => {
  const cases: [string, RegExp][] = [
    ['a: [', /not valid YAML/],
    [file({ step: 'do: n + 1' }), /cannot read "n \+ 1"/],
    [file({ step: 'do: m += 1' }), /no field "m"/],
    [file({ step: 'do: n = PAID' }), /cannot become a string/],
    [file({ step: 'do: s += 1' }), /cannot become a number/],
    [file({ step: 'do: n += 1, idempotant: true' }), /unknown key "idempotant"/],
    [file({ step: 'do: n += 1, onTimeout: undo-too' }), /has no undo/],
    [file({ step: 'do: n += 1, retries: 99' }), /whole number from 0 to 10/],
    [file({ rule: 'a.x == 1' }), /no "a\.x"/],
    [file({ rule: 'a.n' }), /needs a boolean/],
    [file({ rule: 'a.n == NEW' }), /compares a number with a string/],
    [file({ rule: 'a.s > NEW' }), /needs a number/],
    [file({ rule: 'saga.outcome == done' }), /one of completed/],
    [file({ rule: '(a.n == 1' }), /bracket is not closed/],
    [file({ rule: 'a.n == 1 a.n' }), /unexpected/],
    [file({ rule: `${'('.repeat(60)}a.ok` }), /too many nested/],
    [file({ services: '{ saga: { n: 0 } }' }), /cannot be a service name/],
    [file({ services: '{ a: { __proto__x: 0 } }' }), /cannot be a field name/],
    [file({ extra: 'faults: [gremlins]' }), /must be one of/],
    ['services: { a: { n: 0 } }\nsteps: []', /at least one entry/],
  ];
  for (const [text, want] of cases) assert.throws(() => parseSaga(text), (e: Error) => { assert.ok(e instanceof SagaError, String(e)); assert.match(e.message, want); return true; });
  for (const p of ['nonsense', 'one:do:1=boom', 'one:do:1=reject,one:do:1=duplicate']) assert.throws(() => parsePlan(p), SagaError);
});

test('conditions', () => {
  const holds = (rule: string) => { const s = parseSaga(file({ rule })); return s.rules[0]!.holds(s.initial); };
  for (const yes of ['a.n == 0', 'not a.ok', 'a.s == NEW and a.n < 1', "a.s == 'NEW'", 'a.n > 5 or a.n <= 0', 'a.n + 2 - 1 == 1', 'not (a.n == 1 or a.ok)', '-1 < a.n', 'a.ok == false']) assert.equal(holds(yes), true, yes);
  for (const no of ['a.n != 0', 'a.ok', 'a.n > 0 and a.n > 0 or a.ok']) assert.equal(holds(no), false, no);
});

test('the example in the README is valid and passes', () => {
  const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8');
  const example = readme.split('```yaml\n').slice(1).map((b) => b.split('```')[0]!).find((b) => b.includes('services:'))!;
  const result = explore(parseSaga(example));
  assert.ok(result.complete);
  assert.deepEqual(result.rules.filter((r) => r.shortest), []);
});
