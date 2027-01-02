import { build, context } from 'esbuild';
import { chmodSync, cpSync, mkdirSync, rmSync } from 'node:fs';

rmSync('dist', { recursive: true, force: true });
mkdirSync('dist/site', { recursive: true });
const common = { bundle: true, logLevel: 'warning', target: 'es2022' };
await build({ ...common, entryPoints: ['src/engine/index.ts'], outfile: 'dist/engine.js', format: 'esm', platform: 'neutral', mainFields: ['module', 'main'] });
await build({ ...common, entryPoints: ['src/cli.ts'], outfile: 'dist/cli.js', format: 'esm', platform: 'node', banner: { js: "#!/usr/bin/env node\nimport { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);" } });
chmodSync('dist/cli.js', 0o755);
const page = { ...common, entryPoints: ['src/web/main.ts', 'src/web/style.css'], outdir: 'dist/site', format: 'esm', minify: true, loader: { '.yaml': 'text' } };
for (const f of ['index.html', 'sitemap.xml', 'robots.txt', 'preview.png']) cpSync(`src/web/${f}`, `dist/site/${f}`);
cpSync('docs/favicon.svg', 'dist/site/favicon.svg');
// The docs are plain files. They are served next to the page, under docs/.
cpSync('docs', 'dist/site/docs', { recursive: true, filter: (f) => !f.endsWith('.mjs') && !f.endsWith('screenshots') });
if (process.argv.includes('--serve')) {
  const { port } = await (await context(page)).serve({ servedir: 'dist/site', host: '127.0.0.1', port: Number(process.env.PORT ?? 5196) });
  console.log(`http://127.0.0.1:${port}`);
} else await build(page);
