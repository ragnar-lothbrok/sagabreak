export type Value = number | string | boolean;
export type OnTimeout = 'assume-failed' | 'undo-too' | 'wait';
export type Outcome = 'completed' | 'rolled_back' | 'stuck';

export const FAULTS = [
  'reject', 'duplicate', 'lost-reply', 'crash-after-commit',
  'crash-before-commit', 'delay-short', 'delay-long', 'outage',
] as const;
export type Fault = (typeof FAULTS)[number];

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
  faults: Fault[];
  maxFaults: number;
  maxRuns: number;
}

/** One injected failure: which message, which attempt, what happened to it. */
export interface PlannedFault { step: string; action: 'do' | 'undo'; attempt: number; fault: Fault }

export class SagaError extends Error {}
