import order from '../../samples/order.yaml';
import orderFixed from '../../samples/order-fixed.yaml';
import travel from '../../samples/travel.yaml';
import travelFixed from '../../samples/travel-fixed.yaml';
import wallet from '../../samples/wallet.yaml';
import walletFixed from '../../samples/wallet-fixed.yaml';
import spend from '../../samples/spend.yaml';
import spendFixed from '../../samples/spend-fixed.yaml';
import trip from '../../samples/trip.yaml';
import tripFixed from '../../samples/trip-fixed.yaml';
import course from '../../samples/course.yaml';
import courseFixed from '../../samples/course-fixed.yaml';
import {
  addressOf, AHEAD, ANY_DELAY, count, describeCoverage, describeEnd, describeFault, describePlan, editText, EVENT_NAMES, explore, FAULT_NAMES,
  faultCount, isMarker, OTHER_STARTS, OTHER_STEP, parsePlan, parseSaga, SagaError, simulate, suggestFixes, type Exploration, type PlannedFault, type Run, type Saga,
} from '../engine/index.ts';
import circle from '../../samples/circle.yaml';
import circleFixed from '../../samples/circle-fixed.yaml';
import party from '../../samples/party.yaml';
import partyFixed from '../../samples/party-fixed.yaml';
import slow from '../../samples/slow.yaml';
import slowFixed from '../../samples/slow-fixed.yaml';
import { drawDiagram } from './diagram.ts';
import { readLink, writeLink } from './link.ts';
import { fileName, nameIn } from './save.ts';
import { drawTiles, half } from './tiles.ts';

const SAMPLES: Record<string, [string, string]> = {
  order: ['Ship an order', order], 'order-fixed': ['Ship an order, fixed', orderFixed],
  travel: ['Book a trip', travel], 'travel-fixed': ['Book a trip, fixed', travelFixed],
  wallet: ['Wallet transfer', wallet], 'wallet-fixed': ['Wallet transfer, fixed', walletFixed],
  spend: ['Two sagas, one balance', spend], 'spend-fixed': ['Two sagas, one balance, fixed', spendFixed],
  trip: ['Two sagas taking turns', trip], 'trip-fixed': ['Two sagas taking turns, fixed', tripFixed],
  course: ['No orchestrator, only events', course], 'course-fixed': ['No orchestrator, only events, fixed', courseFixed],
  slow: ['A slow bank, in seconds', slow], 'slow-fixed': ['A slow bank, in seconds, fixed', slowFixed],
  party: ['Steps at the same time', party], 'party-fixed': ['Steps at the same time, fixed', partyFixed],
  circle: ['Three sagas in a circle', circle], 'circle-fixed': ['Three sagas in a circle, fixed', circleFixed],
};
const FAULT_CHOICES = [1, 2, 3, 4, 5];
const RUN_CHOICES = [1000, 10_000, 60_000, 200_000];

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
function el<K extends keyof HTMLElementTagNameMap>(tag: K, props: Partial<HTMLElementTagNameMap[K]> = {}, ...kids: (Node | string)[]): HTMLElementTagNameMap[K] {
  const n = Object.assign(document.createElement(tag), props);
  n.append(...kids);
  return n;
}
const text = $<HTMLTextAreaElement>('text');
const sampleBox = $<HTMLSelectElement>('sample');
const maxFaults = $<HTMLSelectElement>('max-faults');
const maxRuns = $<HTMLSelectElement>('max-runs');

let saga: Saga;
let checked = '';
let result: Exploration;
let rule = '';
let plan: PlannedFault[] = [];
let run: Run;
let at = 0;
let show: (i: number) => void = () => {};
let showTiles: (i: number) => void = () => {};
let timer = 0;
let job = 0;

