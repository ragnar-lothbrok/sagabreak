export type Value = number | string | boolean;
export type OnTimeout = 'assume-failed' | 'undo-too' | 'wait';
export type Outcome = 'completed' | 'rolled_back' | 'stuck';

export const FAULTS = [
  'reject', 'duplicate', 'lost-reply', 'crash-after-commit',
  'crash-before-commit', 'delay-short', 'delay-long', 'outage', 'orchestrator-crash',
] as const;
export type Fault = (typeof FAULTS)[number];
/** Not a failure: marks the message just before which the other saga runs. */
export const OTHER_STARTS = 'other-starts';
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
  /** The service refuses the step when this is false. Null when there is no condition. */
  requires: { text: string; test: (state: State) => boolean } | null;
}

export type State = Map<string, Value>;

export interface Rule {
  id: string;
  text: string;
  /** Keys the rule reads, for explanations. */
  reads: string[];
  holds: (state: State) => boolean;
}

export interface Saga {
  name: string;
  services: string[];
  initial: State;
  steps: Step[];
  rules: Rule[];
  deadLetters: 'leave' | 'replay';
  onOrchestratorCrash: OnOrchestratorCrash;
  /** A second saga that works on the same data. It runs start to finish, without failures. */
  other: { name: string; steps: Step[] } | null;
  faults: Fault[];
  maxFaults: number;
  maxRuns: number;
}

/** One injected failure: which message, which attempt, what happened to it. */
export interface PlannedFault { step: string; action: 'do' | 'undo'; attempt: number; fault: Fault | typeof OTHER_STARTS }

export class SagaError extends Error {}
