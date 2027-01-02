// Draws each diagram once and writes it twice: name.drawio to edit, name.svg to show.
// Run with: node docs/diagrams/make.mjs
import { writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

// Another folder can be given, which the tests use to compare.
const folder = process.argv[2] ? pathToFileURL(`${process.argv[2]}/`) : import.meta.url;

const COLOURS = {
  blue: ['#dfe6f7', '#1c469f'], green: ['#d9ebdf', '#175c3e'], yellow: ['#ffe79f', '#744b00'],
  red: ['#f8dcd5', '#ad2415'], grey: ['#eceee9', '#14171b'],
};
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

function diagram(title, w, h, draw) {
  const cells = [], svg = [], boxes = {};
  let n = 2;
  const cell = (attrs, geometry) => cells.push(`<mxCell id="${n++}" parent="1" ${attrs}>${geometry}</mxCell>`);
  const geo = (x, y, bw, bh) => `<mxGeometry x="${x}" y="${y}" width="${bw}" height="${bh}" as="geometry"/>`;
  const lines = (x, y, list, { anchor = 'middle', size = 13, bold = true, fill = '#14171b' } = {}) => {
    const top = y - ((list.length - 1) * (size + 4)) / 2 + size / 3;
    list.forEach((t, i) => svg.push(`<text x="${x}" y="${top + i * (size + 4)}" text-anchor="${anchor}" font-size="${size}" fill="${fill}"${bold && i === 0 ? ' font-weight="600"' : ''}>${esc(t)}</text>`));
  };
  const api = {
    group(x, y, bw, bh, label) {
      cell(`value="${esc(label)}" vertex="1" style="rounded=1;arcSize=3;html=1;fillColor=#f7f8f5;strokeColor=#6c7478;dashed=1;verticalAlign=top;align=left;spacingLeft=10;spacingTop=4;fontStyle=1;fontColor=#474e53;fontSize=13;"`, geo(x, y, bw, bh));
      svg.push(`<rect x="${x}" y="${y}" width="${bw}" height="${bh}" rx="10" fill="#f7f8f5" stroke="#6c7478" stroke-dasharray="5 4"/>`);
      lines(x + 12, y + 17, [label], { anchor: 'start', fill: '#474e53' });
    },
    box(id, x, y, bw, bh, colour, ...text) {
      const [fill, stroke] = COLOURS[colour];
      boxes[id] = { x, y, w: bw, h: bh, cell: n };
      const label = text.map((t, i) => (i ? esc(t) : `<b>${esc(t)}</b>`)).join('<br>');
      cell(`value="${esc(label)}" vertex="1" style="rounded=1;arcSize=10;whiteSpace=wrap;html=1;fontSize=12;fontColor=#14171b;fillColor=${fill};strokeColor=${stroke};"`, geo(x, y, bw, bh));
      svg.push(`<rect x="${x}" y="${y}" width="${bw}" height="${bh}" rx="7" fill="${fill}" stroke="${stroke}"/>`);
      lines(x + bw / 2, y + bh / 2, text, { size: 12.5 });
    },
    text(x, y, t, opts = {}) {
      const anchor = opts.anchor ?? 'start', width = Math.ceil(t.length * 7.2) + 10;
      const left = anchor === 'middle' ? x - width / 2 : x;
      cell(`value="${esc(t)}" vertex="1" style="text;html=1;align=${anchor === 'middle' ? 'center' : 'left'};verticalAlign=middle;fontSize=${opts.size ?? 12};fontColor=${opts.fill ?? '#14171b'};fontStyle=${opts.bold ? 1 : 0};"`, geo(left, y - 10, width, 20));
      lines(x, y, [t], { anchor, size: opts.size ?? 12, bold: !!opts.bold, fill: opts.fill });
    },
    /** from and to are "box.side", side being l, r, t or b, with an optional shift along that side. */
    link(from, to, label = '', { dashed = false, bad = false, both = false, via = [], at } = {}) {
      const end = (s) => {
        const [id, side, shift = 0] = s.split(/[.:]/);
        const b = boxes[id], d = Number(shift);
        const p = { l: [b.x, b.y + b.h / 2 + d], r: [b.x + b.w, b.y + b.h / 2 + d], t: [b.x + b.w / 2 + d, b.y], b: [b.x + b.w / 2 + d, b.y + b.h] }[side];
        return { p, cell: b.cell, fx: (p[0] - b.x) / b.w, fy: (p[1] - b.y) / b.h };
      };
      const a = end(from), z = end(to), pts = [a.p, ...via, z.p], colour = bad ? '#ad2415' : '#14171b';
      cell(`value="${esc(label)}" edge="1" source="${a.cell}" target="${z.cell}" style="html=1;rounded=0;endArrow=${bad ? 'cross' : 'block'};endFill=1;${both ? 'startArrow=block;startFill=1;' : ''}strokeColor=${colour};fontColor=${colour};fontSize=11;labelBackgroundColor=#ffffff;${dashed ? 'dashed=1;' : ''}exitX=${a.fx};exitY=${a.fy};entryX=${z.fx};entryY=${z.fy};exitDx=0;exitDy=0;entryDx=0;entryDy=0;"`,
        `<mxGeometry relative="1" as="geometry">${via.length ? `<Array as="points">${via.map(([x, y]) => `<mxPoint x="${x}" y="${y}"/>`).join('')}</Array>` : ''}</mxGeometry>`);
      svg.push(`<polyline points="${pts.map((p) => p.join(',')).join(' ')}" fill="none" stroke="${colour}" stroke-width="1.4"${dashed ? ' stroke-dasharray="5 4"' : ''} marker-end="url(#${bad ? 'cross' : 'arrow'})"${both ? ' marker-start="url(#arrow)"' : ''}/>`);
      if (!label) return;
      const k = Math.floor((pts.length - 1) / 2), [x, y] = at ?? [(pts[k][0] + pts[k + 1][0]) / 2, (pts[k][1] + pts[k + 1][1]) / 2];
      const width = label.length * 5.4 + 6;
      svg.push(`<rect x="${x - width / 2}" y="${y - 9}" width="${width}" height="18" fill="#ffffff" opacity="0.92"/>`);
      lines(x, y, [label], { size: 11, bold: false, fill: colour });
    },
  };
  draw(api);
  return {
    drawio: `<mxfile><diagram name="${esc(title)}"><mxGraphModel grid="1" gridSize="10" page="1" pageWidth="${w}" pageHeight="${h}"><root><mxCell id="0"/><mxCell id="1" parent="0"/>\n${cells.join('\n')}\n</root></mxGraphModel></diagram></mxfile>\n`,
    svg: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}" width="${w}" height="${h}" font-family="Helvetica, Arial, sans-serif" role="img"><title>${esc(title)}</title>
<defs><marker id="arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="8" markerHeight="8" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" fill="#14171b"/></marker><marker id="cross" viewBox="0 0 10 10" refX="5" refY="5" markerWidth="10" markerHeight="10" orient="auto"><path d="M1 1L9 9M9 1L1 9" stroke="#ad2415" stroke-width="2"/></marker></defs>
<rect width="${w}" height="${h}" fill="#ffffff"/>\n${svg.join('\n')}\n</svg>\n`,
  };
}

const all = {
  architecture: diagram('Parts of sagabreak', 1060, 560, (d) => {
    d.group(20, 20, 230, 520, 'This repository');
    d.box('samples', 45, 60, 180, 60, 'grey', 'Sample sagas', 'samples/');
    d.box('source', 45, 160, 180, 60, 'grey', 'Engine, page, command line', 'src/');
    d.box('docs', 45, 260, 180, 60, 'grey', 'Docs pages', 'docs/');
    d.box('build', 45, 360, 180, 60, 'yellow', 'Build script', 'build.mjs');
    d.box('ci', 45, 460, 180, 60, 'yellow', 'GitHub Actions', 'check, test, publish');
    d.link('samples.b', 'source.t', 'built into the page');
    d.link('docs.b', 'build.t');
    d.link('source.r', 'build.r', '', { via: [[238, 190], [238, 390]] });
    d.link('build.b', 'ci.t');
    d.box('pages', 300, 460, 170, 60, 'grey', 'GitHub Pages', 'static files only');
    d.link('ci.r', 'pages.l');
    d.group(510, 20, 530, 290, 'Your browser: nothing you type leaves it');
    d.box('page', 540, 135, 170, 70, 'blue', 'Page', 'src/web/');
    d.box('engineweb', 840, 135, 170, 70, 'green', 'Engine', 'src/engine/');
    d.box('hash', 540, 235, 170, 55, 'grey', 'Address bar', 'the part after #');
    d.box('save', 540, 50, 170, 55, 'grey', 'Saved YAML file');
    d.link('page.r:-14', 'engineweb.l:-14', 'saga, limits');
    d.link('engineweb.l:14', 'page.r:14', 'results, runs, fixes');
    d.link('page.t', 'save.b', 'Save as file');
    d.link('page.b', 'hash.t', '', { both: true });
    d.link('pages.t', 'page.l', 'page, downloaded once', { via: [[385, 170]], at: [420, 300] });
    d.group(510, 340, 530, 200, 'Your terminal or build');
    d.box('file', 540, 380, 170, 55, 'grey', 'Saga file', 'YAML or JSON');
    d.box('cli', 540, 465, 170, 55, 'blue', 'Command line', 'src/cli.ts');
    d.box('enginenode', 840, 380, 170, 55, 'green', 'Engine', 'the same code');
    d.box('report', 840, 465, 170, 55, 'grey', 'Report and exit code', 'text or JSON');
    d.link('file.b', 'cli.t');
    d.link('cli.r:-12', 'enginenode.l', '', { both: true, via: [[775, 480.5], [775, 407.5]] });
    d.link('cli.r:8', 'report.l:8');
  }),
  'how-it-works': diagram('From a saga file to a tested fix', 1060, 300, (d) => {
    d.box('write', 20, 90, 170, 80, 'grey', '1. Describe', 'services, steps, undo,', 'rules in a YAML file');
    d.box('run', 235, 90, 170, 80, 'blue', '2. Run it', 'no failure, then 1,', 'then 2, up to the limit');
    d.box('rule', 450, 90, 170, 80, 'yellow', '3. Check the rules', 'at the end, or after', 'every commit');
    d.box('short', 665, 90, 170, 80, 'red', '4. Show the shortest', 'fewest failures that', 'break each rule');
    d.box('fix', 880, 90, 160, 80, 'green', '5. Test fixes', 'search again with', 'each change');
    d.link('write.r', 'run.l'); d.link('run.r', 'rule.l'); d.link('rule.r', 'short.l', ''); d.link('short.r', 'fix.l');
    d.link('fix.b', 'write.b', 'apply the fix and run again', { via: [[960, 220], [105, 220]] });
    d.link('rule.t', 'run.t', 'next combination', { via: [[535, 50], [320, 50]] });
    d.text(530, 268, 'Every result says how many runs were tried. "No rule broke" is not proof.', { anchor: 'middle', fill: '#474e53' });
  }),
  'two-styles': diagram('The same saga, orchestrated and choreographed', 1060, 500, (d) => {
    d.group(20, 20, 500, 460, 'style: orchestration');
    d.box('orch', 185, 65, 170, 60, 'blue', 'Orchestrator', 'asks, waits, decides');
    d.box('o1', 45, 230, 130, 60, 'green', 'Stock');
    d.box('o2', 205, 230, 130, 60, 'green', 'Payments');
    d.box('o3', 365, 230, 130, 60, 'green', 'Shipping');
    d.link('orch.l', 'o1.t', '1. reserve', { both: true, via: [[110, 95]], at: [110, 165] });
    d.link('orch.b', 'o2.t', '2. charge', { both: true });
    d.link('orch.r', 'o3.t', '3. send', { both: true, via: [[430, 95]], at: [430, 165] });
    ['What usually goes wrong', 'An answer is lost: was the work done?', 'A retry does the work a second time.', 'The orchestrator crashes before it writes its log.'].forEach((t, i) => d.text(45, 340 + i * 30, t, { bold: !i, fill: i ? '#14171b' : '#ad2415' }));
    d.group(540, 20, 500, 460, 'style: choreography');
    d.box('c0', 725, 65, 130, 60, 'grey', 'Caller');
    d.box('c1', 565, 230, 120, 60, 'green', 'Stock');
    d.box('c2', 730, 230, 120, 60, 'green', 'Payments');
    d.box('c3', 895, 230, 120, 60, 'green', 'Shipping');
    d.link('c0.l', 'c1.t', 'start', { via: [[625, 95]], at: [625, 165] });
    d.link('c1.r:-12', 'c2.l:-12', ''); d.link('c2.r:-12', 'c3.l:-12', '');
    d.link('c3.t', 'c0.r', 'completed', { via: [[955, 95]], at: [955, 165] });
    d.link('c3.l:12', 'c2.r:12', '', { dashed: true }); d.link('c2.l:12', 'c1.r:12', '', { dashed: true });
    d.text(790, 210, 'events: done', { anchor: 'middle' });
    d.text(790, 310, 'dashed: refused or undone', { anchor: 'middle', fill: '#474e53' });
    ['What usually goes wrong', 'An event is lost: nobody carries on, nobody notices.', 'A duplicate spreads to every later service.', 'The undo has to travel back the same way.'].forEach((t, i) => d.text(565, 350 + i * 30, t, { bold: !i, fill: i ? '#14171b' : '#ad2415' }));
  }),
  'parallel-steps': diagram('Steps that run at the same time', 1060, 430, (d) => {
    const plan = (y, label, late, note, bad) => {
      const k = `y${y}`;
      d.text(30, y, label, { bold: true, size: 13 });
      d.box(`${k}a`, 30, y + 60, 150, 50, 'blue', 'Book the garden');
      d.box(`${k}b`, 260, y + 25, 170, 50, 'yellow', 'Hire a tent', 'only when it rains');
      d.box(`${k}c`, 260, y + 95, 170, 50, 'red', 'Book the band', 'may say no');
      d.link(`${k}a.r`, `${k}b.l`, '', { via: [[220, y + 85], [220, y + 50]] });
      d.link(`${k}a.r`, `${k}c.l`, '', { via: [[220, y + 85], [220, y + 120]] });
      if (late) {
        d.box(`${k}d`, 510, y + 60, 170, 50, 'green', 'Order the food', 'cannot be taken back');
        d.link(`${k}b.r`, `${k}d.l`, '', { via: [[470, y + 50], [470, y + 85]] });
        d.link(`${k}c.r`, `${k}d.l`, '', { via: [[470, y + 120], [470, y + 85]] });
      } else {
        d.box(`${k}d`, 510, y + 25, 170, 50, 'green', 'Order the food', 'cannot be taken back');
        d.link(`${k}a.t`, `${k}d.t`, '', { via: [[105, y + 12], [595, y + 12]] });
      }
      note.forEach((t, i) => d.text(730, y + 70 + i * 24, t, { bold: !i, fill: i ? '#474e53' : bad ? '#ad2415' : '#175c3e' }));
    };
    plan(30, 'after: book-garden for all three', false, ['The band says no: food, but no party.', 'The garden and the tent are undone,', 'the food is not.'], true);
    plan(235, 'after: [hire-tent, book-band] for the food', true, ['No food without a yes from both.', 'The saga takes a little longer.'], false);
  }),
  'two-sagas': diagram('Two sagas on the same data', 1060, 430, (d) => {
    const row = (y, label, list, note, bad) => {
      d.text(30, y - 42, label, { bold: true, size: 13 });
      list.forEach(([t, mine], i) => { d.box(`${y}-${i}`, 30 + i * 165, y - 24, 145, 48, mine ? 'blue' : 'yellow', ...t.split('|')); if (i) d.link(`${y}-${i - 1}.r`, `${y}-${i}.l`); });
      d.text(695, y, note, { fill: bad ? '#ad2415' : '#175c3e', bold: true });
    };
    d.box('k1', 30, 20, 145, 34, 'blue', 'First saga'); d.box('k2', 195, 20, 145, 34, 'yellow', 'Other saga');
    row(140, 'turns: whole. The other saga runs in one gap of the first.', [['take room', true], ['take car, room: no|gives the car back', false], ['take car', true]], 'One traveller gets the trip.');
    row(255, 'turns: step. Any order, message by message.', [['take room', true], ['take car', false], ['take car: no', true], ['take room: no', false]], 'Both give up.', true);
    row(370, 'Fixed: both take the room first.', [['take room', true], ['take room: no', false], ['take car', true]], 'Whoever gets the room gets the car.');
  }),
};
for (const [name, { drawio, svg }] of Object.entries(all)) {
  writeFileSync(new URL(`${name}.drawio`, folder), drawio);
  writeFileSync(new URL(`${name}.svg`, folder), svg);
}
