import { FAULTS, OTHER_STARTS, SagaError, type Effect, type Fault, type Outcome, type PlannedFault, type Saga, type State, type Step, type Value } from './types.ts';

export type Action = 'do' | 'undo';
export type Tone = 'plain' | 'good' | 'bad' | 'warn';
export const ORCHESTRATOR = 'orchestrator';
export const DEAD_LETTERS = 'dead letters';
export const OTHER_SAGA = 'other saga';

/** How many entries of a plan are failures. The marker for the other saga is not one. */
export const faultCount = (plan: PlannedFault[]) => plan.filter((p) => p.fault !== OTHER_STARTS).length;
class Abandoned extends Error {}

/** One row of the playback. An arrow when from and to differ, a note when they are the same. */
export interface TraceEvent {
  from: string;
  to: string;
  label: string;
  detail: string;
  tone: Tone;
  /** The arrow never arrives. */
  lost?: boolean;
  fault?: Fault;
  step?: string;
  changed: string[];
  state: Record<string, Value>;
}
/** A point where a failure could be injected. */
export interface Delivery { address: string; faults: Fault[] }
export interface Run {
  outcome: Outcome;
  state: State;
  deliveries: Delivery[];
  /** How many messages were handled or lost, used to pick the shortest sequence. */
  size: number;
  /** Planned failures that never happened, as addresses. The marker for the other saga is listed as "address=other-starts". */
  unused: string[];
  trace: TraceEvent[];
}

export const addressOf = (step: string, action: Action, attempt: number) => `${step}:${action}:${attempt}`;

export function formatPlan(plan: PlannedFault[]): string {
  return plan.map((p) => `${addressOf(p.step, p.action, p.attempt)}=${p.fault}`).join(',');
}
export function parsePlan(text: string): PlannedFault[] {
  if (!text.trim()) return [];
  const plan = text.split(',').map((part) => {
    const m = /^([A-Za-z][\w-]*):(do|undo):(\d{1,3})=([a-z-]+)$/.exec(part.trim());
    if (!m || !(FAULTS.includes(m[4] as Fault) || m[4] === OTHER_STARTS)) throw new SagaError(`Cannot read "${part.trim()}". Write failures like "charge:do:1=lost-reply".`);
    return { step: m[1]!, action: m[2] as Action, attempt: Number(m[3]), fault: m[4] as PlannedFault['fault'] };
  });
  const real = plan.filter((p) => p.fault !== OTHER_STARTS);
  if (new Set(real.map((p) => addressOf(p.step, p.action, p.attempt))).size !== real.length) throw new SagaError('The same message has two failures. Each message can have one.');
  if (plan.length - real.length > 1) throw new SagaError(`"${OTHER_STARTS}" may appear once. The other saga runs one time.`);
  return plan;
}

const show = (e: Effect[]) => e.map((x) => `${x.key.split('.')[1]} ${x.op} ${x.value}`).join(', ');

/**
 * Runs the saga once with the given failures. There is no clock and no
 * randomness, so the same saga and plan always give the same run.
 */
