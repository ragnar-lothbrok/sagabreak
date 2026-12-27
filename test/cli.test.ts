import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const cli = (args: string[], input = '') => spawnSync(process.execPath, ['src/cli.ts', ...args], { cwd: root, encoding: 'utf8', input });

test('exit codes', () => {
  const codes: [string[], number][] = [
    [['check', 'samples/order.yaml'], 1],
    [['check', 'samples/order-fixed.yaml'], 0],
    [['check', 'samples/order-fixed.yaml', '--max-runs', '50'], 0],
    [['check', 'samples/order-fixed.yaml', '--max-runs=50', '--strict'], 3],
    [['check', 'samples/missing.yaml'], 2],
    [['check', 'samples/order.yaml', '--max-faults', 'x'], 2],
    [['check', 'samples/order.yaml', '--nope'], 2],
    [['nope'], 2], [[], 2], [['help'], 0],
    [['replay', 'samples/order.yaml'], 0],
    [['replay', 'samples/order.yaml', '--plan', 'charge-card:do:1=duplicate'], 1],
    [['check', 'samples/spend.yaml'], 1],
    [['check', 'samples/spend-fixed.yaml', '--strict'], 0],
    [['replay', 'samples/spend.yaml', '--plan', 'charge-asha:do:1=reject'], 0],
    [['replay', 'samples/spend.yaml', '--plan', 'charge-asha:do:1=other-starts,charge-asha:do:1=reject'], 1],
    [['replay', 'samples/spend.yaml', '--plan', 'pay-ben:do:1=other-starts,charge-asha:do:1=other-starts'], 2],
  ];
  for (const [args, code] of codes) { const r = cli(args); assert.equal(r.status, code, `${args.join(' ')}\n${r.stdout}${r.stderr}`); }
  assert.equal(cli(['check', '-'], 'nonsense').status, 2);
});

test('the report always says how much was explored', () => {
  assert.match(cli(['check', 'samples/order-fixed.yaml']).stdout, /Explored [\d,]+ runs: every combination of up to 3 failures[\s\S]*not proof/);
  assert.match(cli(['check', 'samples/order-fixed.yaml', '--max-runs', '50']).stdout, /Stopped at the limit of 50 runs/);
  const json = JSON.parse(cli(['check', 'samples/wallet.yaml', '--json', '--fixes']).stdout);
  assert.equal(json.ok, false);
  assert.equal(json.complete, true);
  assert.equal(json.rules[0].shortest, 'give-to-ben:do:1=lost-reply');
  assert.ok(json.rules[0].fixes.length);
});

test('the output shown in the README is the real output', () => {
  const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8');
  const shown = /```\n(Wallet transfer\n[\s\S]*?)```/.exec(readme)![1]!;
  assert.equal(cli(['check', 'samples/wallet.yaml', '--fixes']).stdout, shown);
});

test('the report says when a second saga was part of the search', () => {
  const out = cli(['check', 'samples/spend.yaml']).stdout;
  assert.match(out, /every combination of up to 3 failures, with the other saga started at every point between two messages\./);
  assert.match(out, /shortest: charge-asha: refused, and the other saga runs just before charge-asha/);
  assert.doesNotMatch(cli(['check', 'samples/wallet.yaml']).stdout, /other saga/);
  const json = JSON.parse(cli(['check', 'samples/spend.yaml', '--json']).stdout);
  assert.equal(json.withOther, true);
  const replay = cli(['replay', 'samples/wallet.yaml', '--plan', 'give-to-ben:do:1=other-starts']).stdout;
  assert.match(replay, /never happened[\s\S]*give-to-ben:do:1=other-starts/);
});

test('replay takes standard input and --json', () => {
  const saga = readFileSync(new URL('../samples/wallet.yaml', import.meta.url), 'utf8');
  const r = cli(['replay', '-', '--json', '--plan', 'give-to-ben:do:1=lost-reply'], saga);
  assert.equal(r.status, 1);
  assert.deepEqual(JSON.parse(r.stdout).broken, ['no-money-made-or-lost']);
});
