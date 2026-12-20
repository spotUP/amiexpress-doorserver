/**
 * Regression (live 2026-12-01): a telnet caller in PL saw neither the board room (#uprough) nor the
 * default Voice channel, then "/create #voice --type voice" failed with an unnamed "a room with that
 * name exists". The sidebar listed only joined rooms and hid VOICE CHANNELS from callers without media.
 * LIVECHAT room:list lists every visible room; the sysop wants Voice always listed.
 */
import { makeAchievementsFixture } from './achievements/helpers';
import type { AchievementsFixture } from './achievements/helpers';
import { withAchievementsDb } from '../src/achievements/db';
import { loadChatConfig } from '../src/chat/config';
import { createSession, _stopChatSweepersForTests } from '../src/chat/sessions';
import { ensureBoardRooms } from '../src/chat/board-rooms';
import { chatScreen } from '../src/partyline/ui/screen';
import type { HubScreen } from '../src/partyline/ui/screen';
import type { ScreenInfo } from '../src/partyline/session';

describe('PL sidebar for a telnet caller (no media)', () => {
  let fx: AchievementsFixture;
  let screen: HubScreen;
  let boardRoom = '';
  const chat = loadChatConfig();
  beforeEach(() => {
    fx = makeAchievementsFixture({ seed: true });
    boardRoom = withAchievementsDb(fx.ach, (db) => ensureBoardRooms(db, fx.boardId).chat);
    const sid = withAchievementsDb(fx.ach, (db) => createSession(db, chat, fx.boardId, { handle: 'bob', sysop: false, client: 'test' }).sid);
    const hello = { cols: 80, rows: 25, mouse: true, media: false } as unknown as ScreenInfo['hello'];
    screen = chatScreen(fx.ach, chat)({ sid, user: 'bob', boardId: fx.boardId, hello, markDirty: () => undefined, quit: () => undefined, sound: () => undefined }) as HubScreen;
  });
  afterEach(() => { screen.close(); _stopChatSweepersForTests(); fx.cleanup(); });

  it('lists the unjoined board room and the default Voice channel', () => {
    screen.fillSidebar();
    const side = screen.model.side;
    expect(side.some((s) => s.id === boardRoom && !s.voice)).toBe(true);
    expect(side.map((s) => s.label)).toContain('VOICE CHANNELS');
    expect(side.some((s) => s.voice && s.label === 'Voice')).toBe(true);
  });

  it('a name taken on the own board names the existing room; the Hub\'s Voice does not block it', () => {
    const create = (name: string): string => {
      screen.input(Buffer.from(`/create #${name} --type voice\r`, 'latin1'));
      screen.render(true);
      return screen.model.lines[screen.model.lines.length - 1].text;
    };
    expect(create('voice')).not.toContain('exists'); // room names are unique per owner board (sysop 2026-12-01)
    expect(create('VOICE')).toBe('a room named "voice" exists');
  });
});
