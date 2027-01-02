import { AHEAD, ANY_DELAY, FAULTS, OTHER_STARTS, OTHER_STEP, SagaError, type Effect, type Fault, type Outcome, type PlannedFault, type Saga, type State, type Step, type Value } from './types.ts';

export type Action = 'do' | 'undo';
export type Tone = 'plain' | 'good' | 'bad' | 'warn';
export const ORCHESTRATOR = 'orchestrator';
export const DEAD_LETTERS = 'dead letters';
export const OTHER_SAGA = 'other saga';
/** In a choreography: whoever asked for the saga and waits to hear how it ended. */
export const CALLER = 'caller';

/** True for an entry that only changes the order: it places another saga or a parallel step. Not a failure. */
export const isMarker = (p: PlannedFault) => p.fault === OTHER_STARTS || p.fault === OTHER_STEP || p.fault === AHEAD;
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
  /** Set when the condition of the step was false, so the step was left out. */
  skipped?: boolean;
  changed: string[];
  /** Seconds since the saga began. Only when the file says something about time. */
  seconds?: number;
  state: Record<string, Value>;
}
/** Something else that could go first: a message of another saga, or of a step that runs at the same time. */
export type Guest = Pick<PlannedFault, 'fault' | 'who'>;
/** A point where a failure could be injected. */
export interface Delivery {
  address: string;
  faults: Fault[];
  /** What could have been sent just before this message instead. */
  guests: Guest[];
}
/** The first moment an "always" rule was broken. */
export interface Moment { event: number; state: State }
export interface Run {
  outcome: Outcome;
  state: State;
  deliveries: Delivery[];
  /** How many messages were handled or lost, used to pick the shortest sequence. */
  size: number;
  /** Planned failures that never happened, as addresses. Entries that only change the order are listed in full, as "address=other-starts". */
  unused: string[];
  trace: TraceEvent[];
  /** The ids of the rules this run broke. */
  broken: string[];
  /** For each broken "always" rule, when it first broke. */
  moments: Map<string, Moment>;
  /** For each marker that was used, the index in deliveries where the messages it let through begin. */
  starts: number[];
}

export const addressOf = (step: string, action: Action, attempt: number) => `${step}:${action}:${attempt}`;

const word = (p: Pick<PlannedFault, 'fault' | 'who'>) => `${p.fault}${p.who ? `.${p.who}` : ''}`;
export function formatPlan(plan: PlannedFault[]): string {
  return plan.map((p) => `${addressOf(p.step, p.action, p.attempt)}=${word(p)}`).join(',');
}
export function parsePlan(text: string): PlannedFault[] {
  if (!text.trim()) return [];
  const plan = text.split(',').map((part) => {
    const m = /^([A-Za-z][\w-]*):(do|undo):(\d{1,3})=([a-z-]+)(?:\.([\w-]+(?:\/undo)?))?$/.exec(part.trim());
    const fault = m?.[4] as PlannedFault['fault'], who = m?.[5];
    const known = fault === AHEAD ? !!who : fault === ANY_DELAY ? /^[1-9]\d{0,2}$/.test(who ?? '') : fault === OTHER_STARTS || fault === OTHER_STEP || ((FAULTS as readonly string[]).includes(fault) && !who);
    if (!m || !known) throw new SagaError(`Cannot read "${part.trim()}". Write failures like "charge:do:1=lost-reply".`);
    return { step: m[1]!, action: m[2] as Action, attempt: Number(m[3]), fault, ...(who ? { who } : {}) };
  });
  const real = plan.filter((p) => !isMarker(p));
  if (new Set(real.map((p) => addressOf(p.step, p.action, p.attempt))).size !== real.length) throw new SagaError('The same message has two failures. Each message can have one.');
  const starts = plan.filter((p) => p.fault === OTHER_STARTS).map((p) => p.who);
  if (new Set(starts).size !== starts.length) throw new SagaError(`"${OTHER_STARTS}" may appear once for each saga. It runs one time.`);
  return plan;
}

const show = (e: Effect[]) => e.map((x) => `${x.key.split('.')[1]} ${x.op} ${x.value}`).join(', ');

