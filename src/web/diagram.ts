import { CALLER, DEAD_LETTERS, ORCHESTRATOR, OTHER_SAGA, type Run, type Saga } from '../engine/index.ts';

const NS = 'http://www.w3.org/2000/svg';
const LANE = 170, EDGE = 112, ROW = 40;

function svg(tag: string, attrs: Record<string, string | number>, text?: string): SVGElement {
  const el = document.createElementNS(NS, tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v));
  if (text !== undefined) el.textContent = text;
  return el;
}
const cut = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

export function drawDiagram(host: HTMLElement, saga: Saga, run: Run, pick: (i: number) => void): (i: number) => void {
  const lanes = [saga.style === 'choreography' ? CALLER : ORCHESTRATOR, ...saga.services];
  if (run.trace.some((e) => e.to === DEAD_LETTERS || e.from === DEAD_LETTERS)) lanes.push(DEAD_LETTERS);
  for (const o of saga.others) lanes.push(o.id === 'other' ? OTHER_SAGA : o.id);
  const x = (name: string) => EDGE + lanes.indexOf(name) * LANE;
  const width = EDGE * 2 + (lanes.length - 1) * LANE;
  const height = run.trace.length * ROW + 10;
  const heads = svg('svg', { viewBox: `0 0 ${width} 32`, class: 'heads', 'aria-hidden': 'true' });
  const body = svg('svg', { viewBox: `0 0 ${width} ${height}`, 'aria-hidden': 'true' });
  // Many services: keep the text readable and let the box scroll.
  for (const s of [heads, body]) s.style.minWidth = `${Math.round(width * 0.8)}px`;
  for (const l of lanes) {
    heads.append(svg('text', { x: x(l), y: 21 }, cut(l, 22)));
    body.append(svg('line', { x1: x(l), x2: x(l), y1: 0, y2: height, class: 'life' }));
  }
  const rows = run.trace.map((e, i) => {
    const top = i * ROW + 4, y = top + 27;
    const g = svg('g', { class: `ev ${e.tone}` });
    g.append(svg('rect', { x: 0, y: top, width, height: ROW, class: 'hit' }));
    if (e.from === e.to) {
      const label = cut(e.label, 34);
      const w = Math.min(label.length * 6.6 + 18, EDGE * 2 - 6);
      g.append(svg('rect', { x: x(e.from) - w / 2, y: top + 8, width: w, height: 25, rx: 5, class: 'box' }), svg('text', { x: x(e.from), y: top + 25 }, label));
    } else {
      const a = x(e.from), z = x(e.to), dir = Math.sign(z - a);
      const stop = e.lost ? a + (z - a) * 0.72 : z - dir * 2;
      g.append(svg('line', { x1: a, x2: stop - (e.lost ? 0 : dir * 6), y1: y, y2: y }));
      g.append(e.lost
        ? svg('path', { d: `M${stop - 6} ${y - 6}l12 12m0 -12l-12 12` })
        : svg('path', { d: `M${stop} ${y}l${-dir * 9} -5v10z`, class: 'tip' }));
      // Beside the first lane it crosses, so long arrows do not put text on a lifeline.
      g.append(svg('text', { x: a + dir * LANE / 2, y: y - 7 }, cut(e.label, 27)));
    }
    g.addEventListener('click', () => pick(i));
    body.append(g);
    return g;
  });
  host.replaceChildren(heads, body);
  host.scrollTop = 0;

  return (now) => {
    rows.forEach((g, i) => { g.classList.toggle('later', i > now); g.classList.toggle('current', i === now); });
    const e = run.trace[now]!;
    const scale = body.getBoundingClientRect().width / width;
    const head = heads.getBoundingClientRect().height;
    const top = now * ROW * scale, view = host.clientHeight - head;
    if (top < host.scrollTop || top + ROW * scale * 2 > host.scrollTop + view) host.scrollTop = Math.max(0, top - view / 2);
    if (host.scrollWidth > host.clientWidth) host.scrollLeft = Math.max(0, ((x(e.from) + x(e.to)) / 2) * scale - host.clientWidth / 2);
  };
}
