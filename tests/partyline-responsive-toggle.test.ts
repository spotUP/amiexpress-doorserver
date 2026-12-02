/**
 * Sysop 2026-12-02: "we need a menu entry to switch just the chat to responsive mode alt+enter should do the
 * same, responsive not fullscren". Alt+Enter (ESC CR, from the web terminal or telnet) and View > Responsive
 * Layout both flip the call's 80x25 / responsive mode through the board's PLP T lines.
 */
import { makeAchievementsFixture } from './achievements/helpers';
import type { AchievementsFixture } from './achievements/helpers';
import { withAchievementsDb } from '../src/achievements/db';
import { loadChatConfig } from '../src/chat/config';
import { createSession, _stopChatSweepersForTests } from '../src/chat/sessions';
import { chatScreen } from '../src/partyline/ui/screen';
import type { HubScreen } from '../src/partyline/ui/screen';
import type { ScreenInfo } from '../src/partyline/session';

describe('Partyline responsive toggle', () => {
  let fx: AchievementsFixture;
  let screen: HubScreen;
  const sent: string[] = [];
  beforeEach(() => {
    fx = makeAchievementsFixture();
    const chat = loadChatConfig();
    const sid = withAchievementsDb(fx.ach, (db) => createSession(db, chat, fx.boardId, { handle: 'bob', sysop: false, client: 'test' }).sid);
    const hello = { cols: 80, rows: 25, mouse: true, wide: false } as ScreenInfo['hello'];
    screen = chatScreen(fx.ach, chat)({ sid, user: 'bob', boardId: fx.boardId, hello, markDirty: () => undefined, quit: () => undefined, sound: () => undefined, ctrl: (t) => sent.push(t) }) as HubScreen;
    sent.length = 0;
  });
  afterEach(() => { screen.close(); _stopChatSweepersForTests(); fx.cleanup(); });

  const checked = (): boolean | undefined => (screen as unknown as { menuChecked(l: string): boolean | undefined }).menuChecked('Responsive Layout (Alt+Enter)');

  it('Alt+Enter asks the board for responsive, then 80x25, and never types Enter', () => {
    expect(checked()).toBe(false);
    screen.input(Buffer.from('\x1b\r', 'latin1'));
    expect(sent).toEqual(['terminal-choice 1', 'terminal-mode wide']);
    expect(checked()).toBe(true);
    screen.input(Buffer.from('\x1b\r', 'latin1'));
    expect(sent.slice(2)).toEqual(['terminal-choice 0', 'terminal-mode fixed']);
    (screen as unknown as { menuAction(l: string): void }).menuAction('Responsive Layout (Alt+Enter)');
    expect(sent.slice(4)).toEqual(['terminal-choice 1', 'terminal-mode wide']);
    expect(checked()).toBe(true);
  });
});