type Answer = 'ok' | 'no';
/** The next message of a saga, and the parallel steps that could go before it. */
interface Turn { address: string; ahead: string[] }
/** A saga in progress. It pauses before each message and then sends exactly one. */
type Machine = Generator<Turn, Outcome, void>;
/** One saga of the run: the first one, or another one. */
interface Lead { me: string; the: string; title: string; style: Saga['style']; steps: Step[]; faults: Fault[]; clock: number }

/** For each step, the steps it waits for. Without "after" that is the one before it. */
export const waitsFor = (steps: Step[]): number[][] => steps.map((s, i) => (s.after ? s.after.map((id) => steps.findIndex((x) => x.id === id)) : i ? [i - 1] : []));

const name = (s: Step, a: Action) => (a === 'do' ? s.id : `undo ${s.id}`);

/**
 * Runs the saga once with the given failures. Time is only counted, and there is no
 * randomness, so the same saga and plan always give the same run.
 */
export function simulate(saga: Saga, plan: PlannedFault[], withTrace = true): Run {
  const faults = new Map<string, PlannedFault>();
  const markers = new Map<string, PlannedFault[]>();
  for (const p of plan) {
    const a = addressOf(p.step, p.action, p.attempt);
    if (isMarker(p)) markers.set(a, [...(markers.get(a) ?? []), p]);
    else faults.set(a, p);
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
  let late: { step: Step; action: Action; wait: number; lead: Lead; address?: string }[] = [];
  let size = 0;
  /** What could go before the message that is sent next. */
  let guests: Guest[] = [];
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
  function injected(address: string, possible: Fault[]): { fault?: Fault; wait: number } {
    deliveries.push({ address, faults: possible, guests });
    guests = [];
    const p = faults.get(address), wanted = p?.fault as Fault | undefined;
    if (!wanted || !possible.includes(wanted)) return { wait: 0 };
    used.add(address);
    return { fault: wanted, wait: wanted === 'delay-short' ? 1 : wanted === ANY_DELAY ? Number(p!.who) : Infinity };
  }
  /** The marker at this address that lets a parallel step go first, if that is what comes next. */
  function goesAhead(address: string): string | null {
    const list = markers.get(address);
    if (list?.[0]?.fault !== AHEAD) return null;
    return list.shift()!.who!;
  }
  const notUsed = (address: string, p: Pick<PlannedFault, 'fault' | 'who'>) => { unusedMarkers.push(`${address}=${word(p)}`); };
  const held = (wait: number) => (wait === 1 ? 'It will arrive just after the next message is handled.' : wait === Infinity ? null : `It will arrive after ${wait} more messages.`);

  // ---- A saga with an orchestrator ----

  function arrive(m: { step: Step; action: Action; lead: Lead }) {
    now = m.lead.clock;
    say({ from: m.lead.me, to: m.step.service, step: m.step.id, label: `Late ${name(m.step, m.action)}`, tone: 'warn', detail: `The delayed message arrives now. ${cap(m.lead.the)} has moved on and ignores any answer.` });
    handle(m.step, m.action);
  }

  /** Sends one message. Null when the orchestrator crashed and forgot where it was. */
  function send(lead: Lead, clock: { t: number }, s: Step, action: Action, attempt: number, replayed = false): Answer | 'timeout' | null {
    const { me, the } = lead;
    const address = addressOf(s.id, action, attempt);
    if (replayed) down.delete(`${s.id}:${action}`);
    const isDown = down.has(`${s.id}:${action}`);
    const { fault, wait } = injected(address, isDown ? [] : lead.faults.filter((f) => (f === 'reject' ? canReject(s, action) : f === 'outage' ? attempt === 1 : true)));
    const waiting = late;
    late = [];
    const to = s.service;
    const what = replayed ? `Replay ${name(s, action)}` : attempt === 1 ? name(s, action) : `${name(s, action)} (try ${attempt})`;
    const ask = (over: Partial<TraceEvent> = {}) => say({ from: replayed ? DEAD_LETTERS : me, to, step: s.id, label: what, ...(replayed ? { tone: 'good' as Tone } : {}), detail: replayed ? `Once ${to} is healthy again, the dead letter is sent again.` : attempt === 1 ? `${cap(the)} asks ${to} to ${action === 'do' ? 'run' : 'undo'} ${s.id}.` : `No answer came, so ${the} sends ${name(s, action)} again.`, ...over });
    const answer = (r: Answer) => say({ from: to, to: me, step: s.id, label: r === 'ok' ? 'Done' : 'Refused', tone: r === 'ok' ? 'plain' : 'warn', detail: r === 'ok' ? `${to} answers that ${name(s, action)} is done.` : `${to} answers no.` });
    let result: Answer | 'timeout' = 'timeout';
    const sent = clock.t;
    // Whoever replays a dead letter waits for as long as it takes.
    const waits = replayed ? Infinity : s.waits;
    let took = work(s, action);
    now = sent;
    /** An answer that comes after the orchestrator stopped waiting is no answer. */
    const hear = (r: Answer) => {
      now = sent + took;
      if (took <= waits) { answer(r); result = r; return; }
      say({ from: to, to: me, step: s.id, label: 'Answer too late', tone: 'bad', detail: `${to} needs ${took} seconds, but ${the} waits ${waits}. Nobody listens to this answer any more.` });
    };
    let gaveUp = false;
    const giveUp = () => {
      if (gaveUp) return;
      gaveUp = true;
      now = sent + (replayed ? took : s.waits);
      say({ from: me, to: me, step: s.id, label: 'No answer in time', tone: 'warn', detail: `${cap(the)} cannot tell whether the work was done or not.` });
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
      say({ from: to, to: me, step: s.id, label: 'Refused', tone: 'bad', fault, detail: `${to} says no for a business reason, such as no stock or a declined card. Nothing is committed on this try.${took > waits ? ` It took ${took} seconds and ${the} waited ${waits}, so nobody hears it.` : ''}` });
      if (took <= waits) result = 'no';
    } else if (fault === 'crash-before-commit') {
      size++;
      ask();
      say({ from: to, to, step: s.id, label: 'Crash before commit', tone: 'bad', fault, detail: `${to} crashes before it saves anything, and never answers.` });
    } else if (fault === 'delay-short' || fault === 'delay-long' || fault === ANY_DELAY) {
      ask({ lost: true, tone: 'bad', fault, detail: `The message is held up. ${held(wait) ?? 'It will arrive after the saga has ended.'}` });
      late.push({ step: s, action, wait, lead, address });
    } else {
      ask();
      // Told in the order of the clock: first the caller gives up, then the work is done.
      if (took > waits && (!fault || fault === 'duplicate')) giveUp();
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
          const late = took > waits;
          say({ from: to, to: me, step: s.id, label: 'Answer sent from the outbox', tone: late ? 'warn' : 'good', detail: `The answer was saved in the same commit as the change, so ${to} can send it again.${late ? ` It takes ${took} seconds and ${the} waited ${waits}, so nobody hears it.` : ''}` });
          if (!late) result = r;
        }
      } else hear(r);
    }
    if (result === 'timeout') giveUp();
    clock.t = now = sent + (result === 'timeout' && !replayed ? s.waits : took);
    for (const m of waiting) if (--m.wait === 0) arrive(m); else late.push(m);
    return result;
  }

  function* orchestrate(lead: Lead): Machine {
    const { me, the, steps } = lead;
    const needs = waitsFor(steps);
    const expired = (t: number) => saga.timeLimit !== null && me === ORCHESTRATOR && t >= saga.timeLimit;
    const outOfTime = (t: number, then: string) => { now = t; say({ from: me, to: me, label: 'Time limit reached', tone: 'warn', detail: `The saga may take ${saga.timeLimit} seconds. ${then}` }); };
    type Clock = { t: number };
    function* attempts(s: Step, action: Action, clock: Clock): Generator<string, Answer | 'timeout' | null, void> {
      const tries = 1 + (action === 'do' ? s.retries : s.undoRetries);
      for (let a = 1; a <= tries; a++) {
        if (a > 1) {
          clock.t += s.pause;
          if (action === 'do' && s.onTimeout !== 'wait' && expired(clock.t)) { outOfTime(clock.t, `${s.id} is not tried again.`); return 'timeout'; }
        }
        yield addressOf(s.id, action, a);
        const r = send(lead, clock, s, action, a);
        if (r !== 'timeout') return r;
      }
      return 'timeout';
    }
    const park = (s: Step, action: Action, t: number) => { now = t; say({ from: me, to: DEAD_LETTERS, step: s.id, label: name(s, action), tone: 'bad', detail: `No tries are left for ${name(s, action)}, so it goes to the dead-letter queue.` }); };
    /** Sends a dead letter again until it gets an answer. Each time can fail too. */
    function* replay(s: Step, action: Action, clock: Clock): Generator<string, Answer | null, void> {
      for (let a = 2 + (action === 'do' ? s.retries : s.undoRetries); ; a++) {
        yield addressOf(s.id, action, a);
        const r = send(lead, clock, s, action, a, true);
        if (r !== 'timeout') return r;
        park(s, action, clock.t);
      }
    }
    function* rollBack(list: Step[], why: string): Generator<string, Outcome | null, void> {
      const clock: Clock = { get t() { return lead.clock; }, set t(v) { lead.clock = v; } };
      now = clock.t;
      say({ from: me, to: me, label: 'Start undoing', tone: 'warn', detail: why });
      const dead: Step[] = [];
      for (const s of list) {
        if (!s.undo) { say({ from: me, to: me, step: s.id, label: `${s.id} cannot be undone`, tone: 'bad', detail: `${s.id} has no undo, so its change stays although the saga is being rolled back.` }); continue; }
        const r = yield* attempts(s, 'undo', clock);
        if (r === null) return null;
        if (r === 'timeout') { park(s, 'undo', clock.t); dead.push(s); }
      }
      if (saga.deadLetters === 'replay') { for (const s of dead) if ((yield* replay(s, 'undo', clock)) === null) return null; } else if (dead.length) return 'stuck';
      return 'rolled_back';
    }
    /** One step from its first message to its last answer. */
    function* forward(s: Step, clock: Clock): Generator<string, Answer | 'timeout' | 'parked' | null, void> {
      const r = yield* attempts(s, 'do', clock);
      if (r !== 'timeout' || s.onTimeout !== 'wait') return r;
      park(s, 'do', clock.t);
      return saga.deadLetters === 'leave' ? 'parked' : yield* replay(s, 'do', clock);
    }
    function* body(): Generator<Turn, Outcome | null, void> {
      interface Thread { i: number; clock: Clock; gen: Generator<string, Answer | 'timeout' | 'parked' | null, void>; address: string }
      const over = new Map<number, number>();
      const done: Step[] = [];
      let running: Thread[] = [];
      let why: string | null = null;
      let parked = false;
      const started = new Set<number>();
      for (;;) {
        // Start every step whose turn has come. After a failure nothing new begins.
        for (let i = 0; i < steps.length && why === null && !parked; i++) {
          if (started.has(i) || !needs[i]!.every((k) => over.has(k))) continue;
          const s = steps[i]!, t = Math.max(0, ...needs[i]!.map((k) => over.get(k)!));
          if (expired(t)) { outOfTime(t, `${cap(the)} does not start ${s.id}.`); why = `The time is up, so ${the} undoes the steps already done, newest first.`; break; }
          started.add(i);
          if (s.when && !s.when.test(state)) {
            now = t;
            say({ from: me, to: me, step: s.id, label: `${s.id} is skipped`, skipped: true, detail: `"${s.when.text}" is false at this moment, so ${the} leaves out ${s.id}.` });
            over.set(i, t);
            i = -1;
            continue;
          }
          const clock = { t }, gen = forward(s, clock);
          running.push({ i, clock, gen, address: gen.next().value as string });
          running.sort((a, b) => a.i - b.i);
        }
        if (!running.length) break;
        let turn = running[0]!;
        const { address } = turn;
        yield { address, ahead: running.slice(1).map((x) => steps[x.i]!.id) };
        const first = goesAhead(address);
        if (first !== null) {
          const other = running.slice(1).find((x) => steps[x.i]!.id === first);
          if (other) { starts.push(deliveries.length); turn = other; guests = []; } else notUsed(address, { fault: AHEAD, who: first });
        }
        const s = steps[turn.i]!, r = turn.gen.next();
        if (!r.done) { turn.address = r.value; continue; }
        lead.clock = Math.max(lead.clock, turn.clock.t);
        if (r.value === null) return null;
        running = running.filter((x) => x !== turn);
        over.set(turn.i, turn.clock.t);
        if (r.value === 'ok') done.unshift(s);
        else if (r.value === 'parked') parked = true;
        else if (r.value === 'no') why ??= `${s.id} was refused, so ${the} undoes the steps ${alone ? 'before it' : 'already done'}, newest first.`;
        else if (s.onTimeout === 'undo-too') { done.unshift(s); why ??= `${s.id} never answered. It may have been done, so ${the} undoes it too, then the steps ${alone ? 'before it' : 'already done'}.`; }
        else why ??= `${s.id} never answered. ${cap(the)} assumes it was not done and undoes only the steps ${alone ? 'before it' : 'already done'}.`;
      }
      if (parked) return 'stuck';
      if (why === null) return 'completed';
      const undo = rollBack(done, why);
      for (let r = undo.next(); ; r = undo.next()) {
        if (r.done) return r.value;
        yield { address: r.value, ahead: [] };
      }
    }
    const alone = steps.every((s) => !s.after);
    const result = yield* body();
    now = lead.clock;
    const outcome = result ?? 'stuck';
    finish(lead, outcome, {
      completed: 'Every step answered yes.', rolled_back: `${cap(the)} has finished undoing.`,
      stuck: result === null ? `${cap(the)} kept its progress only in memory, so after the crash nothing finishes the saga or undoes the steps already done.` : 'A message is left in the dead-letter queue and nobody handles it.',
    }[outcome]);
    return outcome;
  }

  function finish(lead: Lead, outcome: Outcome, detail: string) {
    const me = lead.style === 'choreography' && lead.me === ORCHESTRATOR ? CALLER : lead.me;
    say({ from: me, to: me, label: `${lead.title} ${{ completed: 'completed', rolled_back: 'rolled back', stuck: 'stuck' }[outcome]}`, tone: outcome === 'stuck' ? 'bad' : 'plain', detail });
  }

  // ---- A saga without one: each service reacts to the event before it ----

  function* choreograph(lead: Lead): Machine {
    /** Who started the saga and waits to hear how it ended. */
    const caller = lead.me === ORCHESTRATOR ? CALLER : lead.me;
    const timeLimit = lead.me === ORCHESTRATOR ? saga.timeLimit : null;
    /** again: a copy, a late arrival or a replay. It is handled as it is, with no new failure. */
    interface Message { i: number; action: Action; from: string; tries: number; at: number; again?: 'late' | 'replay'; wait?: number; address?: string }
    const { steps } = lead;
    const needs = waitsFor(steps);
    /** Without "after" each event has one listener, and there is only one order. */
    const branches = steps.some((s) => s.after);
    const queue: Message[] = [];
    let delayed: Message[] = [];
    const dead: Message[] = [];
    const counts = new Map<string, number>();
    const published = new Set<string>();
    let ended: Outcome | null = null;
    let endedAt: number | null = null;
    const end = (o: Outcome) => { ended = o; endedAt ??= now; };
    /** Undos the watchdog has asked for and not heard about. Null until it steps in. */
    let asked: Set<number> | null = null;
    let rounds = 0;

    const started = new Set<number>(), skipped = new Set<number>(), finished = new Set<number>();
    function post(i: number, action: Action, from: string) {
      const s = steps[i]!;
      if (action === 'do') {
        started.add(i);
        if (s.when && !s.when.test(state)) {
          skipped.add(i);
          say({ from: s.service, to: s.service, step: s.id, label: `${s.id} is skipped`, skipped: true, detail: `"${s.when.text}" is false at this moment, so ${s.service} leaves out ${s.id} and passes the event on.` });
          carryOn(i);
          return;
        }
        skipped.delete(i);
      }
      queue.push({ i, action, from, tries: 0, at: now });
    }
    /** Step i is over, so the steps that listen for it may begin. */
    function carryOn(i: number) {
      const from = steps[i]!.service;
      finished.add(i);
      if (steps.every((_, k) => finished.has(k)) && !needs.some((n) => n.includes(i))) {
        if (!asked) end('completed');
        say({ from, to: caller, step: steps[i]!.id, label: 'Completed', detail: asked ? 'The last step is done, but the caller has already given up on the saga.' : 'The last step is done, and the caller hears that the saga is complete.' });
        return;
      }
      needs.forEach((n, k) => { if (n.includes(i) && n.every((x) => finished.has(x))) post(k, 'do', from); });
    }
    function toldEnd(from: string) {
      end('rolled_back');
      say({ from, to: caller, label: 'Rolled back', tone: 'warn', detail: 'The last undo is done, and the caller hears that the saga was rolled back.' });
    }
    // With branches, news of a refusal travels both ways from service to service, and each one undoes its step once.
    const told = new Set<number>(), paths = new Set<string>(), open = new Set<number>();
    function spread(i: number) {
      const near = [...needs[i]!, ...needs.flatMap((n, k) => (n.includes(i) ? [k] : [])), ...(needs[i]!.length ? [] : needs.flatMap((n, k) => (n.length || k === i ? [] : [k])))];
      for (const k of near.sort((a, b) => b - a)) {
        const path = `${i}>${k}`, s = steps[k]!;
        if (!started.has(k) || (told.has(k) && !paths.has(path))) continue;
        told.add(k);
        paths.add(path);
        if (s.undo && !skipped.has(k)) { open.add(k); post(k, 'undo', steps[i]!.service); continue; }
        if (!skipped.has(k)) say({ from: s.service, to: s.service, step: s.id, label: `${s.id} cannot be undone`, tone: 'bad', detail: `${s.id} has no undo, so its change stays, and the event is passed on.` });
        spread(k);
      }
    }
    /** Nobody has heard how the saga ended, and the time is up. */
    function watchdog() {
      now = Math.max(now, timeLimit!);
      rounds++;
      asked ??= new Set(steps.flatMap((s, i) => (s.undo ? [i] : [])));
      say({ from: caller, to: caller, label: 'Time limit reached', tone: 'warn', detail: `The watchdog has waited ${timeLimit} seconds and does not know how the saga ended. It asks every service ${rounds > 1 ? 'that has not confirmed its undo ' : ''}to undo its step.` });
      queue.unshift(...[...asked].sort((a, b) => b - a).map((i): Message => ({ i, action: 'undo', from: caller, tries: 0, at: now })));
      if (!asked.size) end('rolled_back');
    }
    function undoBefore(i: number, from: string) {
      for (let k = i - 1; k >= 0; k--) {
        const s = steps[k]!;
        if (skipped.has(k)) continue;
        if (s.undo) { post(k, 'undo', from); return; }
        say({ from: s.service, to: s.service, step: s.id, label: `${s.id} cannot be undone`, tone: 'bad', detail: `${s.id} has no undo, so its change stays, and the event is passed on to the step before it.` });
      }
      toldEnd(from);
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
          say({ from: s.service, to: caller, label: 'Rolled back', tone: 'warn', detail: 'Every service has confirmed its undo.' });
          return;
        }
        if (r === 'no') return;
      }
      if (m.action === 'do' && r === 'ok') { carryOn(m.i); return; }
      if (!branches) { undoBefore(m.i, s.service); return; }
      told.add(m.i);
      open.delete(m.i);
      spread(m.i);
      if (!open.size && !ended) toldEnd(s.service);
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
      if (m.again || m.tries >= (m.action === 'do' ? s.retries : s.undoRetries)) park(m);
      else queue.unshift({ ...m, tries: m.tries + 1, at: m.at + s.waits + s.pause });
    };

    /** Counts a handled message, and lets the delayed ones in whose time has come. */
    const tick = () => {
      const due = delayed.filter((m) => m.wait !== undefined && --m.wait === 0);
      delayed = delayed.filter((m) => !due.includes(m));
      queue.unshift(...due.map((m): Message => ({ ...m, again: 'late', at: now })));
    };
    const key = (m: Message) => `${steps[m.i]!.id}${m.action === 'undo' ? '/undo' : ''}`;

    needs.forEach((n, i) => { if (!n.length) post(i, 'do', caller); });
    for (;;) {
      if (timeLimit !== null && !ended && !asked && queue.length && queue[0]!.at >= timeLimit) { now = queue[0]!.at; watchdog(); continue; }
      if (!queue.length) {
        if (saga.deadLetters === 'replay' && dead.length) { queue.push({ ...dead.shift()!, again: 'replay', at: now }); continue; }
        if (timeLimit !== null && !ended && rounds < 3) { watchdog(); continue; }
        if (!delayed.length) break;
        const m = delayed.shift()!;
        // It was to come after more messages than there are.
        if (m.address) used.delete(m.address);
        queue.push({ ...m, again: 'late', at: now });
        continue;
      }
      let m = queue[0]!;
      now = m.at;
      if (m.again === 'late') {
        queue.shift();
        say({ from: m.from, to: steps[m.i]!.service, step: steps[m.i]!.id, label: `Late ${name(steps[m.i]!, m.action)}`, tone: 'warn', detail: 'The delayed message arrives now.' });
        process(m);
        continue;
      }
      const number = (x: Message) => (counts.get(`${steps[x.i]!.id}:${x.action}`) ?? 0) + 1;
      const host = addressOf(steps[m.i]!.id, m.action, number(m));
      yield { address: host, ahead: branches ? [...new Set(queue.filter((x) => !x.again).map(key))].filter((x) => x !== key(m)) : [] };
      const first = goesAhead(host);
      if (first !== null) {
        const other = queue.find((x) => !x.again && key(x) === first && key(x) !== key(m));
        if (other) { starts.push(deliveries.length); m = other; guests = []; now = m.at; } else notUsed(host, { fault: AHEAD, who: first });
      }
      queue.splice(queue.indexOf(m), 1);
      const s = steps[m.i]!, to = s.service, what = name(s, m.action), n = number(m), replayed = m.again === 'replay';
      counts.set(`${s.id}:${m.action}`, n);
      const action = m.action, tries = m.tries;
      const { fault, wait } = injected(addressOf(s.id, action, n), lead.faults.filter((f) => (f === 'reject' ? canReject(s, action) : f === 'outage' ? tries === 0 && !replayed : f !== 'orchestrator-crash')));
      const event = (over: Partial<TraceEvent> = {}) => say({ from: replayed ? DEAD_LETTERS : m.from, to, step: s.id, label: replayed ? `Replay ${what}` : n === 1 ? what : `${what} (delivery ${n})`, ...(replayed ? { tone: 'good' as Tone } : {}), detail: replayed ? `Once ${to} is healthy again, the dead letter is delivered again.` : tries ? `${to} did not confirm the message, so the queue delivers it again.` : `${m.from === caller ? 'The caller starts the saga' : `An event from ${m.from} arrives`}, and ${to} reacts by ${action === 'do' ? 'running' : 'undoing'} ${s.id}.`, ...over });
      const later = delayed;
      delayed = [];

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
      } else if (fault === 'delay-short' || fault === 'delay-long' || fault === ANY_DELAY) {
        event({ lost: true, tone: 'bad', fault, detail: `The message is held up. ${held(wait) ?? 'It will arrive after every other message.'}` });
        if (wait === 1 && !queue.length) queue.push({ ...m, again: 'late' });
        else later.push({ ...m, ...(wait === Infinity ? {} : { wait: wait + 1 }), ...(fault === ANY_DELAY ? { address: addressOf(s.id, action, n) } : {}) });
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
          if (slow && !replayed && tries < (action === 'do' ? s.retries : s.undoRetries)) queue.push({ ...m, tries: tries + 1, at: m.at + s.waits });
          if (fault === 'duplicate') {
            say({ from: m.from, to, step: s.id, label: `${what} again`, tone: 'bad', fault, detail: 'The queue delivers the same message twice. At-least-once delivery allows this.' });
            process(m);
          }
        }
      }
      delayed = [...later, ...delayed];
      tick();
    }
    // Once the watchdog has had everything undone, a step left in the queue no longer matters.
    const left = asked && ended ? dead.filter((m) => m.action === 'undo') : dead;
    const outcome: Outcome = left.length ? 'stuck' : ended ?? 'stuck';
    now = endedAt ?? now;
    lead.clock = now;
    finish(lead, outcome, {
      completed: 'The caller was told that every step is done.', rolled_back: 'The caller was told that the saga was rolled back.',
      stuck: left.length ? 'A message is left in the dead-letter queue and nobody handles it.' : 'No message is left, and the caller was never told how the saga ended. Nothing in this design notices.',
    }[outcome]);
    return outcome;
  }

  // ---- The schedule ----

  watch();
  const leads: Lead[] = [
    { me: ORCHESTRATOR, the: 'the orchestrator', title: 'Saga', style: saga.style, steps: saga.steps, faults: saga.faults, clock: 0 },
    ...saga.others.map((o): Lead => (o.id === 'other'
      ? { me: OTHER_SAGA, the: 'the other saga', title: 'Other saga', style: o.style, steps: o.steps, faults: o.failures ? saga.faults : [], clock: 0 }
      : { me: o.id, the: o.name, title: o.name, style: o.style, steps: o.steps, faults: o.failures ? saga.faults : [], clock: 0 })),
  ];
  const parts = leads.map((lead, n) => ({
    lead, id: n ? saga.others[n - 1]!.id : 'saga', whole: n > 0 && saga.others[n - 1]!.turns === 'whole',
    machine: lead.style === 'choreography' ? choreograph(lead) : orchestrate(lead), turn: null as Turn | null, outcome: null as Outcome | null,
  }));
  type Part = (typeof parts)[number];
  const asGuest = (p: Part): Guest => ({ fault: p.whole ? OTHER_STARTS : OTHER_STEP, ...(p.id === 'other' ? {} : { who: p.id }) });
  const ready = (p: Part) => { const r = p.machine.next(); if (r.done) { p.outcome = r.value; p.turn = null; } else p.turn = r.value; };
  function begin(p: Part) {
    if (p.turn || p.outcome) return;
    now = 0;
    if (p !== parts[0]) say({ from: p.lead.me, to: p.lead.me, label: `${p.lead.title} starts`, tone: 'warn', detail: `${saga.others[parts.indexOf(p) - 1]!.name} starts now, while the first saga is ${parts[0]!.outcome ? 'over' : 'still part way through'}. It sees the data as it is at this moment.` });
    ready(p);
  }
  /** Sends the next message of one saga. */
  function advance(p: Part, sagas: Guest[]) {
    begin(p);
    if (!p.turn) return;
    guests = [...p.turn.ahead.map((who): Guest => ({ fault: AHEAD, who })), ...sagas];
    ready(p);
  }
  // The first saga that is not over leads. The ones after it run where the plan puts them, or after it.
  parts.forEach((p, n) => {
    begin(p);
    while (p.turn) {
      const { address } = p.turn;
      const list = markers.get(address) ?? [];
      while (list.length && list[0]!.fault !== AHEAD) {
        const m = list.shift()!;
        const other = parts.find((x, k) => k > n && !x.outcome && x.id === (m.who ?? 'other'));
        if (!other) { notUsed(address, m); continue; }
        starts.push(deliveries.length);
        do advance(other, []); while (m.fault === OTHER_STARTS && !other.outcome);
      }
      if (p.turn) advance(p, parts.slice(n + 1).filter((x) => !x.outcome).map(asGuest));
    }
  });
  for (const m of late) {
    // It was to come after more messages than there are.
    if (m.wait !== Infinity && m.address) { const f = faults.get(m.address); if (f?.fault === ANY_DELAY) used.delete(m.address); }
    arrive(m);
  }

  for (const p of parts) {
    state.set(`${p.id}.outcome`, p.outcome!);
    state.set(`${p.id}.seconds`, round(p.lead.clock));
  }
  for (const [address, list] of markers) for (const p of list) notUsed(address, p);
  return {
    outcome: parts[0]!.outcome!, state, deliveries, size, trace, moments, starts,
    unused: [...[...faults.keys()].filter((a) => !used.has(a)), ...unusedMarkers],
    broken: saga.rules.filter((r) => (r.always ? moments.has(r.id) : !r.holds(state))).map((r) => r.id),
  };
}

const round = (n: number) => Math.round(n * 1e6) / 1e6;
const cap = (s: string) => s[0]!.toUpperCase() + s.slice(1);
