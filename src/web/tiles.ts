import { EVENT_NAMES, FAULT_NAMES, type Run, type Saga, type Step } from '../engine/index.ts';

const NS = 'http://www.w3.org/2000/svg';
const SPOTS: [number, number][][] = [
  [], [[30, 30]], [[16, 16], [44, 44]], [[16, 16], [30, 30], [44, 44]], [[16, 16], [44, 16], [16, 44], [44, 44]],
  [[16, 16], [44, 16], [30, 30], [16, 44], [44, 44]], [[16, 14], [16, 30], [16, 46], [44, 14], [44, 30], [44, 46]],
];
function svg(tag: string, attrs: Record<string, string | number>, ...kids: (SVGElement | string)[]): SVGElement {
  const el = document.createElementNS(NS, tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v));
  el.append(...kids);
  return el;
}
/** One half of a domino. More than six is written as a number. */
const pips = (n: number, top = 0) => svg('g', { class: 'pips', transform: `translate(0 ${top})` },
  ...(n < SPOTS.length ? SPOTS[n]!.map(([cx, cy]) => svg('circle', { cx, cy, r: 5.5 })) : [svg('text', { x: 30, y: 39 }, String(n))]));

/** For the list of rules: the fewest failures that break it, or a tick. */
export const half = (failures: number | null) => svg('svg', { viewBox: '-1 -1 62 62', class: failures === null ? 'held' : '', 'aria-hidden': 'true' },
  svg('rect', { class: 'face', width: 60, height: 60, rx: 5 }),
  failures === null ? svg('path', { class: 'tick', d: 'M15 31l11 11l20 -24' }) : pips(failures));

export interface TileState { done: number; undone: number; look: 'waiting' | 'skipped' | 'tried' | 'done' | 'back' | 'under'; word: string; failure: string }

/** What one step has been through, up to and including event `now`. */
export function tileState(run: Run, step: string, now: number, style: Saga['style'] = 'orchestration'): TileState {
  const past = run.trace.slice(0, now + 1).filter((e) => e.step === step);
  const done = past.filter((e) => e.commit === 'do').length, undone = past.filter((e) => e.commit === 'undo').length;
  const names = past.flatMap((e) => (e.fault ? [(style === 'choreography' && EVENT_NAMES[e.fault]) || FAULT_NAMES[e.fault]] : []));
  const left = done - undone;
  const look = left > 0 ? 'done' : left < 0 ? 'under' : undone ? 'back' : past.some((e) => e.skipped) ? 'skipped' : past.length ? 'tried' : 'waiting';
  const times = (n: number) => (n === 1 ? 'once' : n === 2 ? 'twice' : `${n} times`);
  const word = look === 'waiting' ? 'not started' : look === 'skipped' ? 'skipped' : look === 'tried' ? 'nothing saved'
    : done === 1 && !undone ? 'done' : done === 1 && undone === 1 ? 'undone'
    : !undone ? `done ${times(done)}` : !done ? `undone ${times(undone)}, never done` : `done ${times(done)}, undone ${times(undone)}`;
  return { done, undone, look, word, failure: [...new Set(names)].join(', ') };
}

const OUTCOMES = { completed: 'completed', rolled_back: 'rolled back', stuck: 'stuck' };

/** Draws the run of tiles and returns a function that shows them as they are at event `now`. */
export function drawTiles(host: HTMLElement, saga: Saga, run: Run, pick: (i: number) => void): (now: number) => void {
  let at = 0;
  const lane = (name: string, steps: Step[], style: Saga['style'], main = false) => {
    const how = document.createElement('b'), head = document.createElement('h3'), list = document.createElement('ol'), box = document.createElement('div');
    head.append(`${name}: `, how);
    list.className = 'tiles';
    box.className = 'lane';
    box.append(...(main ? [head] : [Object.assign(document.createElement('h3'), { textContent: `At the same time: ${name}` })]), list);
    const draw = steps.map((s) => {
      const li = document.createElement('li'), b = document.createElement('button');
      b.onclick = () => {
        const hits = run.trace.flatMap((e, i) => (e.step === s.id ? [i] : []));
        const next = hits.find((i) => i > at) ?? hits[0];
        if (next !== undefined) pick(next);
      };
      li.append(b);
      list.append(li);
      const spot = document.createElement('span'), word = document.createElement('small'), failure = document.createElement('small');
      spot.className = 'spot';
      word.className = 'word';
      // The same drawing is kept, so that the tile moves when its state changes.
      const faces = svg('g', {});
      spot.append(svg('svg', { viewBox: '0 0 60 120', 'aria-hidden': 'true' }, svg('rect', { class: 'face', width: 60, height: 120, rx: 6 }), svg('path', { class: 'bar', d: 'M8 60h44' }), svg('circle', { class: 'pin', cx: 30, cy: 60, r: 3.5 }), faces));
      b.append(spot, Object.assign(document.createElement('strong'), { textContent: s.id }), Object.assign(document.createElement('small'), { textContent: steps.some((x) => x.after) && s.after ? `${s.service}, ${s.after.length ? `after ${s.after.join(' and ')}` : 'at the start'}` : s.service }), word, failure);
      return (now: number) => {
        const t = tileState(run, s.id, now, style), here = run.trace[now]!.step === s.id;
        b.className = [t.look, t.failure && 'hit', t.done - t.undone > 1 && 'twice', here && 'here'].filter(Boolean).join(' ');
        word.textContent = t.word;
        failure.textContent = t.failure;
        failure.hidden = !t.failure;
        faces.replaceChildren(pips(t.done), pips(t.undone, 60));
        if (here && list.scrollWidth > list.clientWidth) list.scrollLeft = li.offsetLeft - list.offsetLeft - list.clientWidth / 2 + li.offsetWidth / 2;
      };
    });
    host.append(box);
    return (now: number) => {
      how.textContent = now === run.trace.length - 1 ? OUTCOMES[run.outcome] : 'running';
      draw.forEach((d) => d(now));
    };
  };
  host.replaceChildren();
  const lanes = [lane(saga.name, saga.steps, saga.style, true), ...saga.others.map((o) => lane(o.name, o.steps, o.style))];
  return (now) => { at = now; lanes.forEach((l) => l(now)); };
}
