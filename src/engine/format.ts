import { parseDocument, isSeq } from 'yaml';
import { compile } from './expr.ts';
import { FAULTS, SagaError, type Effect, type Fault, type OnOrchestratorCrash, type OnTimeout, type Rule, type Saga, type State, type Style, type Step, type Value } from './types.ts';

type Obj = Record<string, unknown>;
const NAME = /^[A-Za-z]\w*$/;
const ID = /^[A-Za-z][\w-]*$/;
/** Keys of a step that are written in seconds. */
export const TIME_KEYS = ['takes', 'waits', 'pause', 'outboxTakes'] as const;
export const LIMITS = { seconds: 1_000_000, steps: 20, services: 12, rules: 30, retries: 10, maxFaults: 6, maxRuns: 2_000_000 };
export const ROOT_KEYS = ['name', 'style', 'services', 'steps', 'rules', 'deadLetters', 'onOrchestratorCrash', 'timeLimit', 'other', 'faults', 'limits'];
export const STEP_KEYS = ['id', 'service', 'do', 'undo', 'requires', 'idempotent', 'undoIdempotent', 'retries', 'undoRetries', 'canFail', 'outbox', 'onTimeout', ...TIME_KEYS];
export const RULE_KEYS = ['id', 'when', 'then', 'check'];
export const OTHER_KEYS = ['name', 'turns', 'failures', 'steps'];
/** Without failures in the other saga, its steps take only the keys that describe the work. */
export const OTHER_STEP_KEYS = ['id', 'service', 'do', 'undo', 'requires'];
export const DEFAULTS = { retries: 2, takes: 1, waits: 10, pause: 0, outboxTakes: 0, maxFaults: 3, maxRuns: 60_000 };

const bad = (msg: string): never => { throw new SagaError(msg); };

function obj(v: unknown, where: string, allowed?: string[]): Obj {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return bad(`${where} must be a set of "key: value" lines.`);
  if (allowed) for (const k of Object.keys(v)) if (!allowed.includes(k)) bad(`${where} has an unknown key "${k}". Known keys: ${allowed.join(', ')}.`);
  return v as Obj;
}
function list(v: unknown, where: string, max: number): unknown[] {
  if (!Array.isArray(v) || !v.length) return bad(`${where} must be a list with at least one entry.`);
  if (v.length > max) bad(`${where} has ${v.length} entries. The most allowed is ${max}.`);
  return v;
}
function bool(v: unknown, dflt: boolean, where: string): boolean {
  if (v === undefined) return dflt;
  return typeof v === 'boolean' ? v : bad(`${where} must be true or false.`);
}
function whole(v: unknown, dflt: number, min: number, max: number, where: string): number {
  if (v === undefined) return dflt;
  return Number.isInteger(v) && (v as number) >= min && (v as number) <= max ? v as number : bad(`${where} must be a whole number from ${min} to ${max}.`);
}
function secs(v: unknown, dflt: number, where: string): number {
  if (v === undefined) return dflt;
  return typeof v === 'number' && v >= 0 && v <= LIMITS.seconds ? v : bad(`${where} must be a number of seconds from 0 to ${LIMITS.seconds.toLocaleString('en-US')}.`);
}
function oneOf<T extends string>(v: unknown, options: readonly T[], dflt: T, where: string): T {
  if (v === undefined) return dflt;
  return options.includes(v as T) ? v as T : bad(`${where} must be one of: ${options.join(', ')}.`);
}
function str(v: unknown, where: string): string {
  return typeof v === 'string' && v.trim() ? v.trim() : bad(`${where} must be text.`);
}