function setChoice(box: HTMLSelectElement, value: number, most: number) {
  const v = Math.min(value, most);
  if (![...box.options].some((o) => Number(o.value) === v)) box.append(new Option(v.toLocaleString('en-US'), String(v)));
  box.value = String(v);
}
function useFileLimits(source: string) {
  try {
    const s = parseSaga(source);
    setChoice(maxFaults, s.maxFaults, 6);
    setChoice(maxRuns, s.maxRuns, 200_000);
  } catch { /* the error is shown when the search runs */ }
}
const sampleName = () => Object.keys(SAMPLES).find((k) => SAMPLES[k]![1] === checked);
const limits = () => ({ maxFaults: Number(maxFaults.value), maxRuns: Number(maxRuns.value) });
const paint = () => new Promise((r) => setTimeout(r, 30));

function fail(message: string) {
  stop();
  job++;
  $('error').textContent = message;
  $('error').hidden = false;
  $('changed').hidden = true;
  $('coverage').textContent = 'Nothing explored yet. Fix the message next to your saga first.';
  $('rules').replaceChildren();
  $('compare').hidden = true;
  $('play').hidden = true;
}

async function find(want: { rule?: string; plan?: PlannedFault[] } = {}, before?: { title: string; result: Exploration }) {
  stop();
  const mine = ++job;
  $('error').hidden = true;
  $('coverage').textContent = 'Exploring…';
  $('fixes').replaceChildren();
  const button = $<HTMLButtonElement>('find');
  button.disabled = true;
  $('tool').setAttribute('aria-busy', 'true');
  await paint();
  try {
    if (mine !== job) return;
    saga = parseSaga(text.value);
    checked = text.value;
    result = explore(saga, limits());
  } catch (e) {
    if (!(e instanceof SagaError)) throw e;
    fail(e.message);
    return;
  } finally { button.disabled = false; $('tool').removeAttribute('aria-busy'); }
  sampleBox.value = sampleName() ?? '';
  $('play').hidden = false;
  $('changed').hidden = true;
  compare(before);
  const broken = result.rules.filter((r) => r.shortest);
  const first = result.rules.find((r) => r.id === want.rule) ?? broken.sort((a, b) => faultCount(a.shortest!) - faultCount(b.shortest!))[0];
  rule = first?.id ?? '';
  coverage();
  load(want.plan ?? first?.shortest ?? []);
}

function coverage() {
  const broken = result.rules.filter((r) => r.shortest).length;
  $('coverage').textContent = `${describeCoverage(result)} ${broken ? `${broken} of ${count(result.rules.length, 'rule')} can break.` : 'No rule broke in these runs, which is not proof.'}`;
}

function compare(before?: { title: string; result: Exploration }) {
  const box = $('compare');
  box.hidden = !before;
  if (!before) return;
  const list = el('ul');
  let worse = false;
  for (const r of result.rules) {
    const old = before.result.rules.find((x) => x.id === r.id)?.shortest ?? null;
    if (!old && !r.shortest) continue;
    let line: string;
    if (old && !r.shortest) line = 'broke before, held in every run now';
    else if (!old) { line = `held before, breaks now with ${describePlan(r.shortest!, saga.style)}`; worse = true; }
    else if (describePlan(old, saga.style) === describePlan(r.shortest!, saga.style)) line = 'no change, breaks the same way';
    else line = `still breaks, but the shortest way is now ${describePlan(r.shortest!, saga.style)}`;
    list.append(el('li', {}, el('strong', {}, r.id), `: ${line}`));
  }
  const n = (e: Exploration) => e.rules.filter((r) => r.shortest).length;
  box.className = worse ? 'worse' : '';
  box.replaceChildren(
    el('strong', {}, `Applied: ${before.title}`),
    el('p', {}, `Rules that can break: ${n(before.result)} before, ${n(result)} now.`), list,
  );
}

