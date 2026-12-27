import test from 'node:test';
import assert from 'node:assert/strict';
import { parsePlan } from '../src/engine/index.ts';
import { readLink, writeLink } from '../src/web/link.ts';
import { fileName, nameIn } from '../src/web/save.ts';
import { sampleText } from './helpers.ts';

test('a link brings back the same saga, failures and limits', () => {
  const plan = parsePlan('charge-card:do:1=lost-reply,charge-card:do:2=reject');
  const full = { text: `${sampleText('order')}# नमस्ते + / = &`, maxFaults: 2, maxRuns: 1000, rule: 'paid-means-reserved', plan };
  assert.deepEqual(readLink(writeLink(full)), full);
  const link = writeLink({ sample: 'order', plan });
  assert.match(link, /^#sample=order&plan=charge-card:do:1=lost-reply,/);
  assert.deepEqual(readLink(link).plan, plan);
  assert.deepEqual(readLink(writeLink({ sample: 'order', plan: [] })).plan, []);
  assert.throws(() => readLink('#saga=@@@'), /damaged/);
  assert.throws(() => readLink('#plan=x'), /Cannot read/);
});

test('a link keeps the point where the other saga starts', () => {
  const plan = parsePlan('charge-asha:do:1=other-starts,charge-asha:do:1=reject');
  const link = writeLink({ sample: 'spend', plan });
  assert.match(link, /plan=charge-asha:do:1=other-starts,charge-asha:do:1=reject$/);
  assert.deepEqual(readLink(link).plan, plan);
});

test('the saved file is named after the saga, with nothing a file system could trip on', () => {
  assert.equal(fileName(nameIn(sampleText('wallet-fixed'))), 'wallet-transfer-fixed.yaml');
  assert.equal(fileName(nameIn('services: {}')), 'saga.yaml');
  assert.equal(fileName('../../etc/passwd'), 'etc-passwd.yaml');
  assert.equal(fileName('  Caf\u00e9 "order" \\ : * ? '), 'cafe-order.yaml');
  assert.equal(fileName('\u0928\u092e\u0938\u094d\u0924\u0947'), 'saga.yaml');
  assert.equal(fileName('x'.repeat(300)).length, 65);
  assert.equal(nameIn('# name: no\nname: "Ship an order"  # title\nsteps: []'), 'Ship an order');
  assert.equal(nameIn('other:\n  name: inner'), '');
});
