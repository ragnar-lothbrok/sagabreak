import { readFileSync } from 'node:fs';
import { parseSaga } from '../src/engine/index.ts';
export const sampleText = (name: string) => readFileSync(new URL(`../samples/${name}.yaml`, import.meta.url), 'utf8');
export const sample = (name: string) => parseSaga(sampleText(name));
/** One step that adds 1 to a.n, with extra lines for the step and the file. */
export const tiny = (step = '', top = '', then = 'a.n <= 1') => parseSaga(`
services: { a: { n: 0 }, b: { n: 0 } }
${top}
steps:
  - { id: one, service: a, do: n += 1, undo: n -= 1 ${step} }
  - { id: two, service: b, do: n += 1 }
rules:
  - { id: rule, then: "${then}" }
`);