function drawRules() {
  $('rules').replaceChildren(...result.rules.map((r) => {
    const b = el('button', { disabled: !r.shortest, onclick: () => { stop(); rule = r.id; load(r.shortest!); $('play').scrollIntoView({ block: 'nearest' }); } },
      half(r.shortest && faultCount(r.shortest)),
      el('span', {}, el('span', { className: `tag ${r.shortest ? 'bad' : 'good'}` }, r.shortest ? 'Breaks' : 'Held'), ' ', el('strong', {}, r.id), ' ', el('code', {}, r.text)));
    if (r.shortest) {
      b.setAttribute('aria-pressed', String(r.id === rule));
      b.append(el('small', {}, `${faultCount(r.shortest) ? `${count(faultCount(r.shortest), 'failure')} ${faultCount(r.shortest) === 1 ? 'is' : 'are'} enough` : 'No failure is needed'}${r.shortest.length ? `: ${describePlan(r.shortest, saga.style).replace('no failure at all, and ', '')}` : ''}. Broke in ${count(r.broken, 'run')}.`));
    }
    return el('li', {}, b);
  }));
}

function load(next: PlannedFault[]) {
  plan = next;
  run = simulate(saga, plan);
  drawRules();
  drawPlan();
  const broken = run.broken;
  const v = $('verdict');
  v.className = `verdict ${broken.length ? 'bad' : 'good'}`;
  v.textContent = broken.length
    ? `In this run: ${broken.map((id) => `${id} is broken (${describeEnd(saga, run, id)}${run.moments.has(id) ? `, first at message ${Math.min(run.moments.get(id)!.event + 1, run.trace.length)}` : ''})`).join('. ')}.`
    : 'All rules hold in this run.';
  show = drawDiagram($('diagram'), saga, run, (i) => { stop(); go(i); });
  showTiles = drawTiles($('tiles'), saga, run, (i) => { stop(); go(i); });
  // Opens on the end of the run, where the tiles show what is left.
  go(run.trace.length - 1);
  history.replaceState(null, '', link());
  void fixes();
}

const link = () => {
  const s = sampleName();
  return writeLink({ ...(s ? { sample: s } : { text: checked }), ...limits(), rule, plan });
};

function drawPlan() {
  const box = $('plan');
  box.replaceChildren(el('span', {}, plan.some((p) => !isMarker(p)) ? 'Failures in this run:' : 'No failures in this run.'));
  if (saga.others.length && !plan.some((p) => p.fault === OTHER_STARTS || p.fault === OTHER_STEP)) box.append(el('span', { className: 'chip calm' }, saga.others.length > 1 ? 'the other sagas run after this one is over' : 'the other saga runs after this one is over'));
  plan.forEach((p, i) => {
    const address = addressOf(p.step, p.action, p.attempt);
    const never = run.unused.includes(isMarker(p) ? `${address}=${p.fault}${p.who ? `.${p.who}` : ''}` : address);
    const x = el('button', { title: 'Remove this failure', onclick: () => { stop(); load(plan.filter((_, k) => k !== i)); } }, '✕');
    x.setAttribute('aria-label', `Remove ${describeFault(p, saga.style)}`);
    box.append(el('span', { className: `chip${isMarker(p) ? ' calm' : ''}` }, describeFault(p, saga.style) + (never ? ' (never happened)' : ''), x));
  });
  const add = el('select', {}, new Option('Add a failure…', ''));
  add.setAttribute('aria-label', 'Add a failure to this run');
  for (const d of run.deliveries) {
    const taken = plan.some((p) => !isMarker(p) && addressOf(p.step, p.action, p.attempt) === d.address);
    const [step, action, attempt] = d.address.split(':') as [string, 'do' | 'undo', string];
    const group = el('optgroup', { label: `${action === 'undo' ? 'undo ' : ''}${step}${attempt === '1' ? '' : ` (${saga.style === 'choreography' ? 'delivery' : 'try'} ${attempt})`}` });
    if (!taken) for (const f of d.faults) {
      if (f === ANY_DELAY) for (const n of [2, 3, 4, 5]) group.append(new Option(`arrives after ${n} more messages`, `${d.address}=${f}.${n}`));
      else group.append(new Option((saga.style === 'choreography' && EVENT_NAMES[f]) || FAULT_NAMES[f], `${d.address}=${f}`));
    }
    for (const g of d.guests) {
      const who = g.who ?? 'the other saga';
      group.append(new Option(g.fault === AHEAD ? `${who} goes first` : g.fault === OTHER_STARTS ? `${who} runs just before this` : `${who} sends a message just before this`, `${d.address}=${g.fault}${g.who ? `.${g.who}` : ''}`));
    }
    if (group.children.length) add.append(group);
  }
  add.onchange = () => {
    const added = parsePlan(add.value)[0]!;
    stop();
    // A saga runs as a whole only once, so a new start point replaces the old one.
    load([...plan.filter((p) => added.fault !== OTHER_STARTS || p.fault !== OTHER_STARTS || p.who !== added.who), added]);
  };
  box.append(add);
}

