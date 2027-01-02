import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as engine from '../src/engine/index.ts';
import { sample } from './helpers.ts';

const dir = new URL('../docs/', import.meta.url);
const read = (name: string) => readFileSync(new URL(name, dir), 'utf8');
const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8');
const pages = readdirSync(dir).filter((f) => f.endsWith('.html'));
const has = (page: string, word: string) => assert.ok(read(page).includes(`<code>${word}`), `docs/${page} does not mention ${word}`);

test('the file format page lists every key, failure and limit', () => {
  for (const k of [...engine.ROOT_KEYS, ...engine.STEP_KEYS, ...engine.OTHER_KEYS, ...engine.RULE_KEYS, ...engine.TIME_KEYS, 'saga.seconds', ...engine.OTHER_STEP_KEYS, ...engine.FAULTS, 'maxFaults', 'maxRuns', 'other.outcome']) has('format.html', k);
  for (const page of ['format.html', 'index.html']) assert.ok(read(page).includes(`${engine.FAULTS.length === 9 ? 'nine' : engine.FAULTS.length}`), `docs/${page} does not say how many failures there are`);
  const text = read('format.html');
  const L = engine.LIMITS;
  for (const n of [`1 to ${L.steps}`, `1 to ${L.services}`, `1 to ${L.rules}`, `0 to ${L.retries}`, `0 to ${L.maxFaults}, default ${engine.DEFAULTS.maxFaults}`, `1 to ${L.maxRuns.toLocaleString('en-US')}, default ${engine.DEFAULTS.maxRuns.toLocaleString('en-US')}`]) assert.ok(text.includes(n), `docs/format.html does not say "${n}"`);
});

test('the command line page lists every option', () => {
  const options = new Set(readFileSync(new URL('../src/cli.ts', import.meta.url), 'utf8').match(/'--[a-z]{2}[a-z-]*'/g)!.map((o) => o.slice(1, -1)));
  options.delete('--help');
  assert.ok(options.size >= 6);
  for (const o of options) has('cli.html', o);
  assert.ok(read('cli.html').includes(`=${engine.OTHER_STARTS}</code>`) && read('cli.html').includes(`=${engine.OTHER_STEP}</code>`), 'docs/cli.html does not show how a plan places the other saga');
});

test('the engine page lists every export, and nothing that is gone', () => {
  for (const name of Object.keys(engine)) has('engine.html', name);
  const table = read('engine.html').split('<h2>Reading a saga</h2>')[1]!;
  for (const m of table.matchAll(/<td><code>([A-Za-z_]+)[(<]/g)) assert.ok(m[1]! in engine, `docs/engine.html lists ${m[1]}, which the engine does not export`);
});

test('the docs load nothing from outside and their links resolve', () => {
  assert.ok(pages.includes('index.html'));
  for (const page of pages) {
    const text = read(page);
    assert.doesNotMatch(text, /<script|<iframe|@import|url\(|style="/, `${page} must stay plain HTML`);
    assert.deepEqual([...text.matchAll(/<link rel="(?!canonical)[a-z]+" href="([^"]+)"/g)].map((m) => m[1]), ['favicon.svg', 'theme.css', 'style.css']);
    for (const [, src] of text.matchAll(/<img[^>]*src="([^"]+)"/g)) assert.ok(/^diagrams\/[a-z-]+\.svg$/.test(src!) && existsSync(new URL(src!, dir)), `${page} shows ${src}`);
    for (const [, href] of text.matchAll(/<a[^>]*href="([^"]+)"/g)) {
      if (href!.startsWith('https://') || href === '../') continue;
      const [file, anchor] = href!.split('#') as [string, string | undefined];
      assert.ok(existsSync(new URL(file, dir)), `${page} links to ${href}`);
      if (anchor) assert.ok(read(file).includes(`id="${anchor}"`), `${page} links to ${href}`);
    }
  }
});

test('the example on the overview page is real output', () => {
  const saga = sample('wallet');
  const e = engine.explore(saga), rule = e.rules[0]!;
  const text = read('index.html');
  for (const line of [engine.describeCoverage(e), `shortest: ${engine.describePlan(rule.shortest!)}`, `ends with: ${engine.describeEnd(saga, engine.simulate(saga, rule.shortest!), rule.id)}`]) assert.ok(text.includes(line), `docs/index.html does not say "${line}"`);
});

test('every diagram can be edited, shown, and matches what the script draws', () => {
  const folder = new URL('diagrams/', dir);
  const names = readdirSync(folder).filter((f) => f.endsWith('.drawio')).map((f) => f.slice(0, -7));
  assert.ok(names.length >= 4);
  const files = names.flatMap((n) => [`${n}.drawio`, `${n}.svg`]);
  const old = files.map((f) => readFileSync(new URL(f, folder), 'utf8'));
  const out = mkdtempSync(join(tmpdir(), 'sagabreak-'));
  try {
    execFileSync(process.execPath, [fileURLToPath(new URL('make.mjs', folder)), out]);
    files.forEach((f, i) => assert.equal(readFileSync(join(out, f), 'utf8'), old[i], `${f} is out of date. Run npm run diagrams.`));
  } finally { rmSync(out, { recursive: true }); }
  for (const n of names) assert.ok(readme.includes(`docs/diagrams/${n}.svg`), `README.md does not show ${n}`);
});

test('the walk-through in the README works as written', () => {
  const guide = readme.split('## How to use it')[1]!.split('\n## ')[0]!;
  const saga = engine.parseSaga([...guide.matchAll(/```yaml\n([\s\S]*?)```/g)].map((m) => m[1]).join('\n'));
  const plan = /--plan "([^"]+)"/.exec(guide)![1]!;
  const rule = engine.explore(saga).rules.find((r) => r.id === 'charged-once')!;
  assert.equal(engine.formatPlan(rule.shortest!), plan);
  assert.ok(engine.simulate(saga, engine.parsePlan(plan)).broken.includes('charged-once'));
  const anchors = new Set([...readme.matchAll(/^#{2,3} (.+)$/gm)].map((m) => m[1]!.toLowerCase().replace(/[^a-z0-9 -]/g, '').replace(/ /g, '-')));
  for (const [, a] of readme.matchAll(/\]\(#([^)]+)\)/g)) assert.ok(anchors.has(a!), `README.md links to #${a}`);
  for (const k of [...engine.ROOT_KEYS, ...engine.STEP_KEYS, ...engine.OTHER_KEYS, ...engine.FAULTS]) assert.ok(readme.includes(k), `README.md does not mention ${k}`);
});
