import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { JSDOM } from 'jsdom';
import { sampleText } from './helpers.ts';

const root = fileURLToPath(new URL('..', import.meta.url));
// Bundled here, so the test never looks at an old dist/.
const script = (await build({ absWorkingDir: root, entryPoints: ['src/web/main.ts'], bundle: true, write: false, format: 'iife', target: 'es2022', loader: { '.yaml': 'text' }, logLevel: 'silent' })).outputFiles[0]!.text;
const html = readFileSync(new URL('../src/web/index.html', import.meta.url), 'utf8');

async function open(hash = '') {
  const dom = new JSDOM(html, { url: `https://example.test/${hash}`, runScripts: 'outside-only', pretendToBeVisual: true });
  const w = dom.window;
  const saved: { name: string; text: Promise<string> }[] = [];
  let blob: Blob;
  // The few things jsdom does not have.
  Object.assign(w, { TextEncoder, TextDecoder, Blob });
  w.Element.prototype.scrollIntoView = () => {};
  w.URL.createObjectURL = (b) => { blob = b as Blob; return 'blob:test'; };
  w.URL.revokeObjectURL = () => {};
  w.HTMLAnchorElement.prototype.click = function () { saved.push({ name: this.download, text: blob.text() }); };
  const errors: unknown[] = [];
  w.addEventListener('error', (e) => errors.push(e.error));
  w.eval(script);
  const $ = (id: string) => w.document.getElementById(id)!;
  const text = (id: string) => $(id).textContent!;
  const until = async (what: string, ok: () => boolean) => {
    for (let i = 0; i < 1200; i++) { if (ok()) return; await new Promise((r) => setTimeout(r, 25)); }
    assert.fail(`The page never showed: ${what}`);
  };
  const button = (label: string) => [...w.document.querySelectorAll('button')].find((b) => b.textContent === label)!;
  const choose = (id: string, value: string) => { const s = $(id) as HTMLSelectElement; s.value = value; s.dispatchEvent(new w.Event('change')); };
  const settled = () => until('tested fixes', () => /Explored|Stopped/.test(text('coverage')) && !/Trying changes/.test(text('fixes')));
  await settled();
  return { w, $, text, until, button, choose, settled, saved, errors, close: () => { assert.deepEqual(errors, []); w.close(); } };
}

test('the page opens with a result, plays it back and applies a fix', async () => {
  const p = await open('#sample=wallet');
  assert.match(p.text('coverage'), /Explored [\d,]+ runs: every combination of up to 3 failures\. 2 of 2 rules can break\./);
  assert.match(p.text('verdict'), /no-money-made-or-lost is broken \(asha\.balance is 100, ben\.balance is 50\)/);
  const before = p.text('position');
  assert.match(before, /^(\d+) of \1$/, 'it opens on the end of the run');
  p.$('prev').click();
  assert.notEqual(p.text('position'), before);
  assert.ok(p.$('diagram').querySelectorAll('g.ev').length > 5);
  p.button('Apply and run again').click();
  await p.until('the comparison', () => !p.$('compare').hidden);
  assert.match(p.text('compare'), /Applied: Keep retrying give-to-ben until it answers/);
  assert.match(p.text('compare'), /broke before, held in every run now/);
  p.close();
});

test('the tiles show what each step has been through', async () => {
  const p = await open('#sample=order&plan=send-parcel:do:1=reject');
  const tiles = () => [...p.$('tiles').querySelectorAll('.tiles button')];
  const dots = (b: Element) => [...b.querySelectorAll('.pips')].map((g) => g.querySelectorAll('circle').length);
  assert.deepEqual(tiles().map((b) => b.querySelector('.word')!.textContent), ['undone', 'undone', 'nothing saved', 'not started']);
  assert.deepEqual(tiles().map(dots), [[1, 1], [1, 1], [0, 0], [0, 0]]);
  assert.match(tiles()[2]!.textContent!, /refused/);
  assert.match(p.text('tiles'), /rolled back/);
  p.$('first').click();
  assert.ok(tiles().every((b) => /not started|nothing saved/.test(b.textContent!)));
  assert.match(p.text('tiles'), /running/);
  (tiles()[2] as HTMLButtonElement).click();
  assert.match(p.text('now'), /send-parcel/);
  p.$('last').click();
  // A duplicate without a key: done twice, and said so.
  p.choose('sample', 'order');
  await p.until('the duplicate', () => /done twice/.test(p.text('tiles')));
  p.close();
  const two = await open('#sample=trip');
  assert.equal(two.$('tiles').querySelectorAll('.lane').length, 2);
  two.close();
});

