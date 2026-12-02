/**
 * Sysop 2026-12-02 (row 40): the message hover strip " :)  <3  :D  +  Reply  More " painted the bar colour behind it;
 * "they should be transparent so they can be overlayed on bgs". The strips paint on the default background (SGR 49).
 */
import { BG_DEFAULT, Cells, cellCh, cellFlags } from '../src/partyline/ui/cells';
import { LIVE, Model, newLine } from '../src/partyline/ui/model';
import { draw, DrawState } from '../src/partyline/ui/draw';

it('the message action strip keeps the default background', () => {
  const m = new Model(100, 25), c = new Cells(100, 25), d = new DrawState();
  m.mastMs = 300; m.focus = -1; m.handle = 'Guest'; m.room = 'general';
  m.addLine({ ...newLine(LIVE, '12:00', 'bob', 'hover me'), number: 1, id: 'x' });
  m.hover = 0; m.linesChanged();
  draw(c, m, d);
  expect(d.stripLine).toBe(0);
  const row = d.chatBody + d.chatRowLine.indexOf(0), cells = Array.from(c.back.slice(row * 100, row * 100 + 100));
  const text = cells.map((w) => String.fromCharCode(cellCh(w) || 32)).join(''), at = text.indexOf('Reply');
  expect(at).toBeGreaterThan(0);
  for (let i = at - 20; i < at + 10; i++) expect(cellFlags(cells[i]) & BG_DEFAULT).toBe(BG_DEFAULT);
});