function effects(v: unknown, service: string, initial: State, where: string): Effect[] {
  return str(v, where).split(/[;\n]/).map((s) => s.trim()).filter(Boolean).map((part) => {
    const m = /^([A-Za-z]\w*)\s*(\+=|-=|=)\s*(.+)$/.exec(part);
    if (!m) return bad(`${where}: cannot read "${part}". Write it like "reserved += 1" or "status = PAID".`);
    const key = `${service}.${m[1]}`;
    const before = initial.get(key);
    if (before === undefined) return bad(`${where}: service "${service}" has no field "${m[1]}".`);
    const raw = m[3]!.trim();
    let value: Value;
    if (/^-?\d+(\.\d+)?$/.test(raw)) value = Number(raw);
    else if (raw === 'true' || raw === 'false') value = raw === 'true';
    else {
      const s = /^(?:"([^"]*)"|'([^']*)'|([A-Za-z][\w-]*))$/.exec(raw);
      if (!s) return bad(`${where}: "${raw}" must be a number, true, false or one word (use quotes for more).`);
      value = s[1] ?? s[2] ?? s[3]!;
    }
    if (typeof value !== typeof before) bad(`${where}: "${m[1]}" starts as a ${typeof before}, so it cannot become a ${typeof value}.`);
    const op = m[2] as Effect['op'];
    if (op !== '=' && typeof value !== 'number') bad(`${where}: ${op} only works with numbers.`);
    return { key, op, value };
  });
}

