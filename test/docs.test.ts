import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import * as engine from '../src/engine/index.ts';

const dir = new URL('../docs/', import.meta.url);
const read = (name: string) => readFileSync(new URL(name, dir), 'utf8');
const pages = readdirSync(dir).filter((f) => f.endsWith('.html'));
const has = (page: string, word: string) => assert.ok(read(page).includes(`<code>${word}`), `docs/${page} does not mention ${word}`);

test('the file format page lists every key, failure and limit', () => {
  for (const k of [...engine.ROOT_KEYS, ...engine.STEP_KEYS, ...engine.FAULTS, 'maxFaults', 'maxRuns']) has('format.html', k);
  const text = read('format.html');
  const L = engine.LIMITS;
  for (const n of [`1 to ${L.steps}`, `1 to ${L.services}`, `1 to ${L.rules}`, `0 to ${L.retries}`, `0 to ${L.maxFaults}, default ${engine.DEFAULTS.maxFaults}`, `1 to ${L.maxRuns.toLocaleString('en-US')}, default ${engine.DEFAULTS.maxRuns.toLocaleString('en-US')}`]) assert.ok(text.includes(n), `docs/format.html does not say "${n}"`);
});

test('the command line page lists every option', () => {
  const options = new Set(readFileSync(new URL('../src/cli.ts', import.meta.url), 'utf8').match(/'--[a-z]{2}[a-z-]*'/g)!.map((o) => o.slice(1, -1)));
  options.delete('--help');
  assert.ok(options.size >= 6);
  for (const o of options) has('cli.html', o);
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
    assert.doesNotMatch(text, /<script|<img|<iframe|@import|url\(|style="/, `${page} must stay plain HTML`);
    assert.deepEqual([...text.matchAll(/<link[^>]*href="([^"]+)"/g)].map((m) => m[1]), ['style.css']);
    for (const [, href] of text.matchAll(/<a[^>]*href="([^"]+)"/g)) {
      if (href!.startsWith('https://') || href === '../') continue;
      const [file, anchor] = href!.split('#') as [string, string | undefined];
      assert.ok(existsSync(new URL(file, dir)), `${page} links to ${href}`);
      if (anchor) assert.ok(read(file).includes(`id="${anchor}"`), `${page} links to ${href}`);
    }
  }
});
