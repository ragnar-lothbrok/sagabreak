import { isMarker } from './simulate.ts';
import { AHEAD, ANY_DELAY, OTHER_STARTS, OTHER_STEP, type Fault, type PlannedFault, type Saga, type Style } from './types.ts';
import type { Exploration } from './explore.ts';
import type { Run } from './simulate.ts';

export const FAULT_NAMES: Record<Fault, string> = {
  reject: 'refused', duplicate: 'delivered twice', 'lost-reply': 'answer lost',
  'crash-after-commit': 'crash after commit', 'crash-before-commit': 'crash before commit',
  'delay-short': 'arrives after the next message', 'delay-long': 'arrives after the saga ends',
  'delay-any': 'arrives some messages later',
  outage: 'service down on every try',
  'orchestrator-crash': 'orchestrator crashes before it logs the answer',
};

/** The same failures in a choreography, where a service publishes an event instead of answering. */
export const EVENT_NAMES: Partial<Record<Fault, string>> = { 'lost-reply': 'event lost', 'delay-long': 'arrives after every other message' };

/** One entry of a plan in plain words. */
export function describeFault(p: PlannedFault, style: Style = 'orchestration'): string {
  const step = p.action === 'do' ? p.step : `undo ${p.step}`;
  const message = `${step}${p.attempt > 1 ? ` (${style === 'choreography' ? 'delivery' : 'try'} ${p.attempt})` : ''}`;
  const who = p.who ?? 'the other saga';
  if (p.fault === AHEAD) return `${p.who!.replace(/^(.*)\/undo$/, 'the undo of $1')} goes before ${message}`;
  if (p.fault === ANY_DELAY) return `${message}: arrives after ${p.who} more messages`;
  if (p.fault === OTHER_STARTS) return `${who} runs just before ${message}`;
  if (p.fault === OTHER_STEP) return `${who} sends a message just before ${message}`;
  return `${message}: ${(style === 'choreography' && EVENT_NAMES[p.fault]) || FAULT_NAMES[p.fault]}`;
}
export function describePlan(plan: PlannedFault[], style: Style = 'orchestration'): string {
  const faults = plan.filter((p) => !isMarker(p)).map((p) => describeFault(p, style));
  const markers = new Map<string, number>();
  for (const p of plan) if (isMarker(p)) { const t = describeFault(p, style); markers.set(t, (markers.get(t) ?? 0) + 1); }
  const others = [...markers].map(([t, n]) => (n > 1 ? t.replace('sends a message', `sends ${n} messages`) : t));
  return [faults.length ? faults.join(', then ') : 'no failure at all', ...others].join(', and ');
}

export const count = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`;

/** What was explored, in one sentence. Shown with every result. */
export function describeCoverage(e: Exploration): string {
  const many = e.others.length + 1, all = many === 2 ? 'two' : many === 3 ? 'three' : 'four';
  const some = e.others.some((o) => o.turns === 'whole'), fail = e.others.filter((o) => o.failures).length;
  const mixed = !e.others.length ? '' : !some ? `with the ${all} sagas taking turns in every possible order`
    : many === 2 ? 'with the other saga started at every point between two messages' : 'with the other sagas placed at every point between two messages';
  const order = e.parallel ? 'with the parallel steps in every possible order' : '';
  const other = [mixed && `${mixed}${fail ? ` and failures in ${many === 2 ? 'both' : `${fail + 1} of them`}` : ''}`, order].filter(Boolean).map((t) => `, ${t}`).join('');
  if (e.complete) return `Explored ${count(e.runs, 'run')}: every combination of up to ${count(e.maxFaults, 'failure')}${other}.`;
  const full = e.fullyExplored < 0 ? 'No level was finished.' : `Every combination of up to ${count(e.fullyExplored, 'failure')} was covered${other}, and only some with more.`;
  return `Stopped at the limit of ${count(e.runs, 'run')}. ${full}`;
}

/** The values a broken rule looked at: at the end, or when it first broke if it is checked all the time. */
export function describeEnd(saga: Saga, run: Run, ruleId: string): string {
  const rule = saga.rules.find((r) => r.id === ruleId)!;
  const state = run.moments.get(ruleId)?.state ?? run.state;
  return rule.reads.map((k) => `${k} is ${state.get(k)}`).join(', ');
}
