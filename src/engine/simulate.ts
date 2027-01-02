import { FAULTS, OTHER_STARTS, OTHER_STEP, SagaError, type Effect, type Fault, type Outcome, type PlannedFault, type Saga, type State, type Step, type Value } from './types.ts';

export type Action = 'do' | 'undo';
export type Tone = 'plain' | 'good' | 'bad' | 'warn';
export const ORCHESTRATOR = 'orchestrator';
export const DEAD_LETTERS = 'dead letters';
export const OTHER_SAGA = 'other saga';
/** In a choreography: whoever asked for the saga and waits to hear how it ended. */
export const CALLER = 'caller';

/** True for an entry that places the other saga, which is not a failure. */
export const isMarker = (p: PlannedFault) => p.fault === OTHER_STARTS || p.fault === OTHER_STEP;
/** How many entries of a plan are failures. */
export const faultCount = (plan: PlannedFault[]) => plan.filter((p) => !isMarker(p)).length;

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
  /** Set when the service saved a change for this step: the change itself, or its undo. */
  commit?: 'do' | 'undo';
  changed: string[];
  /** Seconds since the saga began. Only when the file says something about time. */
  seconds?: number;
  state: Record<string, Value>;
}
/** A point where a failure could be injected. */
export interface Delivery {
  address: string;
  faults: Fault[];
  /** False for a message of the other saga. */
  main: boolean;
}
/** The first moment an "always" rule was broken. */
export interface Moment { event: number; state: State }
export interface Run {
  outcome: Outcome;
  state: State;
  deliveries: Delivery[];
  /** How many messages were handled or lost, used to pick the shortest sequence. */
  size: number;
  /** Planned failures that never happened, as addresses. A marker for the other saga is listed in full, as "address=other-starts". */
  unused: string[];
  trace: TraceEvent[];
  /** The ids of the rules this run broke. */
  broken: string[];
  /** For each broken "always" rule, when it first broke. */
  moments: Map<string, Moment>;
  /** For each marker that was used, the index in deliveries where the other saga's messages begin. */
  starts: number[];
  /** True when the other saga still had messages to send after the first saga was over. */
  otherLeft: boolean;
}

export const addressOf = (step: string, action: Action, attempt: number) => `${step}:${action}:${attempt}`;

export function formatPlan(plan: PlannedFault[]): string {
  return plan.map((p) => `${addressOf(p.step, p.action, p.attempt)}=${p.fault}`).join(',');
}
export function parsePlan(text: string): PlannedFault[] {
  if (!text.trim()) return [];
  const plan = text.split(',').map((part) => {
    const m = /^([A-Za-z][\w-]*):(do|undo):(\d{1,3})=([a-z-]+)$/.exec(part.trim());
    if (!m || !(FAULTS.includes(m[4] as Fault) || m[4] === OTHER_STARTS || m[4] === OTHER_STEP)) throw new SagaError(`Cannot read "${part.trim()}". Write failures like "charge:do:1=lost-reply".`);
    return { step: m[1]!, action: m[2] as Action, attempt: Number(m[3]), fault: m[4] as PlannedFault['fault'] };
  });
  const real = plan.filter((p) => !isMarker(p));
  if (new Set(real.map((p) => addressOf(p.step, p.action, p.attempt))).size !== real.length) throw new SagaError('The same message has two failures. Each message can have one.');
  if (plan.filter((p) => p.fault === OTHER_STARTS).length > 1) throw new SagaError(`"${OTHER_STARTS}" may appear once. The other saga runs one time.`);
  return plan;
}

const show = (e: Effect[]) => e.map((x) => `${x.key.split('.')[1]} ${x.op} ${x.value}`).join(', ');

type Answer = 'ok' | 'no';
/** A saga in progress. It pauses just before each message it sends and says which one. */
type Machine = Generator<string, Outcome, void>;
/** One orchestrated saga: the first one, or the other one. */
interface Lead { me: string; the: string; steps: Step[]; faults: Fault[]; clock: number }

const name = (s: Step, a: Action) => (a === 'do' ? s.id : `undo ${s.id}`);

/**
 * Runs the saga once with the given failures. Time is only counted, and there is no
 * randomness, so the same saga and plan always give the same run.
 */