test('parallel steps, skipped steps and several sagas are shown and can be reordered', async () => {
  const p = await open('#sample=party&plan=');
  const option = () => [...p.w.document.querySelectorAll('option')].find((o) => o.textContent === 'order-food goes first')!;
  assert.ok(option());
  const add = option().closest('select')!;
  add.value = option().value;
  add.dispatchEvent(new p.w.Event('change'));
  assert.match(p.text('plan'), /order-food goes before hire-tent/);
  const before = (a: string, b: string) => p.text('diagram').indexOf(a) < p.text('diagram').indexOf(b);
  assert.ok(before('order-food', 'hire-tent'));
  assert.match(p.text('tiles'), /after book-garden/);
  p.close();
  const dry = await open(`#saga=${Buffer.from(sampleText('party').replace('rain: 1', 'rain: 0')).toString('base64url')}&plan=`);
  assert.match(dry.text('tiles'), /skipped/);
  dry.close();
  const many = await open('#sample=circle');
  assert.equal(many.$('tiles').querySelectorAll('.lane').length, 3);
  assert.match(many.text('plan'), /sends a message just before/);
  many.close();
});

test('a saga file can be opened, and a file that is too long is refused', async () => {
  const p = await open('#sample=wallet');
  const input = p.$('file') as HTMLInputElement;
  const give = (name: string, text: string) => {
    const file = new p.w.File([text], name);
    Object.assign(file, { text: async () => text });
    Object.defineProperty(input, 'files', { configurable: true, value: [file] });
    input.dispatchEvent(new p.w.Event('change'));
  };
  give('mine.yaml', sampleText('order-fixed').replace(/^name: .*/m, 'name: From a file'));
  await p.until('the file', () => /From a file/.test(p.text('tiles')));
  await p.settled();
  assert.equal(p.saved.length, 0);
  give('broken.yaml', 'steps: 3');
  await p.until('the mistake', () => !p.$('error').hidden);
  const before = (p.$('text') as HTMLTextAreaElement).value;
  give('long.yaml', 'x'.repeat(200_001));
  await p.until('the refusal', () => /at most 200 kB/.test(p.text('error')));
  assert.equal((p.$('text') as HTMLTextAreaElement).value, before);
  p.close();
});

test('the saved file is exactly what is in the box', async () => {
  const p = await open('#sample=wallet-fixed');
  p.$('save').click();
  assert.equal(p.saved[0]!.name, 'wallet-transfer-fixed.yaml');
  assert.equal(await p.saved[0]!.text, sampleText('wallet-fixed'));
  p.close();
});

test('a mistake in the text is shown, and editing warns that the results are old', async () => {
  const p = await open('#sample=wallet');
  const box = p.$('text') as HTMLTextAreaElement;
  box.value = box.value.replace('idempotent: true', 'idempotant: true');
  box.dispatchEvent(new p.w.Event('input'));
  assert.match(p.text('coverage'), /You changed the saga/);
  assert.equal(p.$('changed').hidden, false);
  assert.equal(p.text('fixes'), '');
  p.$('find').click();
  await p.until('the error', () => !p.$('error').hidden);
  assert.match(p.text('error'), /unknown key "idempotant"/);
  assert.equal(p.$('play').hidden, true);
  p.close();
});

test('a link opens the same run, and a damaged one says so', async () => {
  const plan = 'my-room:do:1=other-step,my-car:do:1=other-step';
  const p = await open(`#sample=trip&failures=1&runs=1000&plan=${plan}`);
  assert.match(p.text('plan'), /the other saga sends a message just before my-room/);
  assert.match(p.text('verdict'), /someone-gets-the-trip is broken/);
  assert.ok(p.w.location.hash.includes(plan));
  p.close();
  const dom = new JSDOM(html, { url: 'https://example.test/#saga=@@@', runScripts: 'outside-only' });
  Object.assign(dom.window, { TextEncoder, TextDecoder });
  dom.window.eval(script);
  assert.match(dom.window.document.getElementById('error')!.textContent!, /damaged/);
  dom.window.close();
});

test('a choreography is drawn and worded without an orchestrator', async () => {
  const p = await open('#sample=course&plan=hold-place:do:1=lost-reply');
  const lanes = [...p.$('diagram').querySelectorAll('.heads text')].map((t) => t.textContent);
  assert.deepEqual(lanes, ['caller', 'course', 'bank', 'mail']);
  assert.match(p.text('plan'), /hold-place: event lost/);
  assert.doesNotMatch(p.text('diagram') + p.text('now') + p.text('plan'), /orchestrator/i);
  // An "always" rule names the message at which it first broke.
  p.choose('sample', 'course-fixed');
  await p.until('the fixed sample', () => /No rule broke/.test(p.text('coverage')));
  p.close();
});

test('every sample in the list opens', async () => {
  const p = await open('#sample=wallet&failures=1');
  const names = [...(p.$('sample') as HTMLSelectElement).options].map((o) => o.value).filter(Boolean);
  assert.equal(names.length, 18);
  for (const name of names) {
    const r = await open(`#sample=${name}&failures=1&runs=1000`);
    assert.equal(r.$('error').hidden, true, name);
    assert.equal(/can break/.test(r.text('coverage')), !name.endsWith('-fixed'), name);
    r.close();
  }
  p.close();
});