function go(i: number) {
  at = Math.max(0, Math.min(i, run.trace.length - 1));
  const e = run.trace[at]!;
  $('position').textContent = `${at + 1} of ${run.trace.length}${e.seconds === undefined ? '' : `, at ${count(e.seconds, 'second')}`}`;
  $('now').replaceChildren(el('strong', {}, `${e.label}. `), e.detail);
  $<HTMLButtonElement>('first').disabled = $<HTMLButtonElement>('prev').disabled = at === 0;
  $<HTMLButtonElement>('last').disabled = $<HTMLButtonElement>('next').disabled = at === run.trace.length - 1;
  $('state').replaceChildren(...saga.services.map((s) => el('div', { className: 'svc' }, el('b', {}, s),
    ...[...saga.initial.keys()].filter((k) => k.startsWith(`${s}.`)).map((k) =>
      el('div', { className: e.changed.includes(k) ? 'changed' : '' }, el('span', {}, k.slice(s.length + 1)), el('span', {}, String(e.state[k])))))));
  show(at);
  showTiles(at);
}

function stop() {
  clearInterval(timer);
  timer = 0;
  $('toggle').textContent = 'Play';
}

async function fixes() {
  const box = $('fixes');
  const mine = ++job;
  const broken = run.broken;
  const target = broken.includes(rule) ? rule : broken[0];
  if (!target) { box.replaceChildren(); return; }
  box.replaceChildren(el('h3', {}, 'Likely fixes'), el('p', {}, 'Trying changes on this sequence…'));
  await paint();
  if (mine !== job) return;
  const found = suggestFixes(saga, plan, target, limits());
  box.replaceChildren(el('h3', {}, `Likely fixes for ${target}`), el('p', {}, found.length
    ? 'Each one was tried on this sequence and stops it from breaking the rule. Then the whole search was run again.'
    : `No single change or pair of changes known to this page stops this sequence. Check the rule itself, or the order of the steps.${saga.others.length ? ' When another saga is part of the failure, a condition (requires) on the step that reads the shared data can also help.' : ''}`));
  for (const f of found) {
    const mineAfter = f.after.rules.find((r) => r.id === target)!;
    const others = f.after.rules.filter((r) => r.shortest && r.id !== target).length;
    box.append(el('div', { className: 'fix' },
      el('p', {}, el('strong', {}, f.title), ' ', el('em', {}, `(${f.pattern})`)),
      el('p', {}, f.why),
      el('p', { className: 'result' }, `${f.clears ? `With this, ${target} held in all ${count(f.after.runs, 'run')}.` : `With this, ${target} still breaks another way: ${describePlan(mineAfter.shortest!, saga.style)}.`} ${others ? `${count(others, 'other rule')} can still break.` : 'No other rule breaks.'}`),
      el('button', {
        onclick: () => {
          const old = result;
          text.value = editText(checked, f.edits);
          void find({ rule: f.clears ? undefined : target }, { title: f.title, result: old });
          $('h-results').scrollIntoView({ block: 'start' });
        },
      }, 'Apply and run again')));
  }
}