export function simulate(saga: Saga, plan: PlannedFault[], withTrace = true): Run {
  const faults = new Map<string, Fault>();
  let otherAt: string | undefined;
  for (const p of plan) {
    if (p.fault === OTHER_STARTS) otherAt = addressOf(p.step, p.action, p.attempt);
    else faults.set(addressOf(p.step, p.action, p.attempt), p.fault);
  }
  let otherRan = !saga.other;
  let otherOutcome: Outcome = 'completed';
  const state: State = new Map(saga.initial);
  /** What each service remembers about a step, if it keeps keys. */
  const seen = new Map<string, 'applied' | 'rejected' | 'closed'>();
  const down = new Set<string>();
  const deliveries: Delivery[] = [];
  const trace: TraceEvent[] = [];
  const used = new Set<string>();
  let late: { step: Step; action: Action; wait: number }[] = [];
  let size = 0;

  function say(e: Omit<TraceEvent, 'state' | 'changed' | 'tone'> & { tone?: Tone; changed?: string[] }) {
    if (withTrace) trace.push({ tone: 'plain', changed: [], ...e, state: Object.fromEntries(state) });
  }
  function apply(list: Effect[]): string[] {
    const changed: string[] = [];
    for (const e of list) {
      const old = state.get(e.key)!;
      const now = e.op === '=' ? e.value
        // Rounded so that 0.1 + 0.2 style noise cannot break a rule.
        : Math.round(((old as number) + (e.op === '+=' ? 1 : -1) * (e.value as number)) * 1e6) / 1e6;
      if (now !== old) { state.set(e.key, now); changed.push(e.key); }
    }
    return changed;
  }

  /** The service handles one copy of a message. Returns its answer. */
  function handle(s: Step, action: Action): 'ok' | 'no' {
    size++;
    const rec = seen.get(s.id);
    const at = { from: s.service, to: s.service, step: s.id };
    if (action === 'do') {
      if (s.idempotent && rec) {
        say({ ...at, label: 'Key already seen, nothing changes', tone: 'good', detail: rec === 'closed' ? `${s.service} has already undone ${s.id} under this key, so it refuses the late request.` : `${s.service} looks up the idempotency key and returns the first answer again.` });
        return rec === 'applied' ? 'ok' : 'no';
      }
      if (s.requires && !s.requires.test(state)) {
        if (s.idempotent) seen.set(s.id, 'rejected');
        say({ ...at, label: 'Condition not met', tone: 'warn', detail: `${s.service} checks "${s.requires.text}" against its data as it is now. It is false, so ${s.id} is refused and nothing is committed.` });
        return 'no';
      }
      const again = rec === 'applied' || rec === 'closed';
      const changed = apply(s.effects);
      seen.set(s.id, 'applied');
      say({ ...at, label: `Commit: ${show(s.effects)}`, changed, tone: again && changed.length ? 'bad' : 'plain', detail: again && changed.length ? `${s.service} has no idempotency key for ${s.id}, so it does the work again.` : `${s.service} commits ${s.id} in its own database.` });
      return 'ok';
    }
    if (s.undoIdempotent && rec !== 'applied') {
      say({ ...at, label: 'Nothing to undo', tone: 'good', detail: `${s.service} finds no commit left to undo for ${s.id}, so nothing changes. It closes the key.` });
      seen.set(s.id, 'closed');
      return 'ok';
    }
    const changed = apply(s.undo!);
    const blind = rec !== 'applied';
    seen.set(s.id, 'closed');
    say({ ...at, label: `Undo: ${show(s.undo!)}`, changed, tone: blind && changed.length ? 'bad' : 'plain', detail: blind && changed.length ? `There was no commit left to undo, but ${s.service} does not check, so it changes the data anyway.` : `${s.service} commits the compensation for ${s.id}.` });
    return 'ok';
  }

  function arrive(m: { step: Step; action: Action }) {
    say({ from: ORCHESTRATOR, to: m.step.service, step: m.step.id, label: `Late ${name(m.step, m.action)}`, tone: 'warn', detail: 'The delayed message arrives now. The orchestrator has moved on and ignores any answer.' });
    handle(m.step, m.action);
  }

  const name = (s: Step, a: Action) => (a === 'do' ? s.id : `undo ${s.id}`);

  /** The other saga, start to finish, with no failures of its own. */
  function runOther() {
    otherRan = true;
    const o = saga.other!;
    const ask = (s: Step, a: Action) => say({ from: OTHER_SAGA, to: s.service, step: s.id, label: name(s, a), detail: `The other saga (${o.name}) asks ${s.service} to ${a === 'do' ? 'run' : 'undo'} ${s.id}.` });
    say({ from: OTHER_SAGA, to: OTHER_SAGA, label: 'Other saga starts', tone: 'warn', detail: `${o.name} runs now, from start to finish, while the first saga is ${outcomeKnown ? 'over' : 'still part way through'}. It sees the data as it is at this moment.` });
    for (let i = 0; i < o.steps.length; i++) {
      const s = o.steps[i]!;
      ask(s, 'do');
      if (handle(s, 'do') === 'ok') { say({ from: s.service, to: OTHER_SAGA, step: s.id, label: 'Done', detail: `${s.service} answers that ${s.id} is done.` }); continue; }
      say({ from: s.service, to: OTHER_SAGA, step: s.id, label: 'Refused', tone: 'warn', detail: `${s.service} answers no, so the other saga undoes its earlier steps.` });
      otherOutcome = 'rolled_back';
      for (let k = i - 1; k >= 0; k--) {
        const u = o.steps[k]!;
        if (!u.undo) { say({ from: OTHER_SAGA, to: OTHER_SAGA, step: u.id, label: `${u.id} cannot be undone`, tone: 'bad', detail: `${u.id} has no undo, so its change stays.` }); continue; }
        ask(u, 'undo');
        handle(u, 'undo');
      }
      break;
    }
    say({ from: OTHER_SAGA, to: OTHER_SAGA, label: otherOutcome === 'completed' ? 'Other saga completed' : 'Other saga rolled back', detail: 'The first saga carries on from here.' });
  }

  function send(s: Step, action: Action, attempt: number): 'ok' | 'no' | 'timeout' {
    const address = addressOf(s.id, action, attempt);
    if (!otherRan && otherAt === address) { used.add(`${address}=${OTHER_STARTS}`); runOther(); }
    const isDown = down.has(`${s.id}:${action}`);
    const canReject = action === 'do' && s.canFail && !(s.idempotent && seen.has(s.id));
    deliveries.push({
      address,
      faults: isDown ? [] : saga.faults.filter((f) => (f === 'reject' ? canReject : f === 'outage' ? attempt === 1 : true)),
    });
    const wanted = faults.get(address);
    const fault = wanted && deliveries[deliveries.length - 1]!.faults.includes(wanted) ? wanted : undefined;
    if (fault) used.add(address);
    const waiting = late;
    late = [];
    const to = s.service;
    const what = attempt === 1 ? name(s, action) : `${name(s, action)} (try ${attempt})`;
    const ask = (over: Partial<TraceEvent> = {}) => say({ from: ORCHESTRATOR, to, step: s.id, label: what, detail: attempt === 1 ? `The orchestrator asks ${to} to ${action === 'do' ? 'run' : 'undo'} ${s.id}.` : `No answer came, so the orchestrator sends ${name(s, action)} again.`, ...over });
    const answer = (r: 'ok' | 'no') => say({ from: to, to: ORCHESTRATOR, step: s.id, label: r === 'ok' ? 'Done' : 'Refused', tone: r === 'ok' ? 'plain' : 'warn', detail: r === 'ok' ? `${to} answers that ${name(s, action)} is done.` : `${to} answers no.` });
    let result: 'ok' | 'no' | 'timeout' = 'timeout';

    if (isDown || fault === 'outage') {
      down.add(`${s.id}:${action}`);
      size++;
      ask({ lost: true, tone: 'bad', fault, detail: `${to} is down for this work, on this try and every later one. Nothing is committed.` });
    } else if (fault === 'reject') {
      size++;
      ask();
      if (s.idempotent) seen.set(s.id, 'rejected');
      say({ from: to, to: ORCHESTRATOR, step: s.id, label: 'Refused', tone: 'bad', fault, detail: `${to} says no for a business reason, such as no stock or a declined card. Nothing is committed on this try.` });
      result = 'no';
    } else if (fault === 'crash-before-commit') {
      size++;
      ask();
      say({ from: to, to, step: s.id, label: 'Crash before commit', tone: 'bad', fault, detail: `${to} crashes before it saves anything, and never answers.` });
    } else if (fault === 'delay-short' || fault === 'delay-long') {
      ask({ lost: true, tone: 'bad', fault, detail: fault === 'delay-short' ? 'The message is held up. It will arrive just after the next message is handled.' : 'The message is held up. It will arrive after the saga has ended.' });
      late.push({ step: s, action, wait: fault === 'delay-short' ? 1 : Infinity });
    } else {
      ask();
      const r = handle(s, action);
      if (fault === 'duplicate') {
        say({ from: ORCHESTRATOR, to, step: s.id, label: `${name(s, action)} again`, tone: 'bad', fault, detail: 'The queue delivers the same message twice. At-least-once delivery allows this.' });
        handle(s, action);
      }
      if (fault === 'orchestrator-crash') {
        answer(r);
        say({ from: ORCHESTRATOR, to: ORCHESTRATOR, step: s.id, label: 'Orchestrator crashes', tone: 'bad', fault, detail: `The answer arrived, but the orchestrator crashes before it writes "${name(s, action)} answered" to its log.` });
        if (saga.onOrchestratorCrash === 'forget') { late.push(...waiting); throw new Abandoned(); }
        say({ from: ORCHESTRATOR, to: ORCHESTRATOR, step: s.id, label: 'Restart from the log', tone: 'warn', detail: `The orchestrator starts again and reads its log. The log says ${name(s, action)} was sent and has no answer, so it sends the message again.` });
        say({ from: ORCHESTRATOR, to, step: s.id, label: `${name(s, action)} again`, tone: 'warn', detail: `${to} gets the same request a second time.` });
        result = handle(s, action);
        answer(result);
      } else if (fault === 'lost-reply' || fault === 'crash-after-commit') {
        if (fault === 'crash-after-commit') say({ from: to, to, step: s.id, label: 'Crash after commit', tone: 'bad', fault, detail: `${to} has saved the change, then crashes before it answers.` });
        else say({ from: to, to: ORCHESTRATOR, step: s.id, label: 'Answer lost', lost: true, tone: 'bad', fault, detail: `${to} did the work, but its answer never arrives.` });
        if (s.outbox) {
          say({ from: to, to: ORCHESTRATOR, step: s.id, label: 'Answer sent from the outbox', tone: 'good', detail: `The answer was saved in the same commit as the change, so ${to} can send it again.` });
          result = r;
        }
      } else { answer(r); result = r; }
    }
    if (result === 'timeout') say({ from: ORCHESTRATOR, to: ORCHESTRATOR, step: s.id, label: 'No answer in time', tone: 'warn', detail: 'The orchestrator cannot tell whether the work was done or not.' });
    for (const m of waiting) if (m.wait === 1) arrive(m); else late.push(m);
    return result;
  }

  function attempts(s: Step, action: Action): 'ok' | 'no' | 'timeout' {
    const tries = 1 + (action === 'do' ? s.retries : s.undoRetries);
    for (let a = 1; a <= tries; a++) {
      const r = send(s, action, a);
      if (r !== 'timeout') return r;
    }
    return 'timeout';
  }

  const park = (s: Step, action: Action) => say({ from: ORCHESTRATOR, to: DEAD_LETTERS, step: s.id, label: name(s, action), tone: 'bad', detail: `No tries are left for ${name(s, action)}, so it goes to the dead-letter queue.` });
  function replay(s: Step, action: Action): 'ok' | 'no' {
    say({ from: DEAD_LETTERS, to: s.service, step: s.id, label: `Replay ${name(s, action)}`, tone: 'good', detail: `Once ${s.service} is healthy again, the dead letter is sent again and gets an answer.` });
    const r = handle(s, action);
    say({ from: s.service, to: ORCHESTRATOR, step: s.id, label: r === 'ok' ? 'Done' : 'Refused', detail: `${s.service} answers at last.` });
    return r;
  }

  let outcome: Outcome = 'completed';
  let outcomeKnown = false;
  let abandoned = false;
  function rollBack(from: number, why: string) {
    outcome = 'rolled_back';
    say({ from: ORCHESTRATOR, to: ORCHESTRATOR, label: 'Start undoing', tone: 'warn', detail: why });
    const dead: Step[] = [];
    for (let i = from; i >= 0; i--) {
      const s = saga.steps[i]!;
      if (!s.undo) say({ from: ORCHESTRATOR, to: ORCHESTRATOR, step: s.id, label: `${s.id} cannot be undone`, tone: 'bad', detail: `${s.id} has no undo, so its change stays although the saga is being rolled back.` });
      else if (attempts(s, 'undo') === 'timeout') { park(s, 'undo'); dead.push(s); }
    }
    if (saga.deadLetters === 'replay') for (const s of dead) replay(s, 'undo');
    else if (dead.length) outcome = 'stuck';
  }

  try {
  for (let i = 0; i < saga.steps.length; i++) {
    const s = saga.steps[i]!;
    let r = attempts(s, 'do');
    if (r === 'timeout' && s.onTimeout === 'wait') {
      park(s, 'do');
      if (saga.deadLetters === 'leave') { outcome = 'stuck'; break; }
      r = replay(s, 'do');
    }
    if (r === 'ok') continue;
    if (r === 'no') rollBack(i - 1, `${s.id} was refused, so the orchestrator undoes the steps before it, newest first.`);
    else if (s.onTimeout === 'undo-too') rollBack(i, `${s.id} never answered. It may have been done, so the orchestrator undoes it too, then the steps before it.`);
    else rollBack(i - 1, `${s.id} never answered. The orchestrator assumes it was not done and undoes only the steps before it.`);
    break;
  }
  } catch (e) {
    if (!(e instanceof Abandoned)) throw e;
    outcome = 'stuck';
    abandoned = true;
  }
  outcomeKnown = true;

  const ends = { completed: 'Saga completed', rolled_back: 'Saga rolled back', stuck: 'Saga stuck' };
  const notes = { completed: 'Every step answered yes.', rolled_back: 'The orchestrator has finished undoing.', stuck: abandoned ? 'The orchestrator kept its progress only in memory, so after the crash nothing finishes the saga or undoes the steps already done.' : 'A message is left in the dead-letter queue and nobody handles it.' };
  say({ from: ORCHESTRATOR, to: ORCHESTRATOR, label: ends[outcome], tone: outcome === 'stuck' ? 'bad' : 'plain', detail: notes[outcome] });
  // Not placed, or placed before a message that was never sent: it runs once the first saga is over.
  if (!otherRan) runOther();
  for (const m of late) arrive(m);
  state.set('saga.outcome', outcome);
  if (saga.other) state.set('other.outcome', otherOutcome);
  const unused = [...faults.keys()].filter((a) => !used.has(a));
  if (otherAt && !used.has(`${otherAt}=${OTHER_STARTS}`)) unused.push(`${otherAt}=${OTHER_STARTS}`);
  return { outcome, state, deliveries, size, trace, unused };
}

export const brokenRules = (saga: Saga, state: State): string[] => saga.rules.filter((r) => !r.holds(state)).map((r) => r.id);
