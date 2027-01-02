export type Value = number | string | boolean;
export type OnTimeout = 'assume-failed' | 'undo-too' | 'wait';
export type Outcome = 'completed' | 'rolled_back' | 'stuck';

export const FAULTS = [
  'reject', 'duplicate', 'lost-reply', 'crash-after-commit',
  'crash-before-commit', 'delay-short', 'delay-long', 'outage', 'orchestrator-crash',
] as const;
export type Fault = (typeof FAULTS)[number];
/** Not a failure: the other saga runs, from where it is to its end, just before this message. */
export const OTHER_STARTS = 'other-starts';
/** Not a failure: the other saga sends its next message just before this message. May be repeated. */
export const OTHER_STEP = 'other-step';
/** Who decides what happens next: one orchestrator, or each service on its own after an event. */
export type Style = 'orchestration' | 'choreography';
export type OnOrchestratorCrash = 'resume' | 'forget';

export interface Effect { key: string; op: '=' | '+=' | '-='; value: Value }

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
  requires: { text: string; test: (state: State) => boolean } | null;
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
  name: string;
  steps: Step[];
  /** whole: it runs in one gap of the first saga. step: the two sagas take turns, message by message. */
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
  /** A second saga that works on the same data. */
  other: OtherSaga | null;
  /** Seconds after which the saga gives up and is undone. Null for no limit. */
  timeLimit: number | null;
  /** True when the file says anything about time, so that reports show seconds. */
  timed: boolean;
  faults: Fault[];
  maxFaults: number;
  maxRuns: number;
}

/** One injected failure: which message, which attempt, what happened to it. */
export interface PlannedFault { step: string; action: 'do' | 'undo'; attempt: number; fault: Fault | typeof OTHER_STARTS | typeof OTHER_STEP }

export class SagaError extends Error {}
