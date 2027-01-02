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
    [file({ extra: 'style: chaos' }), /style must be one of: orchestration, choreography/],
    [file({ extra: 'other: { turns: two, steps: [] }' }), /other\.turns must be one of: whole, step/],
    [file({ extra: 'onOrchestratorCrash: reboot' }), /onOrchestratorCrash must be one of: resume, forget/],
    [file({ step: 'do: n += 1, requires: b.n > 0' }), /no "b\.n"/],
    [file({ step: 'do: n += 1, requires: a.n' }), /needs a boolean/],
    [file({ step: 'do: n += 1, requires: saga.outcome == stuck' }), /only be used in rules/],
    [file({ services: '{ a: { n: 0 }, b: { n: 0 } }', step: 'do: n += 1, requires: b.n == 0' }), /can only check its own fields/],
    [file({ rule: 'other.outcome == completed' }), /only when the file has an "other" saga/],
    [file({ extra: 'other: { steps: [] }' }), /other\.steps must be a list/],
    [file({ extra: 'other: { steps: [{ id: x, service: a, do: n += 1, retries: 1 }] }' }), /other: step 1 has an unknown key "retries"/],
    [file({ extra: 'other: { steps: [{ id: one, service: a, do: n += 1 }] }' }), /same id/],
    [file({ extra: 'other: { steps: [{ id: x, service: a, do: n += 1 }], when: now }' }), /other has an unknown key "when"/],
    [file({ services: '{ other: { n: 0 }, a: { n: 0 } }', extra: 'other: { steps: [{ id: x, service: a, do: n += 1 }] }' }), /cannot have a service called "other"/],
    [file({ rule: 'other.outcome == done', extra: 'other: { steps: [{ id: x, service: a, do: n += 1 }] }' }), /other\.outcome is one of completed/],
  ];
  for (const [text, want] of cases) assert.throws(() => parseSaga(text), (e: Error) => { assert.ok(e instanceof SagaError, String(e)); assert.match(e.message, want); return true; });
  for (const p of ['nonsense', 'one:do:1=boom', 'one:do:1=reject,one:do:1=duplicate', 'one:do:1=other-starts,one:do:2=other-starts']) assert.throws(() => parsePlan(p), SagaError);
  assert.equal(parsePlan('one:do:1=other-starts,one:do:1=reject').length, 2);
  // "other" stays an ordinary service name in a file without a second saga.
  assert.equal(parseSaga(file({ services: '{ other: { n: 0 }, a: { n: 0 } }' })).services[0], 'other');
  const two = parseSaga(file({ rule: 'other.outcome == completed', extra: 'other: { steps: [{ id: x, service: a, do: n += 1, requires: a.n < 9 }] }' }));
  assert.deepEqual([two.others[0]!.name, two.others[0]!.steps[0]!.requires!.text, two.onOrchestratorCrash], ['Other saga', 'a.n < 9', 'resume']);
});

test('a rule can be checked at every moment, but then there is no outcome to read', () => {
  const rule = (r: string) => parseSaga(file().replace(/- \{ id: r, .*\}/, `- { id: r, ${r} }`));
  assert.equal(rule('then: a.n >= 0, check: always').rules[0]!.always, true);
  assert.equal(rule('then: a.n >= 0').rules[0]!.always, false);
  assert.throws(() => rule('then: saga.outcome != stuck, check: always'), /checked at the end/);
  assert.throws(() => rule('then: a.n >= 0, check: sometimes'), /check must be one of: end, always/);
  // Retry settings are allowed in the other saga once its messages can fail.
  const other = (f: string) => file({ extra: `other: { ${f}steps: [{ id: x, service: a, do: n += 1, retries: 4 }] }` });
  assert.equal(parseSaga(other('failures: true, ')).others[0]!.steps[0]!.retries, 4);
  assert.throws(() => parseSaga(other('')), /unknown key "retries"/);
});

test('conditions', () => {
  const holds = (rule: string) => { const s = parseSaga(file({ rule })); return s.rules[0]!.holds(s.initial); };
  for (const yes of ['a.n == 0', 'not a.ok', 'a.s == NEW and a.n < 1', "a.s == 'NEW'", 'a.n > 5 or a.n <= 0', 'a.n + 2 - 1 == 1', 'not (a.n == 1 or a.ok)', '-1 < a.n', 'a.ok == false']) assert.equal(holds(yes), true, yes);
  for (const no of ['a.n != 0', 'a.ok', 'a.n > 0 and a.n > 0 or a.ok']) assert.equal(holds(no), false, no);
});

test('the example in the README is valid and passes', () => {
  const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8');
  const example = readme.split('```yaml\n').slice(1).map((b) => b.split('```')[0]!).find((b) => ['services:', 'steps:', 'rules:'].every((k) => b.includes(k)))!;
  const result = explore(parseSaga(example));
  assert.ok(result.complete);
  assert.deepEqual(result.rules.filter((r) => r.shortest), []);
});
