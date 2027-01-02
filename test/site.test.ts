import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';

const BASE = 'https://ragnar-lothbrok.github.io/sagabreak/';
const read = (f: string) => readFileSync(new URL(`../${f}`, import.meta.url), 'utf8');
const pages = new Map([[BASE, read('src/web/index.html')],
  ...readdirSync(new URL('../docs/', import.meta.url)).filter((f) => f.endsWith('.html')).map((f) => [`${BASE}docs/${f === 'index.html' ? '' : f}`, read(`docs/${f}`)] as [string, string])]);
const meta = (html: string, name: string) => new RegExp(`<meta (?:name|property)="${name}" content="([^"]*)"`).exec(html)?.[1];

test('every page has its own title, description, address and preview', () => {
  const titles = new Set<string>(), texts = new Set<string>();
  for (const [url, html] of pages) {
    const title = /<title>([^<]+)</.exec(html)![1]!, text = meta(html, 'description')!;
    assert.ok(title.length < 60, `${url}: title is too long`);
    assert.ok(text.length >= 120 && text.length <= 155, `${url}: description has ${text.length} characters`);
    titles.add(title);
    texts.add(text);
    assert.ok(html.includes(`<link rel="canonical" href="${url}">`), url);
    for (const [k, v] of Object.entries({ 'og:title': title, 'og:description': text, 'og:url': url, 'og:image': `${BASE}preview.png`, 'twitter:card': 'summary_large_image', 'twitter:title': title, 'twitter:description': text })) assert.equal(meta(html, k), v, `${url}: ${k}`);
    assert.match(html, /<html lang="en">/);
    assert.equal(html.match(/<h1[ >]/g)?.length, 1, `${url}: one h1`);
    const levels = [...html.matchAll(/<h([1-6])[ >]/g)].map((m) => Number(m[1]));
    levels.reduce((a, b) => { assert.ok(b <= a + 1, `${url}: a heading level is skipped`); return b; }, 0);
    for (const [img] of html.matchAll(/<img[^>]*>/g)) assert.match(img, /alt="[^"]{10,}"/);
  }
  assert.equal(titles.size, pages.size);
  assert.equal(texts.size, pages.size);
});

test('the site files name every page, and the preview has the right size', () => {
  const map = [...read('src/web/sitemap.xml').matchAll(/<loc>([^<]+)</g)].map((m) => m[1]);
  assert.deepEqual(map.sort(), [...pages.keys()].sort());
  assert.ok(read('src/web/robots.txt').includes(`Sitemap: ${BASE}sitemap.xml`));
  const png = readFileSync(new URL('../src/web/preview.png', import.meta.url));
  assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [1200, 630]);
});

test('the structured data is valid and makes no claims about ratings or users', () => {
  const data = JSON.parse(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/.exec(pages.get(BASE)!)![1]!);
  assert.equal(data['@type'], 'WebApplication');
  assert.equal(data.description, meta(pages.get(BASE)!, 'description'));
  assert.ok(!('aggregateRating' in data) && !('review' in data));
});

test('no page may load anything from another site', () => {
  for (const [url, html] of pages) {
    const policy = /Content-Security-Policy" content="([^"]+)"/.exec(html)![1]!;
    assert.match(policy, /^default-src 'none'; /, url);
    assert.doesNotMatch(policy, /https?:|\*|unsafe|connect-src/, url);
  }
});

test('the theme can be switched on every page, and its text is readable in both', () => {
  for (const [url, html] of pages) assert.match(html, /<label class="flip"><input type="checkbox" id="flip"> [^<]+<\/label>/, url);
  const css = read('docs/theme.css');
  assert.match(css, /:root:has\(#flip:checked\) \{ color-scheme: dark; \}\n@media \(prefers-color-scheme: dark\) \{ :root:has\(#flip:checked\) \{ color-scheme: light; \} \}/);
  const colours = Object.fromEntries([...css.matchAll(/--([a-z-]+): light-dark\((#[0-9a-f]{6}), (#[0-9a-f]{6})\)/g)].map((m) => [m[1]!, [m[2]!, m[3]!]]));
  const light = (hex: string) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4)).reduce((s, c, i) => s + c * [0.2126, 0.7152, 0.0722][i]!, 0);
  const pairs: [string, string, number][] = [
    ...['ink', 'soft', 'bad', 'good', 'back', 'warn'].flatMap((c) => ['table', 'panel'].map((b) => [c, b, 4.5] as [string, string, number])),
    ['ink', 'now', 4.5], ['bad', 'now', 4.5], ['good', 'now', 4.5], ['warn', 'now', 4.5], ['ink', 'bad-bg', 4.5], ['bad', 'bad-bg', 4.5], ['ink', 'good-bg', 4.5], ['good', 'good-bg', 4.5],
    ['pip', 'tile', 4.5], ['pip', 'back', 4.5], ['panel', 'bad', 4.5], ['edge', 'table', 3], ['edge', 'panel', 3],
  ];
  for (const [a, b, least] of pairs) for (const mode of [0, 1]) {
    const [x, y] = [light(colours[a]![mode]!), light(colours[b]![mode]!)];
    const ratio = (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
    assert.ok(ratio >= least, `${a} on ${b}, ${mode ? 'dark' : 'light'}: ${ratio.toFixed(2)}`);
  }
});
