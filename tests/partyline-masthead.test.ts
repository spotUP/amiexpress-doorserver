import { Cells, cellCh } from '../src/partyline/ui/cells';
import { Model } from '../src/partyline/ui/model';
import { draw, DrawState, mastheadRun, railStream, MASTHEAD_TITLE } from '../src/partyline/ui/draw';

// LIVECHAT masthead (SDK attachMasthead): grows in six 60 ms frames, then the seeded rail stream slides.
describe('Partyline masthead', () => {
  it('grows, then slides the LIVECHAT rail stream with seed node * 7 + 3', () => {
    expect(mastheadRun(30, 0, 1)).toBe('/'.repeat(5).padEnd(30));
    expect(mastheadRun(30, 300, 1)).toBe('/'.repeat(30));
    expect(mastheadRun(30, 360, 2)).toBe(railStream('/', 30, 0, 17));
    expect(mastheadRun(30, 410, 2)).toBe(railStream('/', 30, 1, 17));
    expect(mastheadRun(30, 410, 2)).not.toBe(mastheadRun(30, 360, 2));
  });

  it('draws rail and title on row 0 after the menus, and a tick changes only row 0', () => {
    const m = new Model(80, 25), c = new Cells(80, 25), d = new DrawState();
    draw(c, m, d);
    const before = c.back.slice(80);
    m.mastMs = 1000;
    draw(c, m, d);
    expect(Array.from(c.back.slice(80))).toEqual(Array.from(before));
    const row0 = Array.from({ length: 80 }, (_, i) => String.fromCharCode(cellCh(c.back[i]))).join('');
    expect(row0.slice(70, 79)).toBe(MASTHEAD_TITLE);
    expect(row0.slice(40, 69)).toBe(mastheadRun(29, 1000, 1));
  });
});
