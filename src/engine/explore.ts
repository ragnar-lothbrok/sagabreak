import { faultCount, isMarker, simulate } from './simulate.ts';
import { OTHER_STARTS, OTHER_STEP, type OtherSaga, type PlannedFault, type Saga } from './types.ts';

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
  /** True when the saga has a second saga. */
  withOther: boolean;
  /** How the second saga was placed, and whether its messages could fail. Null without one. */
  otherMode: Pick<OtherSaga, 'turns' | 'failures'> | null;
}

export interface Limits { maxFaults?: number; maxRuns?: number }

/**
 * Breadth first: every run with no failure, then one, then two, and so on.
 * A failure is only added after the last one in the run, so each combination is
 * tried once. That is safe because a failure cannot change what came before it.
 *
 * With a second saga, a plan also has markers that say where it runs. A marker
 * goes just before a message of the first saga, never before the last entry of
 * the plan, and later failures are only added from there on, including in the
 * messages that the marker let the other saga send. What the markers leave over
 * runs after the first saga. So each schedule with each set of failures is tried once.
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
        if (!run.broken.includes(rule.id)) return;
        const b = best[k]!;
        b.broken++;
        if (!b.plan || (faultCount(plan) === faultCount(b.plan) && run.size < b.size)) { b.plan = plan; b.size = run.size; }
      });
      const last = plan[plan.length - 1];
      // After a marker, carry on from the first message it let the other saga send.
      const start = !last ? 0 : isMarker(last) ? run.starts[run.starts.length - 1]! : run.deliveries.findIndex((d) => d.address === `${last.step}:${last.action}:${last.attempt}`) + 1;
      if (run.otherLeft) {
        // Same number of failures, so these belong to the level being worked through.
        for (let i = start; i < run.deliveries.length; i++) {
          if (!run.deliveries[i]!.main) continue;
          // No point queueing more than could ever be run.
          if (level.length > maxRuns) break;
          const [step, action, attempt] = run.deliveries[i]!.address.split(':') as [string, 'do' | 'undo', string];
          level.push([...plan, { step, action, attempt: Number(attempt), fault: saga.other!.turns === 'step' ? OTHER_STEP : OTHER_STARTS }]);
        }
      }
      if (n >= maxFaults) continue;
      for (let i = start; i < run.deliveries.length; i++) {
        const d = run.deliveries[i]!;
        if (!d.faults.length) continue;
        const [step, action, attempt] = d.address.split(':') as [string, 'do' | 'undo', string];
        for (const fault of d.faults) {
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
    withOther: !!saga.other,
    otherMode: saga.other && { turns: saga.other.turns, failures: saga.other.failures },
  };
}