/** Turns the YAML (or JSON) text into a checked saga, or throws a SagaError saying what to fix. */
export function parseSaga(text: string): Saga {
  if (text.length > 100_000) bad('The file is over 100,000 characters.');
  const doc = parseDocument(text);
  if (doc.errors.length) bad(`This is not valid YAML or JSON. ${doc.errors[0]!.message.split('\n')[0]}`);
  let data: unknown;
  try { data = doc.toJS(); } catch (e) { bad(`This YAML cannot be read. ${(e as Error).message}`); }
  const root = obj(data, 'The file', ROOT_KEYS);

  const initial: State = new Map();
  const svc = obj(root.services, 'services');
  const services = Object.keys(svc);
  if (!services.length || services.length > LIMITS.services) bad(`services must have 1 to ${LIMITS.services} entries.`);
  for (const s of services) {
    if (!NAME.test(s) || s === 'saga') bad(`"${s}" cannot be a service name. Use letters, digits and _, starting with a letter ("saga" is taken).`);
    const fields = obj(svc[s], `services.${s}`);
    for (const [f, v] of Object.entries(fields)) {
      if (!NAME.test(f)) bad(`services.${s}: "${f}" cannot be a field name. Use letters, digits and _.`);
      if (typeof v !== 'string' && typeof v !== 'boolean' && !(typeof v === 'number' && Number.isFinite(v))) bad(`services.${s}.${f} must be a number, text, true or false.`);
      initial.set(`${s}.${f}`, v as Value);
    }
  }

  const style = oneOf<Style>(root.style, ['orchestration', 'choreography'], 'orchestration', 'style');
  if (style === 'choreography' && root.onOrchestratorCrash !== undefined && root.other === undefined) bad('onOrchestratorCrash has no effect in a choreography, because there is no orchestrator.');
  const hasOther = root.other !== undefined;
  const timeLimit = root.timeLimit === undefined ? null : secs(root.timeLimit, 0, 'timeLimit');
  let timed = timeLimit !== null;
  if (hasOther && services.includes('other')) bad('A file with an "other" saga cannot have a service called "other", because rules use other.outcome.');
  const readSteps = (value: unknown, where: string, label: string, keys: string[]): Step[] => list(value, where, LIMITS.steps).map((raw, n) => {
    const w = `${label} ${n + 1}`;
    const o = obj(raw, w, keys);
    const id = str(o.id, `${w}: id`);
    if (!ID.test(id)) bad(`${w}: id "${id}" may only use letters, digits, _ and -.`);
    const service = str(o.service, `${id}: service`);
    if (!services.includes(service)) bad(`${id}: there is no service called "${service}".`);
    const retries = whole(o.retries, DEFAULTS.retries, 0, LIMITS.retries, `${id}: retries`);
    const step: Step = {
      id, service,
      effects: effects(o.do, service, initial, `${id}: do`),
      undo: o.undo === undefined || o.undo === null || o.undo === 'none' ? null : effects(o.undo, service, initial, `${id}: undo`),
      idempotent: bool(o.idempotent, false, `${id}: idempotent`),
      undoIdempotent: bool(o.undoIdempotent, false, `${id}: undoIdempotent`),
      retries,
      undoRetries: whole(o.undoRetries, retries, 0, LIMITS.retries, `${id}: undoRetries`),
      canFail: bool(o.canFail, true, `${id}: canFail`),
      outbox: bool(o.outbox, false, `${id}: outbox`),
      onTimeout: oneOf<OnTimeout>(o.onTimeout, ['assume-failed', 'undo-too', 'wait'], 'assume-failed', `${id}: onTimeout`),
      takes: secs(o.takes, DEFAULTS.takes, `${id}: takes`),
      waits: secs(o.waits, DEFAULTS.waits, `${id}: waits`),
      pause: secs(o.pause, DEFAULTS.pause, `${id}: pause`),
      outboxTakes: secs(o.outboxTakes, DEFAULTS.outboxTakes, `${id}: outboxTakes`),
      requires: null,
    };
    timed ||= TIME_KEYS.some((k) => o[k] !== undefined);
    if (o.outboxTakes !== undefined && !step.outbox) bad(`${id}: outboxTakes has no effect without outbox: true.`);
    if (o.requires !== undefined) {
      const text = str(o.requires, `${id}: requires`);
      const c = compile(text, initial, []);
      // A service can only check what is in its own database.
      const far = c.reads.find((k) => !k.startsWith(`${service}.`));
      if (far) bad(`${id}: requires reads ${far}, but service "${service}" can only check its own fields.`);
      step.requires = { text, test: c.test };
    }
    if (style === 'choreography' && where === 'steps' && o.onTimeout !== undefined) bad(`${id}: onTimeout has no effect in a choreography, because nobody waits for an answer. A lost event is repaired with outbox.`);
    if (step.onTimeout === 'undo-too' && !step.undo) bad(`${id}: onTimeout is undo-too, but the step has no undo.`);
    return step;
  });
  const steps = readSteps(root.steps, 'steps', 'Step', STEP_KEYS);
  let other: Saga['other'] = null;
  if (hasOther) {
    const o = obj(root.other, 'other', OTHER_KEYS);
    const failures = bool(o.failures, false, 'other.failures');
    other = {
      name: o.name === undefined ? 'Other saga' : str(o.name, 'other.name'),
      turns: oneOf(o.turns, ['whole', 'step'] as const, 'whole', 'other.turns'),
      failures,
      steps: readSteps(o.steps, 'other.steps', 'other: step', failures ? STEP_KEYS : OTHER_STEP_KEYS),
    };
  }
  const ids = [...steps, ...(other?.steps ?? [])].map((s) => s.id);
  if (new Set(ids).size !== ids.length) bad('Two steps have the same id.');

  const rules: Rule[] = list(root.rules, 'rules', LIMITS.rules).map((raw, n) => {
    const o = obj(raw, `Rule ${n + 1}`, RULE_KEYS);
    const id = str(o.id, `Rule ${n + 1}: id`);
    const always = oneOf(o.check, ['end', 'always'] as const, 'end', `${id}: check`) === 'always';
    // While the saga is running there is no outcome yet.
    const outcomes = always ? [] : hasOther ? ['saga.outcome', 'other.outcome'] : ['saga.outcome'];
    const seconds = outcomes.map((k) => k.replace('outcome', 'seconds'));
    const then = compile(str(o.then, `${id}: then`), initial, outcomes, seconds);
    const when = o.when === undefined ? null : compile(str(o.when, `${id}: when`), initial, outcomes, seconds);
    timed ||= [...then.reads, ...(when?.reads ?? [])].some((k) => seconds.includes(k));
    return {
      id,
      always,
      text: `${when ? `when ${String(o.when).trim()}, then ` : ''}${String(o.then).trim()}${always ? ' (at every moment)' : ''}`,
      reads: [...new Set([...(when?.reads ?? []), ...then.reads])],
      holds: (s) => (when ? !when.test(s) : false) || then.test(s),
    };
  });
  if (new Set(rules.map((r) => r.id)).size !== rules.length) bad('Two rules have the same id.');

  const lim = root.limits === undefined ? {} : obj(root.limits, 'limits', ['maxFaults', 'maxRuns']);
  const faults = root.faults === undefined ? [...FAULTS]
    : list(root.faults, 'faults', FAULTS.length).map((f) => oneOf<Fault>(f, FAULTS, 'reject', 'faults: each entry'));
  return {
    name: root.name === undefined ? 'Untitled saga' : str(root.name, 'name'),
    style, services, initial, steps, rules,
    deadLetters: oneOf(root.deadLetters, ['leave', 'replay'] as const, 'leave', 'deadLetters'),
    onOrchestratorCrash: oneOf<OnOrchestratorCrash>(root.onOrchestratorCrash, ['resume', 'forget'], 'resume', 'onOrchestratorCrash'),
    other, timeLimit, timed,
    faults: FAULTS.filter((f) => faults.includes(f)),
    maxFaults: whole(lim.maxFaults, DEFAULTS.maxFaults, 0, LIMITS.maxFaults, 'limits.maxFaults'),
    maxRuns: whole(lim.maxRuns, DEFAULTS.maxRuns, 1, LIMITS.maxRuns, 'limits.maxRuns'),
  };
}

