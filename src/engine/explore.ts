import { simulate } from './simulate.ts';
import type { PlannedFault, Saga } from './types.ts';

export interface RuleResult {
  id: string;
  text: string;
  /** Runs in which the rule was broken. */
  broken: number;
  /** Fewest failures, then fewest messages. Null when no run broke the rule. */
  shortest: PlannedFault[] | null;
}
export interface Exploration {
  rules: RuleResult[];
  runs: number;
  /** Runs with 0, 1, 2 ... failures. */
  runsByFaults: number[];
  maxFaults: number;
  maxRuns: number;
  /** True when every combination up to maxFaults was run. */
  complete: boolean;
  /** The largest number of failures for which every combination was run. */
  fullyExplored: number;
}

export interface Limits { maxFaults?: number; maxRuns?: number }

/**
 * Breadth first: every run with no failure, then one, then two, and so on.
 * A failure is only added after the last one in the run, so each combination is
 * tried once. That is safe because a failure cannot change what came before it.
 */
export function explore(saga: Saga, limits: Limits = {}): Exploration {
  const maxFaults = limits.maxFaults ?? saga.maxFaults;
  const maxRuns = limits.maxRuns ?? saga.maxRuns;
  const best = saga.rules.map(() => ({ broken: 0, plan: null as PlannedFault[] | null, size: Infinity }));
  const runsByFaults: number[] = [];
  let runs = 0;
  let complete = true;
  let fullyExplored = -1;
  let level: PlannedFault[][] = [[]];

  for (let n = 0; level.length; n++) {
    const next: PlannedFault[][] = [];
    runsByFaults.push(0);
    for (const plan of level) {
      if (runs >= maxRuns) { complete = false; break; }
      runs++;
      runsByFaults[n]!++;
      const run = simulate(saga, plan, false);
      saga.rules.forEach((rule, k) => {
        if (rule.holds(run.state)) return;
        const b = best[k]!;
        b.broken++;
        if (!b.plan || (plan.length === b.plan.length && run.size < b.size)) { b.plan = plan; b.size = run.size; }
      });
      if (n >= maxFaults) continue;
      const last = plan[plan.length - 1];
      const start = last ? run.deliveries.findIndex((d) => d.address === `${last.step}:${last.action}:${last.attempt}`) + 1 : 0;
      for (let i = start; i < run.deliveries.length; i++) {
        const d = run.deliveries[i]!;
        if (!d.faults.length) continue;
        const [step, action, attempt] = d.address.split(':') as [string, 'do' | 'undo', string];
        for (const fault of d.faults) {
          // No point queueing more than could ever be run.
          if (runs + next.length > maxRuns + level.length) break;
          next.push([...plan, { step, action, attempt: Number(attempt), fault }]);
        }
      }
    }
    if (!complete) break;
    fullyExplored = n;
    level = next;
  }
  if (!runsByFaults[runsByFaults.length - 1]) runsByFaults.pop();
  return {
    rules: saga.rules.map((r, k) => ({ id: r.id, text: r.text, broken: best[k]!.broken, shortest: best[k]!.plan })),
    runs, runsByFaults, maxFaults, maxRuns, complete,
    // Fewer failures than the limit may already be all that fit in the saga.
    fullyExplored: complete ? maxFaults : fullyExplored,
  };
}