export function simulate(saga: Saga, plan: PlannedFault[], withTrace = true): Run {
  const faults = new Map<string, Fault>();
  const markers = new Map<string, PlannedFault[]>();
  for (const p of plan) {
    const a = addressOf(p.step, p.action, p.attempt);
    if (isMarker(p)) markers.set(a, [...(markers.get(a) ?? []), p]);
    else faults.set(a, p.fault as Fault);
  }
  const state: State = new Map(saga.initial);
  /** What each service remembers about a step, if it keeps keys. */
  const seen = new Map<string, 'applied' | 'rejected' | 'closed'>();
  const down = new Set<string>();
  const deliveries: Delivery[] = [];
  const trace: TraceEvent[] = [];
  const used = new Set<string>();
  const unusedMarkers: string[] = [];
  const starts: number[] = [];
  const moments = new Map<string, Moment>();
  const always = saga.rules.filter((r) => r.always);
  let late: { step: Step; action: Action; wait: number; lead: Lead }[] = [];
  let size = 0;
  /** Set by a choreography, which has no orchestrator to keep the time. */
  let firstSeconds: number | null = null;
  /** The moment of the event being told, in seconds since its own saga began. */
  let now = 0;

  function say(e: Omit<TraceEvent, 'state' | 'changed' | 'tone'> & { tone?: Tone; changed?: string[] }) {
    if (withTrace) trace.push({ tone: 'plain', changed: [], ...e, ...(saga.timed ? { seconds: round(now) } : {}), state: Object.fromEntries(state) });
  }
  function watch() {
    for (const r of always) if (!moments.has(r.id) && !r.holds(state)) moments.set(r.id, { event: trace.length, state: new Map(state) });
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
    // One step is one commit, so nobody can see the data between two of its changes.
    watch();
    return changed;
  }

  /** Seconds for one message. A service that keeps keys answers a repeat from what it saved, at once. */
  const work = (s: Step, action: Action) => ((action === 'do' ? s.idempotent && seen.has(s.id) : s.undoIdempotent && seen.get(s.id) !== 'applied') ? 0 : s.takes);

  /** The service handles one copy of a message. Returns its answer. */
  function handle(s: Step, action: Action): Answer {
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
      say({ ...at, commit: 'do', label: `Commit: ${show(s.effects)}`, changed, tone: again && changed.length ? 'bad' : 'plain', detail: again && changed.length ? `${s.service} has no idempotency key for ${s.id}, so it does the work again.` : `${s.service} commits ${s.id} in its own database.` });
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
    say({ ...at, commit: 'undo', label: `Undo: ${show(s.undo!)}`, changed, tone: blind && changed.length ? 'bad' : 'plain', detail: blind && changed.length ? `There was no commit left to undo, but ${s.service} does not check, so it changes the data anyway.` : `${s.service} commits the compensation for ${s.id}.` });
    return 'ok';
  }

  const canReject = (s: Step, action: Action) => action === 'do' && s.canFail && !(s.idempotent && seen.has(s.id));
  /** Notes a point where a failure can happen, and returns the one planned for it. */
  function injected(address: string, possible: Fault[], main: boolean): Fault | undefined {
    deliveries.push({ address, faults: possible, main });
    const wanted = faults.get(address);
    if (!wanted || !possible.includes(wanted)) return undefined;
    used.add(address);
    return wanted;
  }

  // ---- A saga with an orchestrator ----

  function arrive(m: { step: Step; action: Action; lead: Lead }) {
    now = m.lead.clock;
    say({ from: m.lead.me, to: m.step.service, step: m.step.id, label: `Late ${name(m.step, m.action)}`, tone: 'warn', detail: `The delayed message arrives now. ${cap(m.lead.the)} has moved on and ignores any answer.` });
    handle(m.step, m.action);
  }

  /** Sends one message. Null when the orchestrator crashed and forgot where it was. */
  function send(lead: Lead, s: Step, action: Action, attempt: number): Answer | 'timeout' | null {
    const { me, the } = lead;
    const address = addressOf(s.id, action, attempt);
    const isDown = down.has(`${s.id}:${action}`);
    const fault = injected(address, isDown ? [] : lead.faults.filter((f) => (f === 'reject' ? canReject(s, action) : f === 'outage' ? attempt === 1 : true)), me === ORCHESTRATOR);
    const waiting = late;
    late = [];
    const to = s.service;
    const what = attempt === 1 ? name(s, action) : `${name(s, action)} (try ${attempt})`;
    const ask = (over: Partial<TraceEvent> = {}) => say({ from: me, to, step: s.id, label: what, detail: attempt === 1 ? `${cap(the)} asks ${to} to ${action === 'do' ? 'run' : 'undo'} ${s.id}.` : `No answer came, so ${the} sends ${name(s, action)} again.`, ...over });
    const answer = (r: Answer) => say({ from: to, to: me, step: s.id, label: r === 'ok' ? 'Done' : 'Refused', tone: r === 'ok' ? 'plain' : 'warn', detail: r === 'ok' ? `${to} answers that ${name(s, action)} is done.` : `${to} answers no.` });
    let result: Answer | 'timeout' = 'timeout';
    const sent = lead.clock;
    let took = work(s, action);
    now = sent;
    /** An answer that comes after the orchestrator stopped waiting is no answer. */
    const hear = (r: Answer) => {
      now = sent + took;
      if (took <= s.waits) { answer(r); result = r; return; }
      say({ from: to, to: me, step: s.id, label: 'Answer too late', tone: 'bad', detail: `${to} needs ${took} seconds, but ${the} waits ${s.waits}. Nobody listens to this answer any more.` });
    };

    if (isDown || fault === 'outage') {
      down.add(`${s.id}:${action}`);
      size++;
      ask({ lost: true, tone: 'bad', fault, detail: `${to} is down for this work, on this try and every later one. Nothing is committed.` });
    } else if (fault === 'reject') {
      size++;
      ask();
      if (s.idempotent) seen.set(s.id, 'rejected');
      now = sent + took;
      say({ from: to, to: me, step: s.id, label: 'Refused', tone: 'bad', fault, detail: `${to} says no for a business reason, such as no stock or a declined card. Nothing is committed on this try.${took > s.waits ? ` It took ${took} seconds and ${the} waited ${s.waits}, so nobody hears it.` : ''}` });
      if (took <= s.waits) result = 'no';
    } else if (fault === 'crash-before-commit') {
      size++;
      ask();
      say({ from: to, to, step: s.id, label: 'Crash before commit', tone: 'bad', fault, detail: `${to} crashes before it saves anything, and never answers.` });
    } else if (fault === 'delay-short' || fault === 'delay-long') {
      ask({ lost: true, tone: 'bad', fault, detail: fault === 'delay-short' ? 'The message is held up. It will arrive just after the next message is handled.' : 'The message is held up. It will arrive after the saga has ended.' });
      late.push({ step: s, action, wait: fault === 'delay-short' ? 1 : Infinity, lead });
    } else {
      ask();
      now = sent + took;
      const r = handle(s, action);
      if (fault === 'duplicate') {
        say({ from: me, to, step: s.id, label: `${name(s, action)} again`, tone: 'bad', fault, detail: 'The queue delivers the same message twice. At-least-once delivery allows this.' });
        handle(s, action);
      }
      if (fault === 'orchestrator-crash') {
        answer(r);
        say({ from: me, to: me, step: s.id, label: 'Orchestrator crashes', tone: 'bad', fault, detail: `The answer arrived, but ${the} crashes before it writes "${name(s, action)} answered" to its log.` });
        if (saga.onOrchestratorCrash === 'forget') { late.push(...waiting); return null; }
        say({ from: me, to: me, step: s.id, label: 'Restart from the log', tone: 'warn', detail: `${cap(the)} starts again and reads its log. The log says ${name(s, action)} was sent and has no answer, so it sends the message again.` });
        say({ from: me, to, step: s.id, label: `${name(s, action)} again`, tone: 'warn', detail: `${to} gets the same request a second time.` });
        took += work(s, action);
        now = sent + took;
        result = handle(s, action);
        answer(result);
      } else if (fault === 'lost-reply' || fault === 'crash-after-commit') {
        if (fault === 'crash-after-commit') say({ from: to, to, step: s.id, label: 'Crash after commit', tone: 'bad', fault, detail: `${to} has saved the change, then crashes before it answers.` });
        else say({ from: to, to: me, step: s.id, label: 'Answer lost', lost: true, tone: 'bad', fault, detail: `${to} did the work, but its answer never arrives.` });
        if (s.outbox) {
          took += s.outboxTakes;
          now = sent + took;
          const late = took > s.waits;
          say({ from: to, to: me, step: s.id, label: 'Answer sent from the outbox', tone: late ? 'warn' : 'good', detail: `The answer was saved in the same commit as the change, so ${to} can send it again.${late ? ` It takes ${took} seconds and ${the} waited ${s.waits}, so nobody hears it.` : ''}` });
          if (!late) result = r;
        }
      } else hear(r);
    }
    lead.clock = now = sent + (result === 'timeout' ? s.waits : took);
    if (result === 'timeout') say({ from: me, to: me, step: s.id, label: 'No answer in time', tone: 'warn', detail: `${cap(the)} cannot tell whether the work was done or not.` });
    for (const m of waiting) if (m.wait === 1) arrive(m); else late.push(m);
    return result;
  }

  function* orchestrate(lead: Lead): Machine {
    const { me, the, steps } = lead;
    const expired = () => saga.timeLimit !== null && me === ORCHESTRATOR && lead.clock >= saga.timeLimit;
    const outOfTime = (then: string) => { now = lead.clock; say({ from: me, to: me, label: 'Time limit reached', tone: 'warn', detail: `The saga may take ${saga.timeLimit} seconds. ${then}` }); };
    function* attempts(s: Step, action: Action): Generator<string, Answer | 'timeout' | null, void> {
      const tries = 1 + (action === 'do' ? s.retries : s.undoRetries);
      for (let a = 1; a <= tries; a++) {
        if (a > 1) {
          lead.clock += s.pause;
          if (action === 'do' && s.onTimeout !== 'wait' && expired()) { outOfTime(`${s.id} is not tried again.`); return 'timeout'; }
        }
        yield addressOf(s.id, action, a);
        const r = send(lead, s, action, a);
        if (r !== 'timeout') return r;
      }
      return 'timeout';
    }
    const park = (s: Step, action: Action) => { now = lead.clock; return say({ from: me, to: DEAD_LETTERS, step: s.id, label: name(s, action), tone: 'bad', detail: `No tries are left for ${name(s, action)}, so it goes to the dead-letter queue.` }); };
    function replay(s: Step, action: Action): Answer {
      now = lead.clock;
      say({ from: DEAD_LETTERS, to: s.service, step: s.id, label: `Replay ${name(s, action)}`, tone: 'good', detail: `Once ${s.service} is healthy again, the dead letter is sent again and gets an answer.` });
      lead.clock = now = lead.clock + work(s, action);
      const r = handle(s, action);
      say({ from: s.service, to: me, step: s.id, label: r === 'ok' ? 'Done' : 'Refused', detail: `${s.service} answers at last.` });
      return r;
    }
    function* rollBack(from: number, why: string): Generator<string, Outcome | null, void> {
      say({ from: me, to: me, label: 'Start undoing', tone: 'warn', detail: why });
      const dead: Step[] = [];
      for (let i = from; i >= 0; i--) {
        const s = steps[i]!;
        if (!s.undo) { say({ from: me, to: me, step: s.id, label: `${s.id} cannot be undone`, tone: 'bad', detail: `${s.id} has no undo, so its change stays although the saga is being rolled back.` }); continue; }
        const r = yield* attempts(s, 'undo');
        if (r === null) return null;
        if (r === 'timeout') { park(s, 'undo'); dead.push(s); }
      }
      if (saga.deadLetters === 'replay') for (const s of dead) replay(s, 'undo');
      else if (dead.length) return 'stuck';
      return 'rolled_back';
    }
    function* body(): Generator<string, Outcome | null, void> {
      for (let i = 0; i < steps.length; i++) {
        const s = steps[i]!;
        if (expired()) { outOfTime(`${cap(the)} does not start ${s.id}.`); return yield* rollBack(i - 1, `The time is up, so ${the} undoes the steps already done, newest first.`); }
        let r = yield* attempts(s, 'do');
        if (r === null) return null;
        if (r === 'timeout' && s.onTimeout === 'wait') {
          park(s, 'do');
          if (saga.deadLetters === 'leave') return 'stuck';
          r = replay(s, 'do');
        }
        if (r === 'ok') continue;
        if (r === 'no') return yield* rollBack(i - 1, `${s.id} was refused, so ${the} undoes the steps before it, newest first.`);
        if (s.onTimeout === 'undo-too') return yield* rollBack(i, `${s.id} never answered. It may have been done, so ${the} undoes it too, then the steps before it.`);
        return yield* rollBack(i - 1, `${s.id} never answered. ${cap(the)} assumes it was not done and undoes only the steps before it.`);
      }
      return 'completed';
    }
    const result = yield* body();
    now = lead.clock;
    const outcome = result ?? 'stuck';
    finish(me, outcome, {
      completed: 'Every step answered yes.', rolled_back: `${cap(the)} has finished undoing.`,
      stuck: result === null ? `${cap(the)} kept its progress only in memory, so after the crash nothing finishes the saga or undoes the steps already done.` : 'A message is left in the dead-letter queue and nobody handles it.',
    }[outcome]);
    return outcome;
  }

  function finish(me: string, outcome: Outcome, detail: string) {
    const what = me === OTHER_SAGA ? 'Other saga' : 'Saga';
    say({ from: me, to: me, label: `${what} ${{ completed: 'completed', rolled_back: 'rolled back', stuck: 'stuck' }[outcome]}`, tone: outcome === 'stuck' ? 'bad' : 'plain', detail });
  }

  // ---- A saga without one: each service reacts to the event before it ----

  function* choreograph(): Machine {
    /** again: a copy, a late arrival or a replay. It is handled as it is, with no new failure. */
    interface Message { i: number; action: Action; from: string; tries: number; at: number; again?: 'late' | 'replay' }
    const steps = saga.steps;
    let queue: Message[] = [{ i: 0, action: 'do', from: CALLER, tries: 0, at: 0 }];
    const held: Message[] = [];
    const dead: Message[] = [];
    const counts = new Map<string, number>();
    const published = new Set<string>();
    let ended: Outcome | null = null;
    let endedAt: number | null = null;
    const end = (o: Outcome) => { ended = o; endedAt ??= now; };
    /** Undos the watchdog has asked for and not heard about. Null until it steps in. */
    let asked: Set<number> | null = null;
    let rounds = 0;

    const post = (i: number, action: Action, from: string) => { queue.push({ i, action, from, tries: 0, at: now }); };
    /** Nobody has heard how the saga ended, and the time is up. */
    function watchdog() {
      now = Math.max(now, saga.timeLimit!);
      rounds++;
      asked ??= new Set(steps.flatMap((s, i) => (s.undo ? [i] : [])));
      say({ from: CALLER, to: CALLER, label: 'Time limit reached', tone: 'warn', detail: `The watchdog has waited ${saga.timeLimit} seconds and does not know how the saga ended. It asks every service ${rounds > 1 ? 'that has not confirmed its undo ' : ''}to undo its step.` });
      queue.unshift(...[...asked].sort((a, b) => b - a).map((i): Message => ({ i, action: 'undo', from: CALLER, tries: 0, at: now })));
      if (!asked.size) end('rolled_back');
    }
    function undoBefore(i: number, from: string) {
      for (let k = i - 1; k >= 0; k--) {
        const s = steps[k]!;
        if (s.undo) { post(k, 'undo', from); return; }
        say({ from: s.service, to: s.service, step: s.id, label: `${s.id} cannot be undone`, tone: 'bad', detail: `${s.id} has no undo, so its change stays, and the event is passed on to the step before it.` });
      }
      end('rolled_back');
      say({ from, to: CALLER, label: 'Rolled back', tone: 'warn', detail: 'The last undo is done, and the caller hears that the saga was rolled back.' });
    }
    /** The event that tells the next service what happened. */
    function publish(m: Message, r: Answer) {
      const s = steps[m.i]!;
      published.add(`${s.id}:${m.action}`);
      if (asked) {
        // The watchdog has asked everyone already, so nothing is passed back any more.
        if (m.action === 'undo') {
          asked.delete(m.i);
          if (asked.size || ended) return;
          end('rolled_back');
          say({ from: s.service, to: CALLER, label: 'Rolled back', tone: 'warn', detail: 'Every service has confirmed its undo.' });
          return;
        }
        if (r === 'no') return;
      }
      if (m.action === 'do' && r === 'ok') {
        if (m.i < steps.length - 1) { post(m.i + 1, 'do', s.service); return; }
        if (!asked) end('completed');
        say({ from: s.service, to: CALLER, step: s.id, label: 'Completed', detail: asked ? 'The last step is done, but the caller has already given up on the saga.' : 'The last step is done, and the caller hears that the saga is complete.' });
      } else undoBefore(m.i, s.service);
    }
    /** Handles one copy. Returns null when the service recognises it and its event has already gone out. */
    function perform(m: Message): Answer | null {
      const s = steps[m.i]!;
      now = m.at + work(s, m.action);
      const known = m.action === 'do' ? s.idempotent && seen.has(s.id) : s.undoIdempotent && seen.get(s.id) !== 'applied';
      const r = handle(s, m.action);
      return known && published.has(`${s.id}:${m.action}`) ? null : r;
    }
    const process = (m: Message) => { const r = perform(m); if (r) publish(m, r); };
    const park = (m: Message) => {
      const s = steps[m.i]!;
      dead.push(m);
      say({ from: s.service, to: DEAD_LETTERS, step: s.id, label: name(s, m.action), tone: 'bad', detail: `No deliveries are left for ${name(s, m.action)}, so the message goes to the dead-letter queue.` });
    };
    /** The service never confirmed the message, so the queue delivers it again. */
    const redeliver = (m: Message) => {
      const s = steps[m.i]!;
      if (m.tries >= (m.action === 'do' ? s.retries : s.undoRetries)) park(m);
      else queue.unshift({ ...m, tries: m.tries + 1, at: m.at + s.waits + s.pause });
    };

    for (;;) {
      if (saga.timeLimit !== null && !ended && !asked && queue.length && queue[0]!.at >= saga.timeLimit) { now = queue[0]!.at; watchdog(); continue; }
      let m = queue.shift();
      if (!m && saga.deadLetters === 'replay' && dead.length) m = { ...dead.shift()!, again: 'replay', at: now };
      if (!m && saga.timeLimit !== null && !ended && rounds < 3) { watchdog(); continue; }
      if (!m && held.length) m = { ...held.shift()!, again: 'late', at: now };
      if (!m) break;
      now = m.at;
      const s = steps[m.i]!, to = s.service, what = name(s, m.action);
      if (m.again) {
        const replayed = m.again === 'replay';
        say({ from: replayed ? DEAD_LETTERS : m.from, to, step: s.id, label: `${replayed ? 'Replay' : 'Late'} ${what}`, tone: replayed ? 'good' : 'warn', detail: replayed ? `Once ${to} is healthy again, the dead letter is delivered again.` : 'The delayed message arrives now.' });
        process(m);
        continue;
      }
      const n = (counts.get(`${s.id}:${m.action}`) ?? 0) + 1;
      counts.set(`${s.id}:${m.action}`, n);
      const address = addressOf(s.id, m.action, n);
      yield address;
      const action = m.action, tries = m.tries;
      const fault = injected(address, saga.faults.filter((f) => (f === 'reject' ? canReject(s, action) : f === 'outage' ? tries === 0 : f !== 'orchestrator-crash')), true);
      const event = (over: Partial<TraceEvent> = {}) => say({ from: m.from, to, step: s.id, label: n === 1 ? what : `${what} (delivery ${n})`, detail: tries ? `${to} did not confirm the message, so the queue delivers it again.` : `${m.from === CALLER ? 'The caller starts the saga' : `An event from ${m.from} arrives`}, and ${to} reacts by ${action === 'do' ? 'running' : 'undoing'} ${s.id}.`, ...over });

      if (fault === 'outage') {
        size++;
        event({ lost: true, tone: 'bad', fault, detail: `${to} is down for this message on every delivery. Nothing is committed.` });
        park(m);
      } else if (fault === 'reject') {
        size++;
        event();
        if (s.idempotent) seen.set(s.id, 'rejected');
        say({ from: to, to, step: s.id, label: 'Refused', tone: 'bad', fault, detail: `${to} says no for a business reason and publishes that. Nothing is committed.` });
        publish(m, 'no');
      } else if (fault === 'crash-before-commit') {
        size++;
        event();
        say({ from: to, to, step: s.id, label: 'Crash before commit', tone: 'bad', fault, detail: `${to} crashes before it saves anything. It never confirmed the message.` });
        redeliver(m);
      } else if (fault === 'delay-short' || fault === 'delay-long') {
        event({ lost: true, tone: 'bad', fault, detail: fault === 'delay-short' ? 'The message is held up. It will arrive just after the next message is handled.' : 'The message is held up. It will arrive after every other message.' });
        if (fault === 'delay-long') held.push(m);
        else queue.splice(1, 0, { ...m, again: 'late' });
      } else {
        event();
        if (fault === 'lost-reply' || fault === 'crash-after-commit') {
          const r = perform(m);
          if (fault === 'crash-after-commit') say({ from: to, to, step: s.id, label: 'Crash after commit', tone: 'bad', fault, detail: `${to} has saved the change, then crashes before it publishes its event or confirms the message.` });
          else say({ from: to, to, step: s.id, label: 'Event lost', tone: 'bad', fault, detail: `${to} did the work and confirmed the message, but its own event is never published.${s.outbox ? '' : ' Nobody else knows, so nobody carries on.'}` });
          if (r && s.outbox) {
            now += s.outboxTakes;
            say({ from: to, to, step: s.id, label: 'Event sent from the outbox', tone: 'good', detail: `The event was saved in the same commit as the change, so ${to} publishes it later.` });
            publish(m, r);
          }
          if (fault === 'crash-after-commit') redeliver(m);
        } else {
          const slow = work(s, action) > s.waits;
          process(m);
          // Still working when the queue stops waiting, so it hands the message out once more.
          if (slow && tries < (action === 'do' ? s.retries : s.undoRetries)) queue.push({ ...m, tries: tries + 1, at: m.at + s.waits });
          if (fault === 'duplicate') {
            say({ from: m.from, to, step: s.id, label: `${what} again`, tone: 'bad', fault, detail: 'The queue delivers the same message twice. At-least-once delivery allows this.' });
            process(m);
          }
        }
      }
    }
    // Once the watchdog has had everything undone, a step left in the queue no longer matters.
    const open = asked && ended ? dead.filter((m) => m.action === 'undo') : dead;
    const outcome: Outcome = open.length ? 'stuck' : ended ?? 'stuck';
    now = endedAt ?? now;
    firstSeconds = now;
    finish(CALLER, outcome, {
      completed: 'The caller was told that every step is done.', rolled_back: 'The caller was told that the saga was rolled back.',
      stuck: open.length ? 'A message is left in the dead-letter queue and nobody handles it.' : 'No message is left, and the caller was never told how the saga ended. Nothing in this design notices.',
    }[outcome]);
    return outcome;
  }

  // ---- The schedule ----

  watch();
  const lead: Lead = { me: ORCHESTRATOR, the: 'the orchestrator', steps: saga.steps, faults: saga.faults, clock: 0 };
  const second: Lead | null = saga.other && { me: OTHER_SAGA, the: 'the other saga', steps: saga.other.steps, faults: saga.other.failures ? saga.faults : [], clock: 0 };
  const first = saga.style === 'choreography' ? choreograph() : orchestrate(lead);
  const other = second && orchestrate(second);
  let otherOutcome: Outcome | null = null;
  let otherBegun = false;
  let firstOver = false;
  /** Lets the other saga send one message. */
  function otherSends() {
    if (!otherBegun) {
      otherBegun = true;
      now = 0;
      say({ from: OTHER_SAGA, to: OTHER_SAGA, label: 'Other saga starts', tone: 'warn', detail: `${saga.other!.name} starts now, while the first saga is ${firstOver ? 'over' : 'still part way through'}. It sees the data as it is at this moment.` });
      other!.next();
    }
    const r = other!.next();
    if (r.done) otherOutcome = r.value;
  }

  let turn = first.next();
  while (!turn.done) {
    for (const p of markers.get(turn.value) ?? []) {
      if (!other || otherOutcome) { unusedMarkers.push(`${turn.value}=${p.fault}`); continue; }
      starts.push(deliveries.length);
      do otherSends(); while (p.fault === OTHER_STARTS && !otherOutcome);
    }
    markers.delete(turn.value);
    turn = first.next();
  }
  firstOver = true;
  const outcome = turn.value;
  const otherLeft = !!other && !otherOutcome;
  // Whatever the other saga has not sent yet, it sends once the first saga is over.
  while (other && !otherOutcome) otherSends();
  for (const m of late) arrive(m);

  state.set('saga.outcome', outcome);
  state.set('saga.seconds', round(firstSeconds ?? lead.clock));
  if (second) state.set('other.seconds', round(second.clock));
  if (otherOutcome) state.set('other.outcome', otherOutcome);
  for (const [address, list] of markers) for (const p of list) unusedMarkers.push(`${address}=${p.fault}`);
  return {
    outcome, state, deliveries, size, trace, moments, starts, otherLeft,
    unused: [...[...faults.keys()].filter((a) => !used.has(a)), ...unusedMarkers],
    broken: saga.rules.filter((r) => (r.always ? moments.has(r.id) : !r.holds(state))).map((r) => r.id),
  };
}

const round = (n: number) => Math.round(n * 1e6) / 1e6;
const cap = (s: string) => s[0]!.toUpperCase() + s.slice(1);