export type Edit =
  | { set: 'step'; step: string; key: 'idempotent' | 'undoIdempotent' | 'outbox' | 'onTimeout'; value: Value }
  | { set: 'step'; step: string; key: 'waits'; value: number }
  | { set: 'timeLimit'; value: number }
  | { set: 'deadLetters'; value: 'replay' }
  | { set: 'onOrchestratorCrash'; value: 'resume' }
  | { set: 'move'; step: string; after: string };

/** Makes the edits in the text itself, so comments and layout survive. */
export function editText(text: string, edits: Edit[]): string {
  const doc = parseDocument(text);
  for (const e of edits) {
    if (e.set === 'deadLetters' || e.set === 'onOrchestratorCrash' || e.set === 'timeLimit') { doc.set(e.set, e.value); continue; }
    // The step may belong to the other saga.
    const has = (path: string[]) => { const q = doc.getIn(path); return isSeq(q) && q.items.some((_, k) => String(doc.getIn([...path, k, 'id'])) === e.step); };
    const path = has(['other', 'steps']) ? ['other', 'steps'] : ['steps'];
    const seq = doc.getIn(path);
    if (!isSeq(seq)) return bad('steps must be a list.');
    const at = (id: string) => {
      const n = seq.items.findIndex((_, k) => String(doc.getIn([...path, k, 'id'])) === id);
      return n < 0 ? bad(`There is no step "${id}".`) : n;
    };
    if (e.set === 'step') doc.setIn([...path, at(e.step), e.key], e.value);
    else {
      const [item] = seq.items.splice(at(e.step), 1);
      seq.items.splice(at(e.after) + 1, 0, item);
    }
  }
  return doc.toString({ lineWidth: 0 });
}

/** The same edits on a parsed saga. */
export function editSaga(saga: Saga, edits: Edit[]): Saga {
  const out = { ...saga, steps: saga.steps.map((s) => ({ ...s })), other: saga.other && { ...saga.other, steps: saga.other.steps.map((s) => ({ ...s })) } };
  for (const e of edits) {
    const steps = 'step' in e && out.other?.steps.some((s) => s.id === e.step) ? out.other.steps : out.steps;
    if (e.set === 'deadLetters') out.deadLetters = e.value;
    else if (e.set === 'onOrchestratorCrash') out.onOrchestratorCrash = e.value;
    else if (e.set === 'timeLimit') { out.timeLimit = e.value; out.timed = true; }
    else if (e.set === 'step') Object.assign(steps.find((s) => s.id === e.step)!, { [e.key]: e.value });
    else {
      const [item] = steps.splice(steps.findIndex((s) => s.id === e.step), 1);
      steps.splice(steps.findIndex((s) => s.id === e.after) + 1, 0, item!);
    }
  }
  return out;
}