sampleBox.append(new Option('your own', ''), ...Object.entries(SAMPLES).map(([k, [n]]) => new Option(n, k)));
for (const n of FAULT_CHOICES) maxFaults.append(new Option(String(n), String(n)));
for (const n of RUN_CHOICES) maxRuns.append(new Option(n.toLocaleString('en-US'), String(n)));
sampleBox.onchange = () => {
  const s = SAMPLES[sampleBox.value];
  if (!s) return;
  text.value = s[1];
  useFileLimits(s[1]);
  void find();
};
text.oninput = () => {
  if (!result || $('play').hidden) return;
  $('changed').hidden = text.value === checked;
  if (text.value === checked) { coverage(); void fixes(); return; }
  // A fix is worked out for the checked text, so applying it now would lose these edits.
  job++;
  $('fixes').replaceChildren();
  sampleBox.value = '';
  $('coverage').textContent = 'You changed the saga. Press "Find failures" to check it again. The results below are for the earlier version.';
};
$('find').onclick = () => void find();
$('changed').onclick = () => void find();
maxFaults.onchange = maxRuns.onchange = () => void find();
$('first').onclick = () => { stop(); go(0); };
$('prev').onclick = () => { stop(); go(at - 1); };
$('next').onclick = () => { stop(); go(at + 1); };
$('last').onclick = () => { stop(); go(run.trace.length - 1); };
$('toggle').onclick = () => {
  if (timer) { stop(); return; }
  if (at === run.trace.length - 1) go(0);
  $('toggle').textContent = 'Pause';
  timer = window.setInterval(() => { go(at + 1); if (at === run.trace.length - 1) stop(); }, 1100);
};
$('diagram').onkeydown = (e) => {
  const d = { ArrowRight: 1, ArrowLeft: -1 }[e.key];
  if (d) { e.preventDefault(); stop(); go(at + d); }
};
$('open').onclick = () => $('file').click();
$<HTMLInputElement>('file').onchange = async () => {
  const input = $<HTMLInputElement>('file'), file = input.files?.[0];
  // Empty it, so that choosing the same file again after an edit still counts as a change.
  if (!file) return;
  const wrong = file.size > 200_000 ? `${file.name} is ${count(Math.round(file.size / 1000), 'kB')} long. A saga file is at most 200 kB.` : '';
  const read = wrong ? '' : await file.text();
  input.value = '';
  if (wrong) { fail(wrong); return; }
  text.value = read;
  text.dispatchEvent(new Event('input'));
  void find();
};
$('save').onclick = () => {
  // The file is made in the browser from the text in the box. Nothing is sent anywhere.
  const url = URL.createObjectURL(new Blob([text.value], { type: 'text/yaml' }));
  const a = el('a', { href: url, download: fileName(nameIn(text.value)) });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
};
$('copy').onclick = async () => {
  const url = location.href.split('#')[0] + link();
  let done = 'Link copied';
  try { await navigator.clipboard.writeText(url); } catch { done = 'Copy the address bar'; }
  $('copy').textContent = done;
  setTimeout(() => { $('copy').textContent = 'Copy link to this run'; }, 2000);
};

function open() {
  try {
    const s = readLink(location.hash);
    if (s.sample && !SAMPLES[s.sample]) throw new SagaError(`This link names a sample that does not exist: "${s.sample}".`);
    text.value = s.text ?? SAMPLES[s.sample ?? 'order']![1];
    useFileLimits(text.value);
    if (s.maxFaults) setChoice(maxFaults, s.maxFaults, 6);
    if (s.maxRuns) setChoice(maxRuns, s.maxRuns, 200_000);
    void find({ rule: s.rule, plan: s.plan });
  } catch (e) {
    if (!(e instanceof SagaError)) throw e;
    text.value = order;
    fail(e.message);
  }
}
window.addEventListener('hashchange', open);
open();
