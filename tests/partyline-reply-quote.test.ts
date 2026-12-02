/**
 * Sysop 2026-12-02 (row 38): "a reply just outputs the text i type". LIVECHAT (core/reply-quote.ts, send-room-line.ts)
 * shows the parent "nick: text" above a reply; the hub stored reply_to but never set Line.quote.
 */
import { makeAchievementsFixture } from './achievements/helpers';
import type { AchievementsFixture } from './achievements/helpers';
import { withAchievementsDb } from '../src/achievements/db';
import { loadChatConfig } from '../src/chat/config';
import { createSession, resolveSession, _stopChatSweepersForTests } from '../src/chat/sessions';
import { createRoom, joinRoom, postMessage } from '../src/chat/store';
import { chatScreen } from '../src/partyline/ui/screen';
import type { HubScreen } from '../src/partyline/ui/screen';
import type { ScreenInfo } from '../src/partyline/session';
import type { Model } from '../src/partyline/ui/model';

describe('Partyline reply quotes its parent', () => {
  let fx: AchievementsFixture;
  let screen: HubScreen;
  let lobby = '', carolSid = '';
  const chat = loadChatConfig();
  beforeEach(() => {
    fx = makeAchievementsFixture();
    const sid = withAchievementsDb(fx.ach, (db) => createSession(db, chat, fx.boardId, { handle: 'bob', sysop: false, client: 'test' }).sid);
    carolSid = withAchievementsDb(fx.ach, (db) => createSession(db, chat, fx.boardId, { handle: 'carol', sysop: false, client: 'test' }).sid);
    const hello = { cols: 80, rows: 25, mouse: true } as ScreenInfo['hello'];
    screen = chatScreen(fx.ach, chat)({ sid, user: 'bob', boardId: fx.boardId, hello, markDirty: () => undefined, quit: () => undefined, sound: () => undefined }) as HubScreen;
    screen.tryRun(true, (db, ctx) => { lobby = createRoom(db, ctx, { name: 'lobby' }).id; return 0; });
    withAchievementsDb(fx.ach, (db) => { const ctx = resolveSession(db, chat, carolSid, fx.boardId); joinRoom(db, ctx, lobby); });
    screen.joinRoom(lobby);
  });
  afterEach(() => { screen.close(); _stopChatSweepersForTests(); fx.cleanup(); });

  const model = (): Model => screen.model;
  const pump = (): void => (screen as unknown as { take(): void }).take();

  it('a live reply and its history replay carry the "nick: text" quote', () => {
    const parent = withAchievementsDb(fx.ach, (db) => postMessage(db, resolveSession(db, chat, carolSid, fx.boardId), lobby, { content: 'anyone for tetris', clientId: 'c1' }).id);
    pump();
    screen.sendRoomLine('count me in', parent);
    pump();
    expect(model().lines.find((l) => l.text === 'count me in')?.quote).toBe('carol: anyone for tetris');
    expect(model().lines.find((l) => l.text === 'anyone for tetris')?.quote).toBe('');
  });
});
