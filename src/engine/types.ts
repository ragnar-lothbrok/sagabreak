export type Value = number | string | boolean;
export type OnTimeout = 'assume-failed' | 'undo-too' | 'wait';
export type Outcome = 'completed' | 'rolled_back' | 'stuck';

export const FAULTS = [
  'reject', 'duplicate', 'lost-reply', 'crash-after-commit',
  'crash-before-commit', 'delay-short', 'delay-long', 'outage', 'orchestrator-crash',
] as const;
/** Only tried when the file asks for it: the message arrives after any number of later ones. */
export const ANY_DELAY = 'delay-any';
export type Fault = (typeof FAULTS)[number] | typeof ANY_DELAY;
/** Not a failure: the other saga runs, from where it is to its end, just before this message. */
export const OTHER_STARTS = 'other-starts';
/** Not a failure: the other saga sends its next message just before this message. May be repeated. */
export const OTHER_STEP = 'other-step';
/** Not a failure: a step that runs at the same time sends its next message just before this message. */
export const AHEAD = 'ahead';
/** Who decides what happens next: one orchestrator, or each service on its own after an event. */
export type Style = 'orchestration' | 'choreography';
export type OnOrchestratorCrash = 'resume' | 'forget';

export interface Effect { key: string; op: '=' | '+=' | '-='; value: Value }

export interface Condition { text: string; test: (state: State) => boolean }

export interface Step {
  id: string;
  service: string;
  effects: Effect[];
  /** null when the step cannot be undone. */
  undo: Effect[] | null;
  idempotent: boolean;
  undoIdempotent: boolean;
  retries: number;
  undoRetries: number;
  canFail: boolean;
  outbox: boolean;
  onTimeout: OnTimeout;
  /** Seconds the service needs for the work. */
  takes: number;
  /** Seconds without an answer before a try is given up. In a choreography: before the queue delivers again. */
  waits: number;
  /** Seconds between two tries. */
  pause: number;
  /** Extra seconds for an answer that goes through the outbox after a crash. */
  outboxTakes: number;
  /** The service refuses the step when this is false. Null when there is no condition. */
  requires: Condition | null;
  /** The steps that must be over first. Null for "the one before it". */
  after: string[] | null;
  /** The step is left out when this is false as its turn comes. */
  when: Condition | null;
}

export type State = Map<string, Value>;

export interface Rule {
  id: string;
  text: string;
  /** Keys the rule reads, for explanations. */
  reads: string[];
  /** Checked after every commit as well, not only at the end. */
  always: boolean;
  holds: (state: State) => boolean;
}

export interface OtherSaga {
  /** Used in rules, as in "ben.outcome", and in plans. It is "other" when there is only one. */
  id: string;
  style: Style;
  /** True when it has the same steps as the first saga. */
  copy: boolean;
  name: string;
  steps: Step[];
  /** whole: it runs in one gap of a saga before it in the list. step: the sagas take turns, message by message. */
  turns: 'whole' | 'step';
  /** Whether failures are injected into its messages too. */
  failures: boolean;
}

export interface Saga {
  name: string;
  style: Style;
  services: string[];
  initial: State;
  steps: Step[];
  rules: Rule[];
  deadLetters: 'leave' | 'replay';
  onOrchestratorCrash: OnOrchestratorCrash;
  /** Other sagas that work on the same data. */
  others: OtherSaga[];
  /** Seconds after which the saga gives up and is undone. Null for no limit. */
  timeLimit: number | null;
  /** True when the file says anything about time, so that reports show seconds. */
  timed: boolean;
  faults: Fault[];
  maxFaults: number;
  maxRuns: number;
}

/** One injected failure: which message, which attempt, what happened to it. */
export interface PlannedFault { step: string; action: 'do' | 'undo'; attempt: number; fault: Fault | typeof OTHER_STARTS | typeof OTHER_STEP | typeof AHEAD;
  /** Which saga or step goes first. For a delay of any length: how many messages later. */
  who?: string }

export class SagaError extends Error {}
