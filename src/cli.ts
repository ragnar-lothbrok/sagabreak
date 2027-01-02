import { readFileSync } from 'node:fs';
import {
  count, describeCoverage, describeEnd, describePlan, explore, formatPlan, LIMITS, parsePlan, parseSaga,
  SagaError, simulate, suggestFixes, type Run,
} from './engine/index.ts';

const HELP = `sagabreak: breaks a saga in every way it can, within limits you set.

  sagabreak check <file> [options]              find failures that break a rule
  sagabreak replay <file> --plan <failures>     show one run, message by message

Options for check
  --max-faults <n>   most failures in one run (0 to ${LIMITS.maxFaults}, default from the file, else 3)
  --max-runs <n>     stop after this many runs (default from the file, else 60,000)
  --fixes            also suggest fixes and test each one
  --strict           exit with 3 if the run limit stopped the search early
  --json             print the result as JSON

A plan looks like "charge-card:do:1=lost-reply,charge-card:do:2=reject".
When the file has an "other" saga, "charge-card:do:1=other-starts" runs it just
before that message, and "=other-step" sends only its next message there. With a
list of sagas, add the id: "=other-step.ben". What is not placed runs after the
first saga is over. "book-band:do:1=ahead.order-food" lets a step that runs at the
same time go first. "charge-card:do:1=delay-any.3" arrives 3 messages later.
Use - as the file to read from standard input.

Exit codes: 0 no rule broke, 1 a rule broke, 2 bad file or options, 3 stopped early (--strict).
No rule broken is not proof. It covers your model, within the explored limits.
`;

function main(argv: string[]): number {
  const [command, ...rest] = argv;
  if (!command || command === 'help' || argv.includes('--help') || argv.includes('-h')) { console.log(HELP); return command ? 0 : 2; }
  if (command !== 'check' && command !== 'replay') throw new SagaError(`There is no command "${command}". Try "sagabreak help".`);

  const flags = new Set<string>();
  const values = new Map<string, string>();
  const files: string[] = [];
  const known = command === 'check' ? { flag: ['--fixes', '--strict', '--json'], value: ['--max-faults', '--max-runs'] } : { flag: ['--json'], value: ['--plan'] };
  for (let i = 0; i < rest.length; i++) {
    const [name, inline] = rest[i]!.startsWith('--') && rest[i]!.includes('=') ? [rest[i]!.slice(0, rest[i]!.indexOf('=')), rest[i]!.slice(rest[i]!.indexOf('=') + 1)] : [rest[i]!, undefined];
    if (known.flag.includes(name) && inline === undefined) flags.add(name);
    else if (known.value.includes(name)) {
      const v = inline ?? rest[++i];
      if (v === undefined) throw new SagaError(`${name} needs a value.`);
      values.set(name, v);
    } else if (name.startsWith('--')) throw new SagaError(`Unknown option ${rest[i]}.`);
    else files.push(name);
  }
  if (files.length !== 1) throw new SagaError('Give exactly one saga file.');
  const num = (name: string, min: number, max: number) => {
    const v = values.get(name);
    if (v === undefined) return undefined;
    if (!/^\d+$/.test(v) || Number(v) < min || Number(v) > max) throw new SagaError(`${name} must be a whole number from ${min} to ${max}.`);
    return Number(v);
  };
  let text: string;
  try { text = readFileSync(files[0] === '-' ? 0 : files[0]!, 'utf8'); } catch (e) { throw new SagaError(`Cannot read ${files[0]}: ${(e as Error).message}`); }
  const saga = parseSaga(text);

  if (command === 'replay') {
    const plan = parsePlan(values.get('--plan') ?? '');
    const run = simulate(saga, plan);
    const broken = run.broken;
    if (flags.has('--json')) console.log(JSON.stringify({ plan: formatPlan(plan), outcome: run.outcome, broken, unused: run.unused, state: Object.fromEntries(run.state), trace: run.trace }, null, 2));
    else {
      console.log(`${saga.name}: ${describePlan(plan, saga.style)}\n`);
      printTrace(run);
      if (run.unused.length) console.log(`\nThese failures never happened, because the message was not sent or could not fail that way: ${run.unused.join(', ')}`);
      for (const [id, m] of run.moments) console.log(`\n${id} first broke at line ${Math.min(m.event + 1, run.trace.length)}.`);
      console.log(broken.length ? `\nBroken rules: ${broken.map((b) => `${b} (${describeEnd(saga, run, b)})`).join('; ')}` : '\nAll rules hold in this run.');
    }
    return broken.length ? 1 : 0;
  }

  const limits = { maxFaults: num('--max-faults', 0, LIMITS.maxFaults) ?? saga.maxFaults, maxRuns: num('--max-runs', 1, LIMITS.maxRuns) ?? saga.maxRuns };
  const result = explore(saga, limits);
  const failed = result.rules.filter((r) => r.shortest);
  const fixes = new Map(flags.has('--fixes') ? failed.map((r) => [r.id, suggestFixes(saga, r.shortest!, r.id, limits)]) : []);
  if (flags.has('--json')) {
    console.log(JSON.stringify({
      name: saga.name, ok: !failed.length, coverage: describeCoverage(result), ...result,
      rules: result.rules.map((r) => ({ ...r, shortest: r.shortest && formatPlan(r.shortest), fixes: fixes.get(r.id)?.map((f) => ({ pattern: f.pattern, title: f.title, why: f.why, edits: f.edits, clears: f.clears, rulesStillBroken: f.after.rules.filter((x) => x.shortest).map((x) => x.id) })) })),
    }, null, 2));
  } else {
    console.log(`${saga.name}\n${describeCoverage(result)}\n`);
    for (const r of result.rules) {
      console.log(`${r.shortest ? 'BROKEN' : 'held  '}  ${r.id}: ${r.text}`);
      if (!r.shortest) continue;
      console.log(`        shortest: ${describePlan(r.shortest, saga.style)}`);
      console.log(`        ${saga.rules.find((x) => x.id === r.id)!.always ? 'at that moment' : 'ends with'}: ${describeEnd(saga, simulate(saga, r.shortest, false), r.id)}`);
      console.log(`        broke in ${count(r.broken, 'run')}. Replay: --plan "${formatPlan(r.shortest)}"`);
      for (const f of fixes.get(r.id) ?? []) console.log(`        fix (${f.pattern}): ${f.title}. ${f.clears ? 'This rule then held within the same limits.' : `This rule then breaks another way: ${describePlan(f.after.rules.find((x) => x.id === r.id)!.shortest!, saga.style)}.`}`);
    }
    console.log(failed.length ? `\n${count(failed.length, 'rule')} of ${result.rules.length} can break.` : '\nNo rule broke in these runs. That is not proof: it covers this model within these limits.');
  }
  return failed.length ? 1 : flags.has('--strict') && !result.complete ? 3 : 0;
}

function printTrace(run: Run) {
  run.trace.forEach((e, i) => {
    const who = e.from === e.to ? e.from : `${e.from} ${e.lost ? '--x' : '-->'} ${e.to}`;
    const time = e.seconds === undefined ? '' : `${`${e.seconds}s`.padStart(6)}  `;
    console.log(`${String(i + 1).padStart(3)}  ${time}${who.padEnd(32)} ${e.label}${e.fault ? `  [${e.fault}]` : ''}`);
  });
}

try { process.exitCode = main(process.argv.slice(2)); } catch (e) {
  if (!(e instanceof SagaError)) throw e;
  console.error(e.message);
  process.exitCode = 2;
}
