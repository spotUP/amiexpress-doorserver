/**
 * Sysop 2026-12-02: View > Toggle Compact Mode and Toggle Timestamps did the same thing. draw.ts drew stamps
 * only when timestamps && !compact (copied from LIVECHAT livechat_ui.c), so compact was a second timestamps
 * switch. Now timestamps own the [hh:mm] column and compact owns the row count (no reply-quote row).
 * Sysop 2026-12-02: reactions stay visible in compact mode.
 */
import { Cells, cellCh } from '../src/partyline/ui/cells';
import { Model, newLine, LIVE } from '../src/partyline/ui/model';
import { draw, DrawState } from '../src/partyline/ui/draw';

function screen(timestamps: boolean, compact: boolean): string {
  const m = new Model(80, 25), c = new Cells(80, 25);
  m.mastMs = 300; m.focus = -1; m.handle = 'Guest'; m.room = 'general';
  const l = newLine(LIVE, '17:03', 'bob', 'hello there');
  l.quote = 'carol: earlier words';
  l.react = [{ emoji: '+1', count: 2 }];
  m.addLine(l);
  m.timestamps = timestamps; m.compact = compact; m.linesChanged();
  draw(c, m, new DrawState());
  return Array.from(c.back, (w) => String.fromCharCode(cellCh(w) || 32)).join('');
}

describe('Partyline compact mode and timestamps are separate toggles', () => {
  it.each([
    [true, false], [true, true], [false, true], [false, false],
  ])('timestamps=%s compact=%s', (timestamps, compact) => {
    const s = screen(timestamps, compact);
    expect(s).toContain('hello there');
    expect(s.includes('[17:03]')).toBe(timestamps);
    expect(s.includes('earlier words')).toBe(!compact);
    expect(s).toContain(':) 2'); // the +1 reaction row, compact or not
  });
});
