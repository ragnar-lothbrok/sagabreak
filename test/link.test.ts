import test from 'node:test';
import assert from 'node:assert/strict';
import { parsePlan } from '../src/engine/index.ts';
import { readLink, writeLink } from '../src/web/link.ts';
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
