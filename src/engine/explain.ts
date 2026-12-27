import { OTHER_STARTS, type Fault, type PlannedFault, type Saga } from './types.ts';
import type { Exploration } from './explore.ts';
import type { Run } from './simulate.ts';

export const FAULT_NAMES: Record<Fault, string> = {
  reject: 'refused', duplicate: 'delivered twice', 'lost-reply': 'answer lost',
  'crash-after-commit': 'crash after commit', 'crash-before-commit': 'crash before commit',
  'delay-short': 'arrives after the next message', 'delay-long': 'arrives after the saga ends',
  outage: 'service down on every try',
  'orchestrator-crash': 'orchestrator crashes before it logs the answer',
};

export function describeFault(p: PlannedFault): string {
  const what = p.action === 'do' ? p.step : `undo ${p.step}`;
  const message = `${what}${p.attempt > 1 ? ` (try ${p.attempt})` : ''}`;
  return p.fault === OTHER_STARTS ? `the other saga runs just before ${message}` : `${message}: ${FAULT_NAMES[p.fault]}`;
}
export function describePlan(plan: PlannedFault[]): string {
  const faults = plan.filter((p) => p.fault !== OTHER_STARTS);
  const other = plan.find((p) => p.fault === OTHER_STARTS);
  const text = faults.length ? faults.map(describeFault).join(', then ') : 'no failure at all';
  return other ? `${text}, and ${describeFault(other)}` : text;
}

export const count = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`;

/** What was explored, in one sentence. Shown with every result. */
export function describeCoverage(e: Exploration): string {
  const other = e.withOther ? ', with the other saga started at every point between two messages' : '';
  if (e.complete) return `Explored ${count(e.runs, 'run')}: every combination of up to ${count(e.maxFaults, 'failure')}${other}.`;
  const full = e.fullyExplored < 0 ? 'No level was finished.' : `Every combination of up to ${count(e.fullyExplored, 'failure')} was covered${other}, and only some with more.`;
  return `Stopped at the limit of ${count(e.runs, 'run')}. ${full}`;
}

/** The final values a broken rule looked at. */
export function describeEnd(saga: Saga, run: Run, ruleId: string): string {
  const rule = saga.rules.find((r) => r.id === ruleId)!;
  return rule.reads.map((k) => `${k} is ${run.state.get(k)}`).join(', ');
}
