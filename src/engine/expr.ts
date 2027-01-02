import { SagaError, type State, type Value } from './types.ts';

// A small condition language: or, and, not, comparisons, + and -, brackets.
type Type = 'number' | 'string' | 'boolean';
interface Node { type: Type; eval: (s: State) => Value; word?: string; key?: string }

const TOKEN = /\s*(?:(\d+(?:\.\d+)?)|"([^"]*)"|'([^']*)'|([A-Za-z]\w*(?:\.[A-Za-z]\w*)?)|(==|!=|<=|>=|<|>|\+|-|\(|\)))/y;
const OUTCOMES = ['completed', 'rolled_back', 'stuck'];

export function compile(text: string, initial: State, outcomes: string[] = ['saga.outcome'], seconds: string[] = []): { reads: string[]; test: (s: State) => boolean } {
  type Tok = { kind: 'num' | 'str' | 'word' | 'op' | 'end'; text: string };
  const toks: Tok[] = [];
  const fail = (why: string): never => { throw new SagaError(`Cannot read the condition "${text}": ${why}`); };
  TOKEN.lastIndex = 0;
  const src = text.trimEnd();
  while (TOKEN.lastIndex < src.length) {
    const at = TOKEN.lastIndex;
    const m = TOKEN.exec(src);
    if (!m) return fail(`unexpected text at "${src.slice(at).trim()}"`);
    if (m[1] !== undefined) toks.push({ kind: 'num', text: m[1] });
    else if (m[2] !== undefined || m[3] !== undefined) toks.push({ kind: 'str', text: m[2] ?? m[3]! });
    else if (m[4] !== undefined) toks.push({ kind: 'word', text: m[4] });
    else toks.push({ kind: 'op', text: m[5]! });
  }
  let i = 0;
  let depth = 0;
  const reads = new Set<string>();
  const peek = (): Tok => toks[i] ?? { kind: 'end', text: 'the end' };
  const isWord = (w: string) => peek().kind === 'word' && peek().text === w;
  const isOp = (...ops: string[]) => peek().kind === 'op' && ops.includes(peek().text);
  const want = (n: Node, t: Type, where: string) => { if (n.type !== t) fail(`${where} needs a ${t}, not a ${n.type}`); };

  function or(): Node {
    if (++depth > 50) fail('too many nested brackets');
    let a = and();
    while (isWord('or')) {
      i++; const l = a, r = and(); want(l, 'boolean', '"or"'); want(r, 'boolean', '"or"');
      a = { type: 'boolean', eval: (s) => l.eval(s) || r.eval(s) };
    }
    depth--;
    return a;
  }
  function and(): Node {
    let a = not();
    while (isWord('and')) {
      i++; const l = a, r = not(); want(l, 'boolean', '"and"'); want(r, 'boolean', '"and"');
      a = { type: 'boolean', eval: (s) => l.eval(s) && r.eval(s) };
    }
    return a;
  }
  function not(): Node {
    let flip = false;
    while (isWord('not')) { i++; flip = !flip; }
    const n = compare();
    if (!flip) return n;
    want(n, 'boolean', '"not"');
    return { type: 'boolean', eval: (s) => !n.eval(s) };
  }
  function compare(): Node {
    const a = sum();
    if (!isOp('==', '!=', '<', '>', '<=', '>=')) return a;
    const op = toks[i++]!.text;
    const b = sum();
    if (a.type !== b.type) fail(`"${op}" compares a ${a.type} with a ${b.type}`);
    if (op !== '==' && op !== '!=') want(a, 'number', `"${op}"`);
    const isOutcome = (n: Node) => n.key !== undefined && n.key.endsWith('.outcome') && !initial.has(n.key);
    const word = isOutcome(a) ? b.word : isOutcome(b) ? a.word : undefined;
    if (word !== undefined && !OUTCOMES.includes(word)) fail(`${isOutcome(a) ? a.key : b.key} is one of ${OUTCOMES.join(', ')}`);
    const f: Record<string, (x: Value, y: Value) => boolean> = {
      '==': (x, y) => x === y, '!=': (x, y) => x !== y,
      '<': (x, y) => x < y, '>': (x, y) => x > y, '<=': (x, y) => x <= y, '>=': (x, y) => x >= y,
    };
    const g = f[op]!;
    return { type: 'boolean', eval: (s) => g(a.eval(s), b.eval(s)) };
  }
  function sum(): Node {
    let a = atom();
    while (isOp('+', '-')) {
      const plus = toks[i++]!.text === '+';
      const l = a, r = atom(); want(l, 'number', '"+" or "-"'); want(r, 'number', '"+" or "-"');
      a = { type: 'number', eval: (s) => plus ? (l.eval(s) as number) + (r.eval(s) as number) : (l.eval(s) as number) - (r.eval(s) as number) };
    }
    return a;
  }
  function atom(): Node {
    const t = peek();
    if (isOp('(')) {
      i++; const n = or();
      if (!isOp(')')) fail('a bracket is not closed');
      i++; return n;
    }
    if (isOp('-')) { i++; const n = atom(); want(n, 'number', '"-"'); return { type: 'number', eval: (s) => -(n.eval(s) as number) }; }
    if (t.kind === 'num') { i++; const v = Number(t.text); return { type: 'number', eval: () => v }; }
    if (t.kind === 'str') { i++; return { type: 'string', eval: () => t.text, word: t.text }; }
    if (t.kind === 'word' && !['and', 'or', 'not'].includes(t.text)) {
      i++;
      if (t.text === 'true' || t.text === 'false') { const v = t.text === 'true'; return { type: 'boolean', eval: () => v }; }
      if (!t.text.includes('.')) return { type: 'string', eval: () => t.text, word: t.text };
      reads.add(t.text);
      if (t.text === 'other.outcome' && !outcomes.includes(t.text) && !initial.has(t.text)) return fail('other.outcome can only be used in rules that are checked at the end, and only when the file has an "other" saga');
      if (t.text === 'saga.outcome' && !outcomes.includes(t.text)) return fail('saga.outcome can only be used in rules that are checked at the end');
      if (outcomes.includes(t.text)) return { type: 'string', eval: (s) => s.get(t.text)!, key: t.text };
      if (seconds.includes(t.text)) return { type: 'number', eval: (s) => s.get(t.text)!, key: t.text };
      if (/^(saga|other)\.seconds$/.test(t.text) && !initial.has(t.text)) return fail(`${t.text} can only be used in rules that are checked at the end${t.text.startsWith('other') ? ', and only when the file has an "other" saga' : ''}`);
      const v = initial.get(t.text);
      if (v === undefined) return fail(`there is no "${t.text}" in services`);
      return { type: typeof v as Type, eval: (s) => s.get(t.text)!, key: t.text };
    }
    return fail(`expected a value but found ${t.text}`);
  }
  if (!toks.length) fail('it is empty');
  const root = or();
  if (i < toks.length) fail(`unexpected "${peek().text}"`);
  want(root, 'boolean', 'a rule');
  return { reads: [...reads], test: (s) => root.eval(s) as boolean };
}
