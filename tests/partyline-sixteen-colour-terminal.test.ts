/**
 * Sysop of a classic AmiExpress board, 2026-12-20 (ZOC, ANSI mode): the board's menu stayed under the door,
 * and every border took the colour of the text before it. The frame had no clear, and its theme colours went
 * out as 38;5;n, which a 16-colour terminal drops. Classic AmiExpress folds nothing, so the hub must.
 */
import { makeAchievementsFixture } from './achievements/helpers';
import type { AchievementsFixture } from './achievements/helpers';
import { withAchievementsDb } from '../src/achievements/db';
import { loadChatConfig } from '../src/chat/config';
import { createSession, _stopChatSweepersForTests } from '../src/chat/sessions';
import { chatScreen } from '../src/partyline/ui/screen';
import type { HubScreen } from '../src/partyline/ui/screen';
import type { ScreenInfo } from '../src/partyline/session';
import { cellFg, Cells } from '../src/partyline/ui/cells';
import { ANSI16, THEMES } from '../src/partyline/ui/model';

/** Every SGR parameter in a frame that a 16-colour terminal does not know. */
const unknownCodes = (text: string): string[] => [...text.matchAll(/\x1b\[([0-9;]*)m/g)]
  .flatMap((m) => m[1].split(';')).filter((p) => !/^(|[01347]|3[0-7]|4[0-7])$/.test(p));

describe('the chat on a 16-colour terminal', () => {
  let fx: AchievementsFixture;
  let screen: HubScreen;
  const open = (charset: string, more: object = {}): void => {
    const chat = loadChatConfig();
    const sid = withAchievementsDb(fx.ach, (db) => createSession(db, chat, fx.boardId, { handle: 'bob', sysop: true, client: 'test' }).sid);
    const hello = { cols: 80, rows: 25, mouse: false, charset, ...more } as unknown as ScreenInfo['hello'];
    screen = chatScreen(fx.ach, chat)({ sid, user: 'bob', boardId: fx.boardId, hello, markDirty: () => undefined, quit: () => undefined }) as HubScreen;
  };
  const frame = (full: boolean): string => (screen.render(full) as Buffer).toString('latin1');
  beforeEach(() => { fx = makeAchievementsFixture(); });
  afterEach(() => { screen.close(); _stopChatSweepersForTests(); fx.cleanup(); });

  it.each([['latin1', '\x1b[0;40m'], ['utf8', '\x1b[0m']])('a full frame clears what the board left on the screen, an update does not (%s)', (charset, ground) => {
    open(charset);
    expect(frame(true).startsWith(`${ground}\x1b[2J\x1b[H`)).toBe(true);
    screen.model.input = 'hi';
    expect(frame(false)).not.toContain('\x1b[2J');
  });

  it.each(THEMES.map((t) => t.id))('a latin1 caller gets only colours the terminal knows, also after a resize (%s)', (id) => {
    open('latin1');
    screen.model.pal.set(THEMES.find((t) => t.id === id)!.rgb);
    expect(unknownCodes(frame(true))).toEqual([]);
    screen.resize(100, 30);
    expect(unknownCodes(frame(true))).toEqual([]);
  });

  it('the neon pink of the default theme is bright magenta, not red', () => {
    open('latin1');
    expect(ANSI16[screen.model.pal.accent]).toBe(13);
  });

  it.each([['none', '/help /emoji'], ['zmodem', 'F1:Help F4:Emoji']])('the status bar names keys that reach the door (upload=%s)', (upload, hint) => {
    open('latin1', { client: 'Partyline/1.0', upload });
    expect(frame(true)).toContain(`[L] [*] | ${hint}`);
  });

  it('a board that keeps Esc from doors can still close the picker, the search and a prompt', () => {
    open('latin1', { client: 'Partyline/1.0', upload: 'none' });
    const o = screen.over;
    screen.openPicker();
    screen.input(Buffer.from('q'));
    expect(o.fmt).toBe(false);
    screen.searchOpen();
    screen.input(Buffer.from('\r'));
    expect(o.search).toBe(false);
    screen.promptOpen('Topic', '/topic ');
    expect(o.modal).not.toBe(0);
    screen.input(Buffer.from('\r'));
    expect(o.modal).toBe(0);
  });

  it('a utf8 caller keeps the 256 colours of the theme', () => {
    open('utf8');
    expect(unknownCodes(frame(true))).toContain('38');
  });
});

describe('Cells with sixteen colours', () => {
  it('keeps dark grey text readable on a screen with eight colours, where bold black is black', () => {
    const c = new Cells(10, 2, ANSI16);
    c.pen(8, -1, 0); c.text(0, 0, 'ab', 2);
    c.pen(8, 7, 0); c.text(1, 0, 'cd', 2);
    const sent = c.present(false, 0, 0);
    expect(sent).toMatch(/\x1b\[0;40;37mab/);
    expect(sent).toMatch(/\x1b\[1;47;30mcd/);
  });

  it('spells the bright half as bold, drops the bold again, and sends nothing for an unchanged screen', () => {
    const c = new Cells(10, 2, ANSI16);
    const paint = (): string => {
      c.pen(14, -1, 0); c.text(0, 0, 'ab', 2);
      c.pen(6, 100, 0); c.text(0, 2, 'cd', 2);
      return c.present(false, 0, 0);
    };
    const first = paint();
    expect(first).toContain('\x1b[0;1;40;36mab');
    expect(first).toMatch(/\x1b\[0;4[0-7];36mcd/);
    expect(paint()).toBe('');
    expect(cellFg(c.back[0])).toBe(14); // the grid keeps the theme's colour
  });
});
